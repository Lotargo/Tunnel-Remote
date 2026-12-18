import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { initialize, startTransport } from "../android/transport.mjs";
import { mxcOptions } from "./mxc.mjs";
import { compileWorkspaceLauncher } from "../scripts/agent-workspace-appcontainer.mjs";

export function agySettings(tools) {
  return {
    toolPermission: "request-review", allowNonWorkspaceAccess: false, enableTerminalSandbox: true,
    disableSlashCommands: true, enableTelemetry: false,
    permissions: {
      deny: ["read_file(*)", "write_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "unsandboxed(*)"],
      allow: tools.map(tool => "mcp(tunnel_workspace/" + tool.name + ")"),
    },
  };
}

// A short-lived, authenticated MCP endpoint for one ACP process. Never accept
// server selection, native session IDs or raw ACP messages from the phone.
export async function agyBridge(tools) {
  const token = "Bearer " + randomBytes(32).toString("hex");
  let invoke;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/mcp" || req.headers.origin ||
        req.headers.authorization !== token || req.headers.host !== "127.0.0.1:" + server.address()?.port)
      return res.writeHead(403).end();
    const mcp = new Server({ name: "tunnel_workspace", version: "1" }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
    mcp.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      try {
        if (!invoke || !tools.some(t => t.name === params.name)) throw Error();
        const result = await invoke(params.name, params.arguments ?? {});
        if (result?.imageUrl) return { content: [
          { type: "text", text: result.text || "Image" },
          { type: "image", mimeType: result.imageUrl.split(";")[0].slice(5), data: result.imageUrl.split(",")[1] },
        ] };
        return { content: [{ type: "text", text: String(result) }] };
      } catch {
        return { isError: true, content: [{ type: "text", text: "Client operation rejected" }] };
      }
    });
    try {
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.once("close", () => void mcp.close().catch(() => {}));
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch { if (!res.headersSent) res.writeHead(400); res.end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    server: { type: "http", name: "tunnel_workspace", url: "http://127.0.0.1:" + server.address().port + "/mcp",
      headers: [{ name: "Authorization", value: token }] },
    activate(call) { invoke = call; },
    close() { invoke = undefined; server.close(); server.closeAllConnections(); },
  };
}

async function safeDir(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if ((await realpath(path)).toLowerCase() !== resolve(path).toLowerCase()) throw Error("Unsafe AGY profile");
  return path;
}

async function worker(executable, root, tools, signal) {
  signal.throwIfAborted();
  const home = await safeDir(join(root, "acp"));
  const cwd = await safeDir(join(home, "workspace"));
  const gemini = await safeDir(join(home, ".gemini"));
  const settings = join(await safeDir(join(gemini, "antigravity-cli")), "settings.json");
  await unlink(settings).catch(error => { if (error.code !== "ENOENT") throw error; });
  await writeFile(settings, JSON.stringify(agySettings(tools)), { flag: "wx", mode: 0o600 });
  const { env } = mxcOptions(home);
  env.PATH = join(env.SYSTEMROOT, "System32");
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "1";
  env.TEMP = env.TMP = await safeDir(join(home, "tmp"));
  const agents = await safeDir(join(cwd, ".agents", "agents"));
  const definition = join(agents, "tunnel.md");
  await unlink(definition).catch(error => { if (error.code !== "ENOENT") throw error; });
  await writeFile(definition, [
    "---", "name: tunnel", "description: Work exclusively on a paired device",
    "excludeDefaultComponents: true", "commandExecutionPolicy: off", "tools: []",
    "mainAgent: true", "subagent: false", "---",
    "Use only the tunnel_workspace MCP tools. All paths refer to the paired client.",
  ].join("\n"), { flag: "wx" });
  const args = ["acp", "--gemini-dir", gemini, "--include-default-customizations=false",
    "--agent", "tunnel", "--sandbox", "--process-per-session", "--disable-telemetry"];
  let rpc, bridge;
  const close = async () => {
    bridge?.close();
    rpc?.close();
    await rpc?.childExited;
  };
  try {
    const launch = { command: await compileWorkspaceLauncher(root), env, gracefulCloseMs: 2000,
      args: ["agy-job", "TunnelRemote.Lab." + randomUUID(), dirname(executable), executable, ...args] };
    signal.throwIfAborted();
    rpc = startTransport("agy", cwd, launch);
    const caps = await initialize(rpc, "agy");
    if (tools.length) {
      if (!caps.mcpCapabilities?.http) throw Error("AGY requires ACP HTTP MCP");
      bridge = await agyBridge(tools);
    }
    const params = { cwd, mcpServers: bridge ? [bridge.server] : [] };
    return { rpc, params, close, bridge };
  } catch (error) { await close(); throw error; }
}

const option = (state, id) => state.configOptions?.find(item => item.id === id);
const choices = field => (field?.options ?? []).map(item => ({ id: item.value, name: item.name ?? item.value }));
async function configure(rpc, sessionId, configId, value) {
  const result = await rpc.request("session/set_config_option", { sessionId, configId, value }, 15000);
  if (option(result, configId)?.currentValue !== value) throw Error("MODEL_UNAVAILABLE");
  return result;
}

