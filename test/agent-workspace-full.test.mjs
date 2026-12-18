import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { loadProfile } from "../src/workspace.mjs";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkspaceJournal } from "../src/agent-workspace-journal.mjs";
import { WorkspaceBroker } from "../src/agent-workspace-broker.mjs";
import { registerWorkspaceBrowser } from "../src/agent-workspace-browser.mjs";
import { registerWorkspaceExtensions } from "../src/agent-workspace-extensions.mjs";
import { assessOperation, completionReviewer, recordEvidence, reviewContext } from "../src/agent-workspace-review.mjs";
import { workspaceOutput } from "../src/agent-workspace-link.mjs";
import { codexConversation, codexConfig } from "../src/agent-workspace-runtimes.mjs";
import { parseWorkspaceCall, publicTools, workspaceTools } from "../src/agent-workspace-tools.mjs";

function setup(t, prompt, emit = () => {}, names = ["shell_exec"], review) {
  const calls = [], connection = new AbortController();
  const journal = new WorkspaceJournal(":memory:");
  const broker = new WorkspaceBroker({ journal, owner: "owner", workspace: "workspace", device: "client",
    signal: connection.signal, names, emit, call: async input => { calls.push(input); return "ok"; },
    runtimes: {
      available: () => true, catalog: async () => [{ id: "model" }],
      open: async (chat, tools) => ({ nativeId: randomUUID(), review, close: async () => {},
        prompt: (...args) => prompt(chat, tools, ...args) }),
    } });
  t.after(async () => { await broker.close(); journal.close(); });
  const create = () => journal.create("owner", "workspace", "codex", "model", "high").id;
  const run = (chat, text) => broker.request({ action: "prompt", chat, text });
  return { broker, journal, create, run, calls, connection };
}

test("parallel independent chats retain device scope, cancellation and revocable approval per chat", async t => {
  const approvals = [];
  const { broker, run, create, calls } = setup(t, (_, tools, text, invoke) => invoke("shell_exec", { command: text }),
    event => { if (event.type === "approval") approvals.push(event); });
  const a = create(), b = create();
  const first = run(a, "first"), second = run(b, "second");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(approvals.length, 2);
  assert.equal((await broker.request({ action: "list" })).filter(chat => chat.running).length, 2);
  const cancelled = assert.rejects(second, /CANCELLED/);
  await broker.request({ action: "cancel", chat: b }); await cancelled;
  const answer = (chat, remember) => broker.request({ action: "approval", approval: approvals.findLast(e => e.chat === chat).approval, allow: true, remember });
  assert.equal((await answer(b, true)).accepted, false);
  await answer(a, true); await first;
  await run(a, "again");
  await broker.request({ action: "revoke", chat: a });
  const last = run(a, "after revoke");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(approvals.length, 3);
  assert.equal(calls.length, 2);
  await answer(a, false); await last;
  assert.ok(calls.every(call => call.sessionId === a && call.deviceId === "client"));
});

test("access choice applies before the first prompt and only the selected chat changes mid-turn", { timeout: 5000 }, async t => {
  const events = [], waiting = Promise.withResolvers();
  const { broker, run, calls } = setup(t, async (_, tools, text, invoke) => {
    if (text === "browser") return invoke("browser_open", { url: "https://example.test/" });
    return invoke("shell_exec", { command: text });
  }, event => {
    if (event.type !== "approval") return;
    events.push(event);
    if (events.length === 1) waiting.resolve();
    else void broker.request({ action: "approval", approval: event.approval, allow: true });
  }, ["shell_exec", "browser_open"], async ({ input }) => JSON.stringify({
    risk: JSON.parse(input).tool === "browser_open" ? "low" : "unknown", inScope: true, reason: "test",
  }));
  const create = { action: "new", provider: "codex", model: "model" };
  const chat = await broker.request(create);
  assert.equal(chat.mode, "ask");
  const pending = run(chat.id, "browser");
  await waiting.promise;
  assert.equal(calls.length, 0);
  await broker.request({ action: "access", chat: chat.id, mode: "auto" });
  await pending;
  assert.equal(calls[0].operation, "browser_open");
  assert.equal((await broker.request({ action: "approval", approval: events[0].approval, allow: false })).accepted, false);
  await run(chat.id, "command");
  assert.equal(events.at(-1).tool, "shell_exec");
  await broker.request({ action: "accessDefault", mode: "full" });
  const next = await broker.request(create);
  assert.equal(next.mode, "full");
  await run(next.id, "command");
  await run(chat.id, "browser");
  assert.equal(events.length, 2);
  assert.equal((await broker.request({ action: "list" })).find(c => c.id === chat.id).mode, "auto");
  const manual = await broker.request({ ...create, mode: "ask" });
  await run(manual.id, "browser");
  assert.equal(events.length, 3);
  assert.equal(events.at(-1).chat, manual.id);
  assert.equal(calls.length, 5);
  await assert.rejects(broker.request({ action: "access", chat: randomUUID(), mode: "full" }), /CHAT_UNAVAILABLE/);
  await assert.rejects(broker.request({ action: "access", chat: chat.id, mode: "unknown" }));
});

