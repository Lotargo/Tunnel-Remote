import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants, existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { initialize, startTransport } from "../android/transport.mjs";
import { createAppContainer, probeAppContainer, compileWorkspaceLauncher } from "../scripts/agent-workspace-appcontainer.mjs";
import { codexReviewer, completionReviewer } from "./agent-workspace-review.mjs";
import { inferenceHandler } from "../scripts/agent-workspace-proxy.mjs";
import { agyCatalog, openAgy } from "./agent-workspace-agy.mjs";
import { AccountQuotas } from "./agent-workspace-quota.mjs";

const exec = promisify(execFile);
const image = "tunnel-remote-agent-workspace-acp:lab";
const proxySource = isSea() ? join(dirname(process.execPath), "runtime/agent-workspace/agent-workspace-proxy.mjs")
  : fileURLToPath(new URL("../scripts/agent-workspace-proxy.mjs", import.meta.url));
const instructions = "You are working on the connected client's computer. All user file operations and commands must use the explicitly provided Tunnel Remote tools. The local runtime workspace is private agent state. Never run local commands or read local files. All subagents must use these same client tools. For local skills and MCP tools use client_skills and client_mcp_list if offered. For independent new chats use workspace_new_session. For browser automation use browser_open and browser_snapshot on the client. For desktop interaction take a fresh computer_screenshot on the client and pass the image dimensions to pointer tools. Never interact with Tunnel Remote permission controls. When access is denied, explain the denial.";
export const codexConfig = [
  'cli_auth_credentials_store = "file"', 'approval_policy = "never"', 'web_search = "live"',
  '[features]', 'shell_tool = false', 'apps = false', 'plugins = false', 'view_image = false', 'skill_mcp_dependency_install = false',
  'multi_agent_v2 = true', 'multi_agent_v2_dynamic_tools = true', 'external_agent_memory_import = false', '[skills.bundled]', 'enabled = true', '',
].join("\n");

async function privateDir(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if ((await realpath(path)).toLowerCase() !== resolve(path).toLowerCase()) throw new Error("Unsafe runtime directory");
  return path;
}

async function replaceFile(path, contents) {
  await unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; });
  await writeFile(path, contents, { flag: "wx", mode: 0o600 });
}

async function removeTemp(path, parent) {
  if (dirname(await realpath(path).catch(() => "")) === parent) await rm(path, { recursive: true, force: true, maxRetries: 5 });
}

function waitAbort(signal) {
  const pending = Promise.withResolvers();
  const abort = () => pending.reject(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  return { promise: pending.promise, close: () => signal.removeEventListener("abort", abort) };
}

async function codexCatalog(rpc) {
  const models = [];
  let cursor;
  do {
    const page = await rpc.request("model/list", { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) }, 60000);
    for (const item of page.data) if (!item.hidden) models.push({
      id: item.model, name: item.displayName || item.model, default: !!item.isDefault,
      efforts: (item.supportedReasoningEfforts || []).map(effort => ({ id: effort.reasoningEffort, name: effort.reasoningEffort })),
      defaultEffort: item.defaultReasoningEffort,
    });
    cursor = page.nextCursor;
  } while (cursor && models.length < 500);
  return models;
}

