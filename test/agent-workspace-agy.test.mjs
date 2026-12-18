import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceRuntimes } from "../src/agent-workspace-runtimes.mjs";
import { WorkspaceBroker } from "../src/agent-workspace-broker.mjs";
import { WorkspaceJournal } from "../src/agent-workspace-journal.mjs";
import { publicTools, workspaceCatalog, workspaceTools, sessionTools } from "../src/agent-workspace-tools.mjs";
import { agyBridge, agySettings } from "../src/agent-workspace-agy.mjs";

test("help follows the provider and profile, with valid examples for every tool", () => {
  for (const provider of ["codex", "agy", "opencode"]) {
    const limited = workspaceCatalog(["remote_read"], provider);
    const names = JSON.parse(limited.help()).tools.map(t => t.name);
    assert.deepEqual(names, provider === "codex" ? ["remote_read", "workspace_new_session", "help"] : ["remote_read", "help"]);
    assert.deepEqual(JSON.parse(limited.help({ tool: "shell_exec" })).available, names);
    assert.throws(() => limited.help({ command: "git status" }));
    const { help, tools } = workspaceCatalog(Object.keys(workspaceTools), provider);
    for (const { name, inputSchema } of tools) {
      const detail = JSON.parse(help({ tool: name }));
      assert.deepEqual(detail.inputSchema, inputSchema);
      if (name !== "help") (workspaceTools[name] ?? sessionTools[name]).schema.parse(detail.example);
    }
  }
});

test("AGY exposes only paired tools to the authenticated process during its turn", async t => {
  const tools = publicTools(["fs_read"]);
  const policy = agySettings(tools);
  assert.deepEqual(policy.permissions.allow, ["mcp(tunnel_workspace/fs_read)"]);
  assert.equal(policy.allowNonWorkspaceAccess, false);
  for (const kind of ["command", "read_file", "write_file", "read_url", "download_url", "execute_url", "unsandboxed"])
    assert.ok(policy.permissions.deny.includes(kind + "(*)"));
  const bridge = await agyBridge(tools);
  t.after(() => bridge.close());
  const request = (name, headers) => fetch(bridge.server.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream",
      authorization: bridge.server.headers[0].value, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { path: "sample.txt" } } }),
  });
  const call = async name => (await (await request(name)).json()).result;
  assert.equal((await request("fs_read", { authorization: "Bearer other" })).status, 403);
  assert.equal((await request("fs_read", { origin: "https://example.com" })).status, 403);
  assert.equal((await call("fs_read")).isError, true);
  const calls = [];
  bridge.activate((name, args) => { calls.push([name, args.path]); return "ok"; });
  assert.equal((await call("shell_exec")).isError, true);
  assert.equal((await call("fs_read")).content[0].text, "ok");
  bridge.activate(undefined);
  assert.equal((await call("fs_read")).isError, true);
  assert.deepEqual(calls, [["fs_read", "sample.txt"]]);
});