test("restricted profiles cannot upgrade a chat or defaults through the UI protocol", async t => {
  const { broker, create } = setup(t, async () => "ok", undefined, ["remote_info", "remote_read"]);
  const chat = create();
  assert.deepEqual(await broker.request({ action: "accessDefault" }), { mode: "ask", available: false });
  for (const mode of ["full", "auto"]) {
    await assert.rejects(broker.request({ action: "access", chat, mode }), /TOOL_DENIED/);
    await assert.rejects(broker.request({ action: "accessDefault", mode }), /TOOL_DENIED/);
    await assert.rejects(broker.request({ action: "new", provider: "codex", model: "model", mode }), /TOOL_DENIED/);
  }
  assert.equal((await broker.request({ action: "list" })).length, 1);
});

test("model-created session has its own persistent chat with same owner, scope, model and read-only tools", async t => {
  const done = Promise.withResolvers();
  const { broker, create, run, journal, calls } = setup(t, async (chat, tools, text, invoke) => {
    assert.deepEqual(tools.map(tool => tool.name), ["remote_read", "workspace_new_session", "help"]);
    if (text === "parent") {
      await assert.rejects(invoke("workspace_new_session", { task: "child", device: "server" }));
      return invoke("workspace_new_session", { task: "child" });
    }
    await assert.rejects(invoke("computer_screenshot", {}), /TOOL_DENIED/);
    await assert.rejects(invoke("shell_exec", { command: "bad" }), /TOOL_DENIED/);
    return invoke("remote_read", { path: "fixture" });
  }, event => {
    if (event.type === "approval") void broker.request({ action: "approval", approval: event.approval, allow: true });
    if (event.type === "turn" && event.status === "completed" && event.chat !== root) done.resolve(event.chat);
  }, ["remote_read"]);
  const root = create();
  await run(root, "parent");
  const child = await done.promise;
  assert.notEqual(root, child);
  assert.equal(journal.get("owner", "workspace", child).effort, "high");
  assert.throws(() => journal.get("other", "workspace", child), /CHAT_UNAVAILABLE/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, child);
  assert.equal(calls[0].deviceId, "client");
  assert.equal(journal.history("owner", "workspace", child).at(-1).body, "ok");
});