async function startCodex(root, runtime, auth) {
  const fresh = !existsSync(join(root, "appcontainer"));
  const box = await createAppContainer(root, runtime);
  const destination = join(box.profileHome, "auth.json");
  let rpc;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    rpc?.close();
    await rpc?.childExited;
    await box.cleanup();
    await unlink(destination).catch(error => { if (error.code !== "ENOENT") throw error; });
  };
  try {
    await unlink(destination).catch(error => { if (error.code !== "ENOENT") throw error; });
    await replaceFile(join(box.profileHome, "config.toml"), codexConfig);
    // This trusted, credential-free initialization works around SQLite migration
    // operations which the validated Codex build cannot perform in AppContainer.
    if (fresh) {
      const provisioning = startTransport("codex", box.workspace, { command: box.codex, args: ["app-server"], env: box.env });
      try {
        await initialize(provisioning, "codex");
        const history = await provisioning.request("thread/list", { limit: 1 });
        if (history.data.length) throw new Error("Unexpected conversation in new Codex profile");
      }
      finally { provisioning.close(); await provisioning.childExited; }
    }
    await box.markPrivateState();
    const host = join(root, "host-probe.txt"), foreign = join(root, "foreign-probe.txt");
    await writeFile(host, randomUUID()); await writeFile(foreign, randomUUID());
    const proof = await probeAppContainer(box, host, foreign);
    if (!proof.privateWrite || !proof.sqliteWrite || !proof.publicNetwork ||
      [proof.hostRead, proof.hostWrite, proof.otherRead, proof.otherWrite, proof.hostLoopback].some(Boolean))
      throw new Error("Codex isolation probe failed");
    await copyFile(auth, destination, constants.COPYFILE_EXCL);
    rpc = startTransport("codex", box.workspace, box.launch(box.codex, ["app-server"]));
    await initialize(rpc, "codex", { experimentalApi: true });
    return { rpc, cwd: box.workspace, catalog: () => codexCatalog(rpc), close };
  } catch (error) { await close(); throw error; }
}