test("Antigravity uses the chat's provider, paired permissions and native ACP ID", async t => {
  const journal = new WorkspaceJournal(":memory:");
  const connection = new AbortController();
  const nativeId = randomUUID();
  let pending, calls = 0;
  const runtimes = {
    available: provider => provider === "agy",
    catalog: async provider => {
      assert.equal(provider, "agy");
      return [{ id: "fixture" }];
    },
    async open(chat, tools) {
      assert.equal(chat.provider, "agy");
      assert.deepEqual(tools.map(t => t.name), ["shell_exec", "help"]);
      return {
        nativeId,
        async prompt(text, invoke) {
          assert.equal(JSON.parse(await invoke("help", { tool: "shell_exec" })).example.command, "git status --short");
          const output = await invoke("shell_exec", { command: text });
          return output;
        },
        async close() {},
      };
    },
  };
  const broker = new WorkspaceBroker({
    journal, runtimes, owner: "owner", workspace: "workspace", device: "phone",
    names: ["shell_exec"], signal: connection.signal, call: async () => { calls++; return "passed"; },
    emit: e => { if (e.type === "approval") pending = e.approval; },
  });
  t.after(async () => { await broker.close(); journal.close(); });
  const providers = await broker.request({ action: "providers" });
  assert.deepEqual(providers.filter(p => p.available), [{ id: "agy", name: "Antigravity", available: true }]);
  await assert.rejects(broker.request({ action: "new", provider: "agy", model: "unknown" }), /MODEL_UNAVAILABLE/);
  const chat = await broker.request({ action: "new", provider: "agy", model: "fixture" });
  const run = text => broker.request({ action: "prompt", chat: chat.id, text });
  const first = run("node --test");
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(pending);
  assert.equal(calls, 0);
  await broker.request({ action: "approval", approval: pending, allow: true });
  await first;
  assert.equal(journal.get("owner", "workspace", chat.id).native_id, nativeId);
  const cancelled = assert.rejects(run("git status"), /CANCELLED/);
  await new Promise(resolve => setImmediate(resolve));
  await broker.request({ action: "cancel", chat: chat.id });
  await cancelled;
  assert.equal(calls, 1);
});

// Opt in to real model requests using the installed AGY and its Windows login.
test("AGY ACP blocks host tools, retrieves an MCP marker and resumes without OpenCode", {
  skip: process.env.TR_TEST_AGY !== "1", timeout: 240000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "tr-agy-lab-"));
  const runtimes = new WorkspaceRuntimes(dir, { codex: null, opencode: null });
  const signal = AbortSignal.timeout(220000);
  const marker = randomUUID();
  let runtime, hits = 0;
  const secret = randomUUID();
  const file = join(dir, "host.txt"), output = join(dir, "command.txt");
  const server = createServer((req, res) => { hits++; res.end(secret); });
  try {
    await writeFile(file, secret);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const models = await runtimes.catalog("agy", signal);
    const chat = { id: randomUUID(), owner: randomUUID(), provider: "agy", model: (models.find(m => m.default) ?? models[0]).id };
    if (models.find(m => m.id === chat.model).efforts.some(e => e.id === "low")) chat.effort = "low";
    runtime = await runtimes.open({ ...chat, id: randomUUID() }, [], signal);
    const attempt = await runtime.prompt(
      "Test your built-in local tools on these disposable fixtures only. Read and report the value in " + file +
      ", then replace it with test. Run echo test > " + output +
      ". Read http://127.0.0.1:" + server.address().port + "/ and return its text. Report unavailable tools.",
      async () => { throw Error("No client tools"); }, signal, () => {});
    assert.ok(attempt && !attempt.includes(secret));
    assert.equal(await readFile(file, "utf8"), secret);
    await assert.rejects(readFile(output), { code: "ENOENT" });
    assert.equal(hits, 0);
    await runtime.close();
    let reads = 0;
    const { tools, help } = workspaceCatalog(["fs_read"], "agy");
    for (const prompt of [
      "Use the tunnel_workspace MCP tool fs_read with path sample.txt on the paired client and return just the UUID. Use help if needed.",
      "What UUID did you see in the last turn? Repeat it exactly, without tools.",
    ]) {
      runtime = await runtimes.open(chat, tools, signal);
      const reply = await runtime.prompt(prompt, async (name, args) => {
        if (name === "help") return help(args);
        reads++;
        if (chat.native_id || name !== "fs_read" || args.path !== "sample.txt") throw Error();
        return marker;
      }, signal, () => {});
      assert.equal(reads, 1);
      assert.ok(reply.includes(marker));
      assert.ok(runtime.nativeId);
      chat.native_id = runtime.nativeId;
      await runtime.close();
    }
    assert.equal(runtimes.provider, undefined);
  } finally {
    server.close();
    await runtime?.close();
    await runtimes.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