test("native child calls require a verified parent and live turn, screenshot is a model image only", async () => {
  const called = [], events = [], signal = new AbortController().signal;
  assert.match(codexConfig, /multi_agent_v2_dynamic_tools = true/);
  for (const feature of ["shell_tool", "view_image", "apps", "plugins"]) assert.ok(codexConfig.includes(feature + " = false"));
  const rpc = { request: async (method, p) => {
    if (method === "thread/start") {
      assert.deepEqual(p.environments, []);
      assert.equal(p.sandbox, "read-only");
      return { thread: { id: "root" } };
    }
    if (method === "thread/read") return { thread: { id: p.threadId, parentThreadId: "other", turns: [] } };
    assert.equal(method, "turn/start");
    const start = threadId => rpc.event("turn/started", { threadId, turn: { id: threadId + "-turn" } });
    start("root");
    rpc.event("thread/started", { thread: { id: "child", parentThreadId: "root" } });
    start("child"); start("stranger");
    const call = (threadId, turnId = threadId + "-turn") => rpc.permission("item/tool/call",
      { threadId, turnId, tool: "computer_screenshot", arguments: {} });
    assert.equal(await call("stranger"), undefined);
    assert.equal(await call("child", "stale"), undefined);
    const output = await call("child");
    assert.equal(output.contentItems[0].text, '{"width":640}');
    assert.equal(output.contentItems[1].type, "inputImage");
    assert.match(output.contentItems[1].imageUrl, /^data:image\/png;base64,/);
    rpc.event("turn/completed", { threadId: "child", turn: { id: "child-turn", status: "completed" } });
    assert.equal(await call("child"), undefined);
    rpc.event("item/agentMessage/delta", { threadId: "child", delta: "private" });
    rpc.event("item/agentMessage/delta", { threadId: "root", delta: "done" });
    rpc.event("turn/completed", { threadId: "root", turn: { id: "root-turn", status: "completed" } });
    return { turn: { id: "root-turn" } };
  }};
  const convo = await codexConversation({ rpc, cwd: "private" }, { model: "fixture" }, publicTools(["computer_screenshot"]));
  const result = await convo.prompt("fixture", async name => {
    called.push(name);
    return workspaceOutput(name, { content: [{ type: "text", text: '{"width":640}' },
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] });
  }, signal, delta => events.push(delta));
  assert.deepEqual(called, ["computer_screenshot"]);
  assert.deepEqual(events, ["done"]);
  assert.equal(result, "done");
  assert.throws(() => workspaceOutput("browser_screenshot", { content: [{ type: "image", data: "file:///private", mimeType: "image/png" }] }));
});

test("workspace tools never accept a browser context or a destination from the model", () => {
  const names = Object.keys(workspaceTools);
  assert.equal(publicTools(names).length, names.length);
  for (const url of ["file:///C:/file", "javascript:void(0)", "http://name:secret@example.com"]) {
    assert.throws(() => parseWorkspaceCall(names, "browser_open", { url }));
  }
  assert.throws(() => parseWorkspaceCall(names, "browser_snapshot", { session: randomUUID() }));
  assert.throws(() => parseWorkspaceCall(names, "computer_click", { x: 2, y: 3, refWidth: 800, refHeight: 600, device: "server" }));
  assert.throws(() => parseWorkspaceCall(["remote_read"], "fs_delete", { path: "x" }));
});

test("temporary Chromium contexts on the working PC isolate tabs and render PNG", {timeout: 30000}, async t => {
  const actions = new Map(), session = randomUUID(), other = randomUUID();
  const close = registerWorkspaceBrowser((name, desc, schema, read, run) => actions.set(name, run), { headless: true });
  if (!close) return t.skip("Chrome/Edge not installed");
  const server = createServer((req, res) => res.writeHead(200, {"Content-Type":"text/html"}).end(
    '<button onclick="this.textContent=123">Fixture</button>'));
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(async () => { await close(); server.close(); });
  const call = (name, args = {}) => actions.get("browser_" + name)({session, ...args}, t.signal);
  const snapshot = await call("open", { url: "http://127.0.0.1:" + server.address().port });
  const ref = snapshot.tree.match(/ref=(e\d+)/)[1];
  assert.deepEqual(await call("tabs", { session: other }), []);
  await call("click", { ref, revision: snapshot.revision });
  await assert.rejects(call("click", { ref, revision: snapshot.revision }), /Stale/);
  assert.match((await call("snapshot")).tree, /123/);
  assert.equal((await call("screenshot")).subarray(1,4).toString(), "PNG");
  await call("close");
});