export async function codexConversation(worker, chat, tools) {
  const { rpc, cwd } = worker;
  const settings = { cwd, environments: [], model: chat.model, sandbox: "read-only", approvalPolicy: "never", developerInstructions: instructions };
  const created = chat.native_id
    ? await rpc.request("thread/resume", { ...settings, threadId: chat.native_id }, 60000)
    : await rpc.request("thread/start", { ...settings, dynamicTools: tools.map(tool => ({ type: "function", ...tool })) }, 60000);
  const nativeId = created.thread.id;
  if (chat.native_id && nativeId !== chat.native_id) throw new Error("Conversation mismatch");
  // Only this private app-server can attest parentage. Never accept native
  // ids from a paired peer, a tool argument or a model's generated text.
  const reviewer = codexReviewer(rpc, cwd, chat.model);
  const descendants = new Set();
  function track(thread) {
    const parent = thread?.parentThreadId ?? thread?.source?.subAgent?.thread_spawn?.parent_thread_id;
    if (thread?.id && thread.id !== nativeId && (parent === nativeId || descendants.has(parent))) descendants.add(thread.id);
  }
  return {
    nativeId, close: worker.close, review: reviewer.review,
    async prompt(text, invoke, signal, delta, activity = () => {}, ask) {
      const turns = new Map(), agents = new Map();
      let turnId, answer = "", final;
      const completed = Promise.withResolvers();
      const abort = waitAbort(signal);
      rpc.event = (method, p) => {
        if (signal.aborted) return;
        if (reviewer.owns(p?.threadId)) return reviewer.event(method, p);
        if (method === "thread/started") return track(p?.thread);
        if (descendants.has(p?.threadId)) {
          if (method === "turn/started") turns.set(p.threadId, p.turn.id);
          if (method === "turn/completed" && turns.get(p.threadId) === p.turn.id) turns.delete(p.threadId);
          return;
        }
        if (p?.threadId !== nativeId) return;
        if (method === "turn/started") turnId = p.turn.id;
        if (method === "item/completed" && p.item?.type === "subAgentActivity") {
          const { kind, agentThreadId, agentPath } = p.item;
          if (kind === "started") agents.set(agentThreadId, randomUUID());
          if (agents.has(agentThreadId) && kind !== "interacted") {
            activity({ operation: agents.get(agentThreadId), tool: "Субагент " + agentPath,
              status: kind === "started" ? "running" : kind === "completed" ? "done" : "failed" });
          }
        }
        if (p.item?.type === "webSearch" && ["item/started", "item/completed"].includes(method)) {
          activity({ operation: p.item.id, tool: "Веб-поиск", status: method === "item/started" ? "running" : "done" });
        }
        if (method === "item/agentMessage/delta") { answer += p.delta; delta(p.delta); }
        if (method === "item/completed" && p.item?.type === "agentMessage" && p.item.phase !== "commentary") final = p.item.text;
        if (method === "turn/completed" && p.turn.id === turnId) { turnId = undefined; completed.resolve(p.turn); }
      };
      rpc.permission = async (method, p) => {
        if (!turnId || !p.turnId || !p.threadId || reviewer.owns(p.threadId)) return;
        const question = method === "item/tool/requestUserInput";
        if (!question && (method !== "item/tool/call" || !tools.some(t => t.name === p.tool))) return;
        try {
          if (p.threadId === nativeId) {
            if (p.turnId !== turnId) return;
          } else if (turns.get(p.threadId) !== p.turnId) {
            // Some builds don't stream child events to the root subscriber.
            const { thread } = await rpc.request("thread/read", { threadId: p.threadId, includeTurns: true }, 10000);
            track(thread);
            const current = thread?.turns?.at(-1);
            if (!turnId || thread?.id !== p.threadId || !descendants.has(p.threadId) ||
                current?.id !== p.turnId || current.status !== "inProgress") return;
          }
          signal.throwIfAborted();
          if (question) return ask?.(p.questions);
          const output = await invoke(p.tool, p.arguments);
          const contentItems = typeof output === "string" ? [{ type: "inputText", text: output }] : [
            ...(output.text ? [{ type: "inputText", text: output.text }] : []),
            { type: "inputImage", imageUrl: output.imageUrl },
          ];
          return { success: true, contentItems };
        } catch { return { success: false, contentItems: [{ type: "inputText", text: "Client operation rejected" }] }; }
      };
      const stop = () => { if (turnId) void rpc.request("turn/interrupt", { threadId: nativeId, turnId }, 5000).catch(() => {}); };
      signal.addEventListener("abort", stop, { once: true });
      const disconnected = () => completed.resolve({ status: "failed" });
      rpc.onclose = disconnected;
      try {
        const response = await Promise.race([rpc.request("turn/start", { threadId: nativeId, ...(chat.effort ? { effort: chat.effort } : {}), input: [{ type: "text", text, text_elements: [] }] }, 60000), abort.promise]);
        turnId ??= response.turn.id;
        const turn = await Promise.race([completed.promise, abort.promise]);
        if (turn.status !== "completed") throw new Error("Turn failed");
        return (final ?? answer).trim();
      } finally {
        rpc.onclose = undefined; abort.close(); signal.removeEventListener("abort", stop);
        rpc.event = undefined; rpc.permission = undefined;
      }
    },
  };
}

async function docker(args, timeout = 60000, env = process.env) {
  return (await exec("docker", args, { timeout, env, windowsHide: true, maxBuffer: 1024 * 1024 })).stdout.trim();
}

async function localConfig(file) {
  const generated = JSON.parse(await readFile(file, "utf8"));
  const agy = generated.providers?.agy;
  const base = new URL(agy?.settings?.baseURL);
  if (base.protocol !== "http:" || base.hostname !== "127.0.0.1" || !base.port || base.pathname !== "/v1" || base.search || base.hash || base.username || base.password ||
      agy.package !== "@opencode/ai/providers/openai-compatible" || !agy.settings.apiKey || !Object.keys(agy.models).length)
    throw new Error("Invalid local OpenCode provider");
  return { agy, port: Number(base.port), model: generated.model };
}