export async function agyCatalog(executable, root, signal) {
  // An empty startup catalog must not remain cached for the entire pairing.
  for (const wait of [0, 1000, 2500]) {
    if (wait) await delay(wait, undefined, { signal });
    const models = await readCatalog(executable, root, signal);
    if (models.length) return models;
  }
  throw Error("MODEL_UNAVAILABLE");
}

async function readCatalog(executable, root, signal) {
  const { rpc, params, close } = await worker(executable, root, [], signal);
  try {
    let state = await rpc.request("session/new", params, 60000);
    const { sessionId } = state;
    const field = option(state, "model");
    const models = choices(field);
    for (const model of models) {
      signal.throwIfAborted();
      if (option(state, "model")?.currentValue !== model.id)
        state = await configure(rpc, sessionId, "model", model.id);
      const thought = option(state, "thought_level");
      model.default = model.id === field.currentValue;
      model.efforts = choices(thought);
      model.defaultEffort = thought?.currentValue;
    }
    return models;
  } finally { await close(); }
}

async function selectModel(rpc, state, sessionId, chat, signal) {
  // Session creation or loading can finish before AGY populates its model list. Only
  // retry selection, never the prompt or any client operation.
  if (option(state, "model")?.currentValue !== chat.model) {
    const waits = !choices(option(state, "model")).length ? [500, 1000, 2000, 4000, 6000] : [];
    for (;;) {
      signal.throwIfAborted();
      try {
        state = await configure(rpc, sessionId, "model", chat.model);
        break;
      } catch (error) {
        if (error.code !== -32602 || !waits.length) throw error;
        await delay(waits.shift(), undefined, { signal });
      }
    }
  }
  if (chat.effort && option(state, "thought_level")?.currentValue !== chat.effort)
    await configure(rpc, sessionId, "thought_level", chat.effort);
}

async function turn(rpc, sessionId, prompt, signal, delta) {
  signal.throwIfAborted();
  let answer = "";
  let denied = false;
  rpc.permission = (method, params) => {
    if (method !== "session/request_permission") return;
    if (params.sessionId === sessionId) denied = true;
    return { outcome: { outcome: "cancelled" } };
  };
  rpc.event = (method, p) => {
    const item = p?.update;
    if (method !== "session/update" || p.sessionId !== sessionId || signal.aborted ||
        item?.sessionUpdate !== "agent_message_chunk" || item.content?.type !== "text") return;
    answer += item.content.text;
    delta(item.content.text);
  };
  const cancel = () => { rpc.notify("session/cancel", { sessionId }); rpc.close(); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const result = await rpc.request("session/prompt", { sessionId, prompt }, 600000);
    if (!answer.trim()) throw Error(denied ? "TOOL_DENIED" : "Empty Antigravity response");
    if (result.stopReason !== "end_turn") throw Error("Antigravity turn failed");
    return answer.trim();
  } finally {
    signal.removeEventListener("abort", cancel);
    rpc.event = rpc.permission = undefined;
  }
}

async function reviewAction(executable, root, chat, { instructions, input, imageUrl }, signal) {
  const dir = await mkdtemp(join(root, "review-"));
  let reviewer;
  try {
    reviewer = await worker(executable, dir, [], signal);
    const { rpc, params } = reviewer;
    const created = await rpc.request("session/new", params, 30000);
    await selectModel(rpc, created, created.sessionId, chat, signal);
    const prompt = [{ type: "text", text: instructions + "\n\n" + input }];
    if (imageUrl) prompt.push({ type: "image", mimeType: imageUrl.split(";")[0].slice(5), data: imageUrl.split(",")[1] });
    return (await turn(rpc, created.sessionId, prompt, signal, () => {})).replace(/^```(?:json)?\s*|\s*```$/g, "");
  } finally {
    await reviewer?.close();
    if (dirname(await realpath(dir)) === root) await rm(dir, { recursive:true, force:true, maxRetries:5 });
  }
}

export async function openAgy(executable, root, chat, tools, instructions, signal) {
  const { rpc, params, close, bridge } = await worker(executable, root, tools, signal);
  try {
    const created = chat.native_id
      ? await rpc.request("session/load", { ...params, sessionId: chat.native_id }, 60000)
      : await rpc.request("session/new", params, 60000);
    const nativeId = chat.native_id ?? created.sessionId;
    if (!nativeId || (created.sessionId && created.sessionId !== nativeId)) throw Error("Conversation mismatch");
    await selectModel(rpc, created, nativeId, chat, signal);
    // AGY may defer MCP tool discovery. Give it the actual list for this pair
    // so it does not guess server methods or probe unavailable tools.
    const catalog = tools.map(({ name }) => name);
    const prefix = [instructions, "Use only these MCP tools on server tunnel_workspace: " + catalog.join(", "),
      catalog.includes("help") ? 'Call help with {} for all signatures or {"tool":"NAME"} for one schema and example.' : "",
      "Always finish with a text reply describing the result or any denial."].join("\n");
    return {
      nativeId, close,
      review: (input, abort) => reviewAction(executable, root, chat, input, abort),
      async prompt(text, invoke, abort, delta) {
        bridge?.activate(invoke);
        try {
          return await turn(rpc, nativeId, [{ type: "text", text: prefix + "\n\n" + text }], abort, delta);
        } finally { bridge?.activate(undefined); }
      },
    };
  } catch (error) { await close(); throw error; }
}