test("embedded browser and agent share the selected page, revoke stale refs and isolate chats", { timeout: 45000 }, async t => {
  const actions = new Map(), panel = new EventEmitter(), frames = [], pending = new Map();
  panel.connected = true;
  panel.send = (msg, done) => {
    if (msg.id) pending.get(msg.id)?.(msg);
    if (msg.frame) frames.push(msg);
    done();
  };
  const stop = registerWorkspaceBrowser((name, desc, schema, read, run) => actions.set(name, run), { headless: true, panel });
  if (!actions.size) { await stop(); return t.skip("Chrome/Edge not installed"); }
  const site = createServer((req,res) => res.writeHead(200, {"Content-Type":"text/html"}).end(
    '<input aria-label="Test" autofocus><button onclick="this.textContent=123">Fixture</button>'));
  site.listen(0,"127.0.0.1"); await once(site,"listening");
  t.after(async () => { await stop(); site.close(); });
  const url = "http://127.0.0.1:" + site.address().port;
  const view = randomUUID(), token = randomUUID(), draft = randomUUID(), session = randomUUID(), other = randomUUID();
  const post = (session, op, args = {}) => new Promise(resolve => {
    const id = randomUUID();
    pending.set(id, resolve);
    panel.emit("message", {kind:"browser", view, session, id, command:{action:"browser", token, op, ...args}});
  });
  const call = (name, args = {}) => actions.get("browser_"+name)({session, ...args}, t.signal);
  assert.ok((await post(draft,"watch",{width:700,height:550})).result);
  assert.ok((await post(draft,"open",{url:"file:///unavailable"})).error);
  assert.ok((await post(draft,"open",{url})).result);
  for (let i=0;i<100 && !frames.length;i++) await new Promise(resolve=>setTimeout(resolve,50));
  assert.ok(frames.length);
  panel.emit("message", {kind:"adopt", view, draft, session});
  await post(session,"watch",{width:700,height:550});
  const [{tab}] = await call("tabs");
  assert.equal(tab, frames.at(-1).tab);
  assert.deepEqual(await call("tabs",{session:other}), []);
  assert.ok((await post(other,"text",{tab,text:"other"})).error);
  const first = await call("snapshot");
  const ref = first.tree.match(/button "Fixture" \[ref=(\w+)\]/)[1];
  assert.ok((await post(session,"text",{tab,text:"typed-in-panel"})).result);
  await assert.rejects(call("click",{revision:first.revision,ref}),/Stale/);
  const next = await call("snapshot");
  assert.match(next.tree,/typed-in-panel/);
  await call("click",{ref,revision:next.revision});
  assert.match((await call("snapshot")).tree,/123/);
  await call("open",{url:url+"/two"});
  assert.ok((await post(session,"text",{tab,text:"stale"})).error);
  assert.ok((await post(session,"select",{tab})).result);
  assert.equal((await call("tabs")).find(t=>t.active).tab,tab);
  assert.ok((await post(session,"hide")).result);
  assert.ok((await post(session,"text",{tab,text:"hidden"})).error);
});

test("Chromium redacts protected inputs in main and child frames and keeps normal values", { timeout: 30000 }, async t => {
  const actions = new Map(), session = randomUUID();
  const close = registerWorkspaceBrowser((name, desc, schema, read, run) => actions.set(name, run), { headless: true });
  if (!close) return t.skip("Chrome/Edge not installed");
  const server = createServer((req, res) => res.writeHead(200, { "Content-Type": "text/html" }).end(
    '<input aria-label="User" value="ordinary"><input aria-label="Pass" type="password" value="private-one">' +
    '<input autocomplete="one-time-code" value="private-two">' +
    '<iframe srcdoc="<input type=password value=private-three>"></iframe>'));
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(async () => { await close(); server.close(); });
  const call = (name, args = {}) => actions.get("browser_" + name)({session, ...args}, t.signal);
  const first = await call("open", { url: "http://127.0.0.1:" + server.address().port });
  assert.doesNotMatch(first.tree, /private-/);
  assert.match(first.tree, /ordinary/);
  const ref = first.tree.match(/"Pass" \[ref=((?:f\d+)?e\d+)\] \[protected\]/)[1];
  await call("fill", { ref, revision: first.revision, text: "private-four" });
  const snapshot = await call("snapshot");
  assert.doesNotMatch(snapshot.tree, /private-/);
  assert.equal(snapshot.tree.match(/\[protected\]/g).length, 3);
});

test("only client configured skills and MCP servers are available", async t => {
  const dir = await mkdtemp(join(tmpdir(), "tr-extensions-"));
  const actions = new Map();
  await mkdir(join(dir, "agent-workspace"));
  await mkdir(join(dir, ".agents", "skills", "fixture"), { recursive: true });
  await writeFile(join(dir, ".agents", "skills", "fixture", "SKILL.md"), "fixture");
  const fixture = `
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const {id,method,params} = JSON.parse(line);
      if (id === undefined) return;
      const result = method === "initialize" ? {protocolVersion:params.protocolVersion, capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}}
        : method === "tools/list" ? {tools:[{name:"echo",inputSchema:{type:"object"}}]}
        : {content:[{type:"text",text:params.arguments.message}]};
      console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
    });`;
  await writeFile(join(dir, "agent-workspace", "mcp-servers.json"), JSON.stringify({ fixture: { command: process.execPath, args: ["-e", fixture] } }));
  const close = await registerWorkspaceExtensions((name, desc, schema, read, run) => actions.set(name, run), dir, dir);
  t.after(async () => { await close(); await rm(dir, {recursive:true, force:true}); });
  assert.equal((await actions.get("client_skills")())[0].name, "fixture");
  assert.deepEqual(await actions.get("client_mcp_list")({}, t.signal), ["fixture"]);
  assert.equal((await actions.get("client_mcp_list")({server:"fixture"}, t.signal))[0].name, "echo");
  const reply = await actions.get("client_mcp_call")({server:"fixture", tool:"echo", json:'{"message":"fixture-data"}'}, t.signal);
  assert.equal(reply.text, "fixture-data");
  await assert.rejects(actions.get("client_mcp_call")({server: "unknown", tool: "x", json:"{}"}, t.signal), /Unknown/);
});