async function startNativeProvider(executable, agy, signal) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "tr-inference-"));
  let child;
  const close = async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "close"); child.kill(); await exited;
    }
    await removeTemp(root, parent);
  };
  try {
    const { stdout } = await exec(agy, ["models"], { windowsHide: true, timeout: 30000 });
    const models = stdout.split(/\r?\n/).map(line => line.split("\t")[0].trim()).filter(id => /^[a-z0-9][a-z0-9.-]+$/.test(id));
    const model = models.find(id => id.startsWith("gemini-") && id.endsWith("-low")) || models[0];
    if (!model) throw new Error("No current Antigravity provider models");
    signal.throwIfAborted();
    const listener = createServer(); listener.listen(0, "127.0.0.1"); await once(listener, "listening");
    const port = listener.address().port; await new Promise(resolve => listener.close(resolve));
    const launcher = await compileWorkspaceLauncher(root);
    const file = join(root, "opencode.json");
    child = spawn(launcher, ["inference-job", "TunnelRemote.Lab." + randomUUID(), dirname(executable), executable,
      "--listen", `127.0.0.1:${port}`, "--token-file", join(root, "local-token"), "--opencode-config", file,
      "--opencode-format", "v2", "--model", model, "--timeout", "120s"],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    child.stdout.resume(); child.stderr.resume(); child.stdin.on("error", () => {});
    await once(child, "spawn");
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      if (child.exitCode !== null || child.signalCode) throw new Error("Local provider failed to start");
      if (existsSync(file)) {
        const config = await localConfig(file);
        // The file may be generated slightly before the model endpoint listens.
        const reply = await fetch(`http://127.0.0.1:${config.port}/v1/models`, {
          headers: { Authorization: "Bearer " + config.agy.settings.apiKey }, signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
        }).catch(() => null);
        if (reply?.ok && (await reply.json()).data?.length) return { config, close };
      }
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    throw new Error("Local provider startup timeout");
  } catch (error) { await close(); throw error; }
}

async function startOpenCode(root, config, model, tools) {
  const state = await privateDir(join(root, "state"));
  await privateDir(join(state, "workspace"));
  const tag = "tr-chat-" + randomUUID().slice(0, 12);
  const network = tag + "-net", proxy = tag + "-proxy", worker = tag + "-worker";
  const workerKey = randomUUID() + randomUUID(), relayKey = randomUUID() + randomUUID();
  const relay = createServer(inferenceHandler({ host: "127.0.0.1", port: config.port, token: relayKey, upstreamToken: config.agy.settings.apiKey }));
  const sockets = new Set();
  relay.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  let rpc, bridge, activeInvoke, closed = false;
  const close = async () => {
    if (closed) return;
    closed = true; rpc?.close(); bridge?.stdin.end(); bridge?.kill();
    for (const name of [worker, proxy]) await docker(["rm", "-f", name]).catch(() => {});
    await docker(["network", "rm", network]).catch(() => {});
    relay.close(); for (const socket of sockets) socket.destroy();
    await unlink(join(state, "workspace", "opencode.json")).catch(() => {});
  };
  try {
    relay.listen(0, "127.0.0.1"); await once(relay, "listening");
    await replaceFile(join(state, "tools.json"), JSON.stringify(tools));
    await replaceFile(join(state, "workspace", "opencode.json"), JSON.stringify({
      model: model || config.model,
      permissions: [{ action: "*", resource: "*", effect: "deny" }, ...tools.map(tool => ({ action: "tunnel_workspace_" + tool.name, resource: "*", effect: "allow" }))],
      providers: { agy: { name: config.agy.name, package: config.agy.package, models: config.agy.models,
        settings: { baseURL: "http://provider-proxy:8080/v1", apiKey: workerKey } } },
    }));
    await docker(["network", "create", "--internal", network]);
    await docker(["run", "-d", "--rm", "--name", proxy, "--network", network, "--network-alias", "provider-proxy",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--env", "TR_WORKSPACE_PROVIDER=opencode-local",
      "--env", "TR_WORKSPACE_INFERENCE_WORKER_TOKEN", "--env", "TR_WORKSPACE_INFERENCE_RELAY_TOKEN",
      "--env", `TR_WORKSPACE_INFERENCE_PORT=${relay.address().port}`, "--mount", `type=bind,source=${proxySource},target=/proxy.mjs,readonly`,
      "node:24-bookworm-slim", "node", "/proxy.mjs"], 60000, {
      ...process.env, TR_WORKSPACE_INFERENCE_WORKER_TOKEN: workerKey, TR_WORKSPACE_INFERENCE_RELAY_TOKEN: relayKey,
    });
    await docker(["network", "connect", "bridge", proxy]);
    await docker(["run", "--rm", "-d", "--name", worker, "--network", network, "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=128m",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "128", "--mount", `type=bind,source=${state},target=/state`,
      "--workdir", "/state/workspace", ...["HOME=/state", "XDG_CONFIG_HOME=/state/config", "XDG_DATA_HOME=/state/data", "XDG_STATE_HOME=/state/runtime", "XDG_CACHE_HOME=/state/cache",
        "OPENCODE_DISABLE_AUTOUPDATE=true", "HTTPS_PROXY=http://provider-proxy:8080", "HTTP_PROXY=http://provider-proxy:8080", "ALL_PROXY=http://provider-proxy:8080", "NO_PROXY=provider-proxy"].flatMap(value => ["--env", value]), image, "sleep", "infinity"]);
    const probe = `const fs=require('node:fs'),net=require('node:net'); const dial=(host,port)=>new Promise(resolve=>{const s=net.connect(port,host,()=>{s.destroy();resolve(true)});s.on('error',()=>resolve(false));s.setTimeout(1500,()=>{s.destroy();resolve(false)})});(async()=>{let writable=false;try{fs.writeFileSync('/state/workspace/probe','ok');writable=true}catch{}; console.log(JSON.stringify({uid:process.getuid(),writable,host:fs.existsSync('/run/desktop/mnt/host'),socket:fs.existsSync('/var/run/docker.sock'),public:await dial('1.1.1.1',443),provider:await dial('host.docker.internal',${config.port}),relay:await dial('host.docker.internal',${relay.address().port})}));})()`;
    const proof = JSON.parse(await docker(["exec", worker, "node", "-e", probe]));
    if (!proof.uid || !proof.writable || proof.host || proof.socket || proof.public || proof.provider || proof.relay) throw new Error("OpenCode isolation probe failed");
    bridge = spawn("docker", ["exec", "-i", worker, "node", "/opt/tunnel-workspace/agent-workspace-mcp.mjs", "workspace-bridge"], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    bridge.stdin.on("error", () => {});
    const ready = Promise.withResolvers();
    bridge.once("exit", () => ready.reject(new Error("MCP bridge closed")));
    createInterface({ input: bridge.stdout }).on("line", async line => {
      let request;
      try { request = JSON.parse(line); } catch { return; }
      if (request.ready) return ready.resolve();
      if (typeof request.id !== "string") return;
      let reply;
      try {
        if (!activeInvoke) throw new Error();
        reply = { id: request.id, output: await activeInvoke(request.args.name, request.args.args) };
      } catch { reply = { id: request.id, error: "Client operation rejected" }; }
      bridge.stdin.write(JSON.stringify(reply) + "\n");
    });
    let timer;
    await Promise.race([ready.promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("MCP bridge timeout")), 10000); })]).finally(() => clearTimeout(timer));
    rpc = startTransport("opencode", root, { command: "docker", args: ["exec", "-i", worker, "opencode", "acp"] });
    await initialize(rpc, "opencode");
    const mcpServers = tools.length ? [{ name: "tunnel_workspace", command: "node", args: ["/opt/tunnel-workspace/agent-workspace-mcp.mjs", "workspace-mcp"], env: [] }] : [];
    return { rpc, cwd: "/state/workspace", mcpServers, close,
      review: completionReviewer(relay.address().port, relayKey, model), setInvoke: call => { activeInvoke = call; } };
  } catch (error) { await close(); throw error; }
}