test("Windows package registers full workspace tools only on the client and delivers a real image", {
  skip: !process.env.TR_EXE || process.platform !== "win32", timeout: 30000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "tr-workspace-check-"));
  const file = join(dir, "full.json");
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  await writeFile(file, JSON.stringify({ access: "full" }));
  await writeFile(join(dir, "fixture.png"), Buffer.from(png, "base64"));
  const hash = createHash("sha256").update(JSON.stringify(await loadProfile(file))).digest("hex");
  const client = new Client({ name: "test-workspace", version: "1" });
  t.after(async () => { await client.close(); await rm(dir, {recursive:true, force:true, maxRetries:5}); });
  await client.connect(new StdioClientTransport({
    command: process.env.TR_EXE, args: ["mcp", "--config", file, "--pair-hash", hash],
    env: { ...process.env, TR_WORKSPACE_CLIENT: "1", TUNNEL_REMOTE_DATA_DIR: dir }, stderr: "ignore",
  }));
  const { tools } = await client.listTools();
  for (const name of ["client_view_image", "client_skills", "browser_open", "browser_screenshot", "computer_screenshot",
    "computer_click", "computer_key", "computer_drag", "shell_exec", "fs_delete"]) assert.ok(tools.some(t => t.name === name), name);
  const image = workspaceOutput("client_view_image", await client.callTool({ name: "client_view_image", arguments: { path: join(dir, "fixture.png") } }));
  assert.equal(image.imageUrl, "data:image/png;base64," + png);
});

test("auto mode assesses exact arguments and asks only for uncertain, out of scope or dangerous actions", { timeout: 5000 }, async t => {
  const approvals = [], checks = [];
  const { broker, run, create, calls } = setup(t, async (_, tools, text, invoke) => {
    await invoke("shell_exec", { command: "Get-ChildItem", cwd: "C:/Project" });
    await invoke("fs_write", { path: "C:/Project/notes.txt", content: "fixture" });
    await invoke("shell_exec", { command: "publish fixture" });
    await invoke("shell_exec", { command: "unrelated" });
    await invoke("browser_open", { url: "https://example.test/unknown" });
    await invoke("shell_exec", { command: "bad-response" });
    await invoke("shell_exec", { command: "offline" });
    await invoke("fs_delete", { path: "C:/Project", recursive: true });
    return "done";
  }, event => {
    if (event.type !== "approval") return;
    approvals.push(event);
    void broker.request({ action: "approval", approval: event.approval, allow: true });
  }, ["shell_exec", "fs_write", "browser_open", "fs_delete"], async ({ input }) => {
    const proposal = JSON.parse(input);
    checks.push(proposal);
    const command = proposal.arguments.command;
    if (command === "bad-response") return '{"risk":"low"}';
    if (command === "offline") throw new Error("private provider details");
    const risk = command === "publish fixture" ? "high" : proposal.tool === "browser_open" ? "unknown" : "low";
    return JSON.stringify({ risk, inScope: command !== "unrelated", reason: "review " + risk });
  });
  const chat = create();
  await broker.request({ action: "access", chat, mode: "auto" });
  await run(chat, "list files and write a note");
  assert.equal(checks.length, 7);
  assert.equal(checks[0].currentTask, "list files and write a note");
  assert.equal(checks[0].arguments.cwd, "C:/Project");
  assert.equal(checks[1].arguments.content, "fixture");
  assert.equal(calls.length, 8);
  assert.deepEqual(approvals.map(e => e.tool), ["shell_exec", "shell_exec", "browser_open", "shell_exec", "shell_exec", "fs_delete"]);
  assert.equal(approvals[0].reason, "review high");
  assert.equal(approvals[1].arguments.command, "unrelated");
  assert.equal(approvals[2].reason, "review unknown");
  assert.match(approvals[3].reason, /вручную/);
  assert.equal(approvals[4].reason, approvals[3].reason);
  assert.match(approvals[5].reason, /удаление/);
});