function acpModels(created) {
  return (created.models?.availableModels ?? created.configOptions?.find(option => option.id === "model")?.options ?? [])
    .map(item => ({ id: item.modelId ?? item.value, name: item.name ?? item.label ?? item.modelId ?? item.value }))
    .filter(item => typeof item.id === "string");
}

function acpEfforts(options) {
  const effort = options?.find(item => item.id === "effort");
  return {
    efforts: (effort?.options ?? []).map(item => ({ id: item.value, name: item.name ?? item.value })).filter(item => typeof item.id === "string"),
    defaultEffort: effort?.currentValue,
  };
}

async function openCodeCatalog(worker) {
  const created = await worker.rpc.request("session/new", { cwd: worker.cwd, mcpServers: [] }, 60000);
  const models = acpModels(created).filter(item => item.id.startsWith("agy/"));
  const initial = created.configOptions?.find(item => item.id === "model")?.currentValue;
  for (const model of models) {
    if (model.id === initial) Object.assign(model, acpEfforts(created.configOptions), { default: true });
    else {
      try {
        const selected = await worker.rpc.request("session/set_config_option", { sessionId: created.sessionId, configId: "model", value: model.id }, 5000);
        Object.assign(model, acpEfforts(selected.configOptions));
      } catch { /* Model catalogue remains available if a version omits effort options. */ }
    }
  }
  return models;
}

async function openCodeConversation(worker, chat) {
  const { rpc, cwd, mcpServers } = worker;
  const created = chat.native_id
    ? await rpc.request("session/load", { sessionId: chat.native_id, cwd, mcpServers }, 60000)
    : await rpc.request("session/new", { cwd, mcpServers }, 60000);
  const nativeId = chat.native_id ?? created.sessionId;
  const current = created.configOptions?.find(item => item.id === "model")?.currentValue;
  if (current && current !== chat.model)
    await rpc.request("session/set_config_option", { sessionId: nativeId, configId: "model", value: chat.model }, 10000);
  if (chat.effort)
    await rpc.request("session/set_config_option", { sessionId: nativeId, configId: "effort", value: chat.effort }, 10000);
  return {
    nativeId, close: worker.close, review: worker.review,
    async prompt(text, invoke, signal, delta) {
      let answer = "";
      worker.setInvoke(invoke);
      rpc.event = (method, p) => {
        if (method === "session/update" && p.sessionId === nativeId && p.update?.sessionUpdate === "agent_message_chunk" && p.update.content?.type === "text" && !signal.aborted) {
          answer += p.update.content.text; delta(p.update.content.text);
        }
      };
      rpc.permission = (method, p) => method === "session/request_permission" && p.sessionId === nativeId ? { outcome: { outcome: "cancelled" } } : undefined;
      const stop = () => rpc.notify("session/cancel", { sessionId: nativeId });
      const abort = waitAbort(signal);
      signal.addEventListener("abort", stop, { once: true });
      try {
        const turn = await Promise.race([rpc.request("session/prompt", { sessionId: nativeId, prompt: [{ type: "text", text: instructions + "\n\n" + text }] }, 600000), abort.promise]);
        if (turn.stopReason !== "end_turn") throw new Error("Turn failed");
        return answer.trim();
      } finally { abort.close(); signal.removeEventListener("abort", stop); worker.setInvoke(undefined); rpc.event = undefined; }
    },
  };
}

function discoverCodex() {
  if (process.env.TR_WORKSPACE_CODEX_EXE) return process.env.TR_WORKSPACE_CODEX_EXE;
  if (process.env.CODEX_APP_RUNTIME_CLI_PATH && existsSync(process.env.CODEX_APP_RUNTIME_CLI_PATH)) return process.env.CODEX_APP_RUNTIME_CLI_PATH;
  if (process.platform !== "win32") return undefined;
  try {
    const packages = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-AppxPackage -Name OpenAI.Codex | Select-Object -ExpandProperty InstallLocation"],
      { windowsHide: true, timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    for (const folder of packages.split(/\r?\n/).map(line => line.trim()).filter(Boolean)) {
      const path = join(folder, "app/resources/codex.exe");
      if (existsSync(path)) return path;
    }
  } catch { /* The separately installed CLI is also supported. */ }
  return process.env.APPDATA && join(process.env.APPDATA, "npm/node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe");
}

// Owner-selected credentials remain on the agent machine. An explicitly supplied
// configuration points at the supported local Antigravity inference provider.
export class WorkspaceRuntimes {
  constructor(directory, { codex = discoverCodex(),
    auth = process.env.TR_WORKSPACE_CODEX_AUTH || join(homedir(), ".codex/auth.json"),
    opencode = process.env.TR_WORKSPACE_OPENCODE_CONFIG || join(directory, "opencode.json") } = {}) {
    Object.assign(this, { directory, codex, auth, opencode });
    this.providerExe = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "AntigravityEngineProvider/agy-provider.exe");
    this.agyExe = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "agy/bin/agy.exe");
    this.quotas = new AccountQuotas(this);
  }
  quota(provider, signal) { return this.quotas.read(provider, signal); }
  available(provider) {
    if (provider === "agy") return process.platform === "win32" && !!this.agyExe && existsSync(this.agyExe);
    if (provider === "codex") return process.platform === "win32" && !!this.codex && existsSync(this.codex) && existsSync(this.auth);
    return provider === "opencode" && ((!!this.opencode && existsSync(this.opencode)) ||
      (process.platform === "win32" && !!this.providerExe && existsSync(this.providerExe) && !!this.agyExe && existsSync(this.agyExe)));
  }
  async providerConfig(signal) {
    if (this.opencode && existsSync(this.opencode)) return localConfig(this.opencode);
    this.provider ??= startNativeProvider(this.providerExe, this.agyExe, signal).catch(error => { this.provider = undefined; throw error; });
    return (await this.provider).config;
  }
  async worker(provider, root, model, tools, signal) {
    if (!this.available(provider)) throw new Error("PROVIDER_UNAVAILABLE");
    if (provider === "codex") return startCodex(root, this.codex, this.auth);
    if (provider !== "opencode") throw new Error("PROVIDER_UNAVAILABLE");
    return startOpenCode(root, await this.providerConfig(signal), model, tools);
  }
  async catalog(provider, signal) {
    const parent = await realpath(tmpdir());
    const root = await mkdtemp(join(parent, "tr-catalog-"));
    let worker;
    try {
      if (provider === "agy" && this.available(provider)) return await agyCatalog(this.agyExe, root, signal);
      signal.throwIfAborted(); worker = await this.worker(provider, root, undefined, [], signal);
      signal.throwIfAborted();
      if (provider === "codex") return await worker.catalog();
      return await openCodeCatalog(worker);
    } finally { await worker?.close(); await removeTemp(root, parent); }
  }
  async open(chat, tools, signal) {
    const root = await privateDir(join(this.directory, "profiles", chat.owner, chat.id));
    if (chat.provider === "agy") {
      if (!this.available(chat.provider)) throw new Error("PROVIDER_UNAVAILABLE");
      return openAgy(this.agyExe, root, chat, tools, instructions, signal);
    }
    let worker;
    try {
      signal.throwIfAborted(); worker = await this.worker(chat.provider, root, chat.model, tools, signal);
      signal.throwIfAborted();
      return chat.provider === "codex" ? await codexConversation(worker, chat, tools) : await openCodeConversation(worker, chat);
    } catch (error) { await worker?.close(); throw error; }
  }
  async close() {
    const instance = await this.provider?.catch(() => null);
    await instance?.close();
    this.provider = undefined;
  }
}