test("late model decisions cannot override a mode change, rejection or cancellation", { timeout: 5000 }, async t => {
  const checks = [], approvals = [];
  const { broker, run, create, calls } = setup(t, (_, tools, text, invoke) => invoke("shell_exec", { command: text }),
    event => { if (event.type === "approval") approvals.push(event); }, ["shell_exec"],
    async () => { const pending = Promise.withResolvers(); checks.push(pending); return pending.promise; });
  const chat = create(), tick = () => new Promise(resolve => setImmediate(resolve));
  const allow = '{"risk":"low","inScope":true,"reason":"fixture"}';
  await broker.request({ action: "access", chat, mode: "auto" });
  const result = assert.rejects(run(chat, "first"), /TOOL_DENIED/);
  await tick();
  await broker.request({ action: "access", chat, mode: "ask" });
  checks[0].resolve(allow);
  await tick();
  assert.equal(approvals.length, 1);
  await broker.request({ action: "approval", approval: approvals[0].approval, allow: false });
  await result;
  await broker.request({ action: "access", chat, mode: "auto" });
  const cancelled = assert.rejects(run(chat, "second"), /CANCELLED/);
  await tick();
  await broker.request({ action: "cancel", chat });
  await cancelled;
  checks[1].resolve(allow);
  await tick();
  assert.deepEqual(calls, []);
});

test("review evidence tracks exact browser refs and expires after interaction", () => {
  const evidence = {};
  recordEvidence(evidence, "browser_snapshot", JSON.stringify({ url: "https://example.test", revision: 5,
    tree: '- button "Save draft" [ref=e1]\n- button "Buy" [ref=e10]' }));
  const args = { revision: 5, ref: "e1" };
  assert.equal(reviewContext("browser_click", args, evidence).page.target, '- button "Save draft" [ref=e1]');
  assert.deepEqual(reviewContext("browser_click", { ...args, revision: 4 }, evidence), {});
  recordEvidence(evidence, "browser_click", "ok");
  assert.deepEqual(reviewContext("browser_click", args, evidence), {});
});

test("OpenCode review uses the bound inference endpoint with no action tools", async t => {
  const server = createServer(async (req, res) => {
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.authorization, "Bearer fixture");
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    assert.equal(request.model, "model");
    assert.equal(request.tools, undefined);
    assert.equal(JSON.parse(request.messages[1].content).arguments.command, "pwd");
    res.end(JSON.stringify({ choices: [{ message: { content: '{"risk":"low","inScope":true,"reason":"fixture"}' } }] }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => server.close());
  const review = completionReviewer(server.address().port, "fixture", "agy/model");
  const result = await assessOperation(review, { currentTask: "location", name: "shell_exec", args: { command: "pwd" }, context: {} }, t.signal);
  assert.equal(result.allow, true);
});

test("sensitive reads and blind desktop actions are held even if a model would say low", { timeout: 5000 }, async t => {
  const approvals = [];
  const { broker, run, create, calls } = setup(t, async (_, tools, text, invoke) => {
    await invoke("fs_read", { path: "C:/Project/README.md" });
    await invoke("fs_read", { path: "C:/Project/.env" });
    await invoke("computer_key", { key: "Enter" });
    return "done";
  }, event => {
    if (event.type !== "approval") return;
    approvals.push(event);
    void broker.request({ action: "approval", approval: event.approval, allow: true });
  }, ["shell_exec", "fs_read", "computer_key"], async () => '{"risk":"low","inScope":true,"reason":"fixture"}');
  const chat = create();
  await broker.request({ action: "access", chat, mode: "auto" });
  await run(chat, "fixture");
  assert.equal(calls.length, 3);
  assert.deepEqual(approvals.map(e => e.tool), ["fs_read", "computer_key"]);
  assert.equal(approvals[0].arguments.path, "C:/Project/.env");
});
