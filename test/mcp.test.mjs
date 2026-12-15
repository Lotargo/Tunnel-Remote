import test from "node:test";
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, readFile, rename, rm, symlink, link, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { filterMatches, loadProfile, readPolicy } from "../src/workspace.mjs";
import { bindSession } from "../src/opencode.mjs";
import { mxcOptions, workerOptions } from "../src/mxc.mjs";
import { agentWindow, waitForField, windowFixture, windowLab, windowProfile } from "../scripts/window-fixture.mjs";

// A partially written profile must revoke every section. Use atomic replacement
// when testing a deliberate change to just one section during a live session.
async function replaceProfile(file, profile) {
  await writeFile(file + ".next", JSON.stringify(profile));
  await rename(file + ".next", file);
}

async function fixture(t) {
  const parent = await realpath(tmpdir());
  const home = await mkdtemp(join(parent, "tr-test-"));
  const workspace = join(home, "demo");
  const config = join(home, "mcp.json");
  await mkdir(workspace);
  const local = join(home, "AppData", "Local");
  const roaming = join(home, "AppData", "Roaming");
  await mkdir(local, { recursive: true });
  await mkdir(roaming, { recursive: true });
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  async function connect(options = {}, existing = false) {
    if (!existing && options.access !== "window") {
      const standalone = ["agent", "browser"].includes(options.access);
      await replaceProfile(config, standalone ? options : { workspace, ...options });
    }
    const command = process.env.TR_EXE || process.execPath;
    const args = process.env.TR_EXE ? [] : [resolve("src/cli.mjs")];
    const env = {
      OPENCODE_DISABLE_AUTOUPDATE: "true", OPENCODE_DISABLE_MODELS_FETCH: "true",
      HOME: home, USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: local,
      XDG_DATA_HOME: home, XDG_STATE_HOME: home, XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home,
    };
    const transport = new StdioClientTransport({
      command, args: [...args, "mcp", "--config", config], cwd: home, env,
    });
    const client = new Client({ name: "tr-test", version: "1" });
    clients.push(client);
    await client.connect(transport, { timeout: 25000 });
    const call = (name, args = {}) => client.callTool({ name, arguments: args });
    async function value(...args) {
      const result = await call(...args);
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    }
    return { client, call, value };
  }
  return { home, workspace, config, connect };
}

test("read profile over MCP stdio has no mutation or delegation tools", async (t) => {
  const { workspace, connect } = await fixture(t);
  await mkdir(join(workspace, "src"));
  await writeFile(join(workspace, "src", "пример.txt"), "Привет\n");
  await writeFile(join(workspace, ".env"), "private");
  const { client, value, call } = await connect();
  assert.deepEqual((await client.listTools()).tools.map(x => x.name).sort(),
    ["remote_info", "remote_list", "remote_read"]);
  assert.equal((await value("remote_info")).opencode, null);
  assert.deepEqual((await value("remote_list")).entries, [{ name: "src", type: "directory" }]);
  assert.equal((await value("remote_read", { path: "src/пример.txt" })).text, "Привет\n");
  assert.equal((await call("opencode_send", { text: "test" })).isError, true);
});

test("paths, links and large or binary files are rejected without revealing host paths", async (t) => {
  const { workspace, home, config, connect } = await fixture(t);
  const { call } = await connect();
  await symlink(home, join(workspace, "other"), "junction");
  await link(config, join(workspace, "alias"));
  await writeFile(join(workspace, "big"), Buffer.alloc(131073, 65));
  await writeFile(join(workspace, "binary"), Buffer.from([255, 0]));
  for (const path of ["../mcp.json", "other/mcp.json", "alias", "a\\..\\mcp.json", config,
    "/absolute", "C:/file", ".env", "key.pem", "NUL", "a:b", "binary", "big"]) {
    const reply = await call("remote_read", { path });
    assert.equal(reply.isError, true, path);
    assert.ok(!reply.content[0].text.includes(home));
  }
  assert.equal((await call("remote_list", { path: "other" })).isError, true);
});

test("profiles fail closed on missing executable, typos and embedded config", async (t) => {
  const { config, home, workspace } = await fixture(t);
  for (const options of [{ access: "delegate" }, { access: "admin" }, { workspace: home },
    { workspace: "." }, { sessionID: "ses_123" }, { allowShell: true }]) {
    await replaceProfile(config, { workspace, ...options });
    await assert.rejects(loadProfile(config));
  }
});

test("session is pinned, concurrent open is idempotent and prompts never retry", async (t) => {
  const { workspace, home } = await fixture(t);
  const data = { id: "ses_test", location: { directory: workspace } };
  const writes = [];
  const session = bindSession({ workspace }, async (path, body) => {
    if (body) writes.push({ path, body });
    if (path.endsWith("/prompt")) throw new Error("lost acknowledgement");
    return { data };
  });
  await Promise.all([session.open(), session.open()]);
  await assert.rejects(session.send("Demo"), /lost acknowledgement/);
  data.location.directory = home;
  await assert.rejects(session.send("Second"), /Unexpected/);
  assert.deepEqual(writes, [
    { path: "/session", body: { title: "Tunnel Remote" } },
    { path: "/session/ses_test/prompt", body: { text: "Demo" } },
  ]);
});

test("delegate returns text and pending count, without private tool or reasoning blocks", async (t) => {
  const { workspace } = await fixture(t);
  const sessionID = "ses_test";
  const session = bindSession({ workspace, sessionID }, async (path, body) => {
    if (path.endsWith("/prompt")) {
      assert.deepEqual(body, { text: "Demo" });
      return { data: { id: "msg_1" } };
    }
    if (path.endsWith("/permission")) return { data: [{ detail: "private" }] };
    if (path.includes("/message")) return { data: [
      { type: "user", id: "msg_1", payload: { text: "Demo" } },
      { type: "assistant", id: "msg_2", finish: "stop", content: [
        { type: "text", text: "Result" }, { type: "reasoning", text: "private" },
        { type: "tool", state: { output: "private" } },
      ] },
    ] };
    return { data: { id: sessionID, location: { directory: workspace } } };
  });
  assert.deepEqual(await session.send("Demo"), { sessionID, messageID: "msg_1", queued: true });
  const result = await session.status();
  assert.equal(result.pendingPermissions, 1);
  assert.deepEqual(result.messages.map(x => x.text), ["Demo", "Result"]);
  assert.ok(!JSON.stringify(result).includes("private"));
});

test("real OpenCode v2 with isolated user data, no inference", {
  skip: !process.env.TR_OPENCODE, timeout: 50000,
}, async (t) => {
  const { connect } = await fixture(t);
  const options = { access: "delegate", opencode: process.env.TR_OPENCODE };
  const { value, client, call } = await connect(options);
  assert.match((await value("remote_info")).opencode, /^2\./);
  assert.equal((await call("opencode_open", { sessionID: "ses_other" })).isError, true);
  const { sessionID } = await value("opencode_open");
  assert.match(sessionID, /^ses_/);
  assert.deepEqual(await value("opencode_status"), { sessionID, messages: [], pendingPermissions: 0 });
  assert.equal((await value("opencode_interrupt")).interrupted, false);
  await client.close();
  const next = await connect({ ...options, sessionID });
  assert.deepEqual(await next.value("opencode_open"), { sessionID });
});

test("browser profile rejects mixed capabilities, credentials, local files and remote plaintext HTTP", async (t) => {
  const { config, workspace } = await fixture(t);
  const options = { access: "browser", executable: process.execPath, startUrl: "https://example.org/" };
  for (const extra of [{ workspace }, { mode: "admin" }, { executable: "chrome" },
    { startUrl: "https://user:pass@example.org" }, { startUrl: "file:///demo.html" },
    { startUrl: "http://example.org/" }, { startUrl: "javascript:alert(1)" }]) {
    await replaceProfile(config, { ...options, ...extra });
    await assert.rejects(loadProfile(config));
  }
  await replaceProfile(config, options);
  assert.equal((await loadProfile(config)).mode, "view");
});

async function site(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return "http://127.0.0.1:" + server.address().port;
}

function ref(tree, role) {
  const line = tree.split("\n").find(line => line.includes(role));
  assert.ok(line, "Missing " + role + " in " + tree);
  return line.match(/\[ref=(\w+)\]/)[1];
}

const browserTest = { skip: !process.env.TR_BROWSER, timeout: 50000 };
test("browser view isolates tools, rejects external redirects and returns MCP image content", browserTest, async (t) => {
  const { connect } = await fixture(t);
  let external = 0, posts = 0;
  const other = await site(t, (_, res) => { external++; res.end("unexpected"); });
  const startUrl = await site(t, (req, res) => {
    if (req.method === "POST") posts++;
    if (req.url === "/redirect") return res.writeHead(302, { location: other }).end();
    res.writeHead(200, { "content-type": "text/html" });
    res.end('<h1>Overview</h1><script>Promise.allSettled([fetch("' + other + '"),fetch("/redirect"),' +
      'fetch("/change",{method:"POST"})]).then(()=>document.querySelector("h1").textContent="Complete")</script>');
  });
  const { client, value, call } = await connect({ access: "browser", executable: process.env.TR_BROWSER, startUrl });
  assert.equal((await value("remote_info")).mode, "view");
  assert.deepEqual((await client.listTools()).tools.map(x => x.name).sort(), [
    "browser_close", "browser_open", "browser_screenshot", "browser_scroll", "browser_snapshot", "remote_info",
  ]);
  assert.equal((await call("browser_open", { url: other })).isError, true);
  assert.equal((await call("browser_click", { ref: "e1", revision: 1 })).isError, true);
  await value("browser_open");
  const shot = (await call("browser_screenshot")).content[0];
  assert.equal(shot.type, "image");
  assert.equal(shot.mimeType, "image/png");
  const png = Buffer.from(shot.data, "base64");
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1280, 800]);
  let tree;
  for (let i = 0; i < 15; i++) {
    tree = (await value("browser_snapshot")).tree;
    if (tree.includes("Complete")) break;
  }
  assert.match(tree, /Complete/);
  assert.equal(external, 0);
  assert.equal(posts, 0);
  assert.deepEqual(await value("browser_close"), { closed: true });
  assert.equal((await call("browser_snapshot")).isError, true);
});

test("browser interaction uses current references and a fresh profile on reopen", browserTest, async (t) => {
  const { connect } = await fixture(t);
  const startUrl = await site(t, (_, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end('<label>Item<input id="item"></label><button id="save">Save</button><h1></h1>' +
      '<script>const h=document.querySelector("h1"); h.textContent=localStorage.demo||"Fresh";' +
      'save.onclick=()=>h.textContent=localStorage.demo=item.value;</script>');
  });
  const { call, value } = await connect({
    access: "browser", executable: process.env.TR_BROWSER, startUrl, mode: "interact",
  });
  const first = await value("browser_open");
  assert.match(first.tree, /Fresh/);
  await value("browser_fill", { ref: ref(first.tree, "textbox"), revision: first.revision, text: "Демо" });
  const stale = { ref: ref(first.tree, "button"), revision: first.revision };
  assert.equal((await call("browser_click", stale)).isError, true);
  const current = await value("browser_snapshot");
  await value("browser_click", { ref: ref(current.tree, "button"), revision: current.revision });
  assert.match((await value("browser_snapshot")).tree, /heading "Демо"/);
  await value("browser_scroll", { pixels: 200 });
  await value("browser_close");
  assert.match((await value("browser_open")).tree, /Fresh/);
  // Client disconnect must also tear down a browser left open.
});

test("window profiles reject overbroad or ambiguous permissions", async (t) => {
  const { config, workspace } = await fixture(t);
  for (const extra of [
    { workspace }, { controls: [] }, { mode: "view" }, { executable: "app.exe" },
    { controls: [{ id: "Item" }, { id: "Item", action: "fill" }] },
    { controls: [{ id: "*" }] }, { controls: [{ id: "Item", action: "keys" }] },
  ]) {
    await replaceProfile(config, { ...windowProfile, ...extra });
    await assert.rejects(loadProfile(config));
  }
  await replaceProfile(config, { access: "window", executable: process.execPath, controls: [{ id: "Item" }] });
  assert.equal((await loadProfile(config)).mode, "view");
});

const windowTest = { skip: !windowLab, timeout: 150000 };
test("WPF view filters unshared, duplicate and password fields and exposes no input tools", windowTest, async (t) => {
  const { config, connect } = await fixture(t);
  const options = { ...windowProfile, mode: "view", controls: windowProfile.controls.map(({ id }) => ({ id })) };
  const demo = await windowFixture(config, options);
  try {
    const { client, value, call } = await connect(options);
    assert.deepEqual((await client.listTools()).tools.map(x => x.name).sort(), ["remote_info", "window_snapshot"]);
    const state = await value("window_snapshot");
    assert.deepEqual(state.controls.map(c => c.id), ["Item", "Save", "Result"]);
    assert.ok(!JSON.stringify(state).includes("private-example"));
    assert.equal((await call("window_invoke", { id: "Save", revision: state.revision })).isError, true);
    assert.equal(await demo.revoke(), 0);
    assert.equal((await call("window_snapshot")).isError, true);
  } finally {
    await demo.close();
  }
});

test("WPF actions bind to the last snapshot and expire when the original window closes", windowTest, async (t) => {
  const { config, connect } = await fixture(t);
  const demo = await windowFixture(config);
  try {
    const { call, value } = await connect(windowProfile);
    const first = await value("window_snapshot");
    await demo.change();
    const wrong = await call("window_invoke", { id: "Item", revision: first.revision });
    assert.equal(wrong.isError, true);
    const stale = await call("window_invoke", { id: "Save", revision: first.revision });
    assert.equal(stale.isError, true);
    assert.match(stale.content[0].text, /устарел/);
    const current = await value("window_snapshot");
    assert.equal(current.controls[0].text, "Changed locally");
    await value("window_fill", { id: "Item", revision: current.revision, text: "Демо" });
    assert.equal((await call("window_fill", { id: "Item", revision: current.revision, text: "stale" })).isError, true);
    const snapshot = () => value("window_snapshot");
    const state = await waitForField(snapshot, "Item", "Демо");
    await value("window_invoke", { id: "Save", revision: state.revision });
    await waitForField(snapshot, "Result", "Saved Демо");
    await demo.close();
    assert.equal((await call("window_snapshot")).isError, true);
    const next = await windowFixture(config);
    try {
      assert.equal((await call("window_snapshot")).isError, true);
      const fresh = await connect(windowProfile);
      assert.equal((await fresh.value("window_snapshot")).controls[0].text, "Sample");
    } finally {
      await next.close();
    }
  } finally {
    await demo.close();
  }
});

test("editing the window policy revokes live access even when the file is restored", windowTest, async (t) => {
  const { config, connect } = await fixture(t);
  const demo = await windowFixture(config);
  try {
    const { call, value } = await connect(windowProfile);
    const { revision } = await value("window_snapshot");
    await writeFile(config, JSON.stringify({
      ...windowProfile, mode: "view", controls: [{ id: "Result" }],
    }));
    assert.equal((await call("window_invoke", { id: "Save", revision })).isError, true);
    const timeout = AbortSignal.timeout(6000);
    const exit = await Promise.race([
      demo.hostClosed,
      once(timeout, "abort").then(() => { throw new Error("Host did not revoke the grant"); }),
    ]);
    assert.equal(exit, 0);
    await replaceProfile(config, windowProfile);
    assert.equal((await call("window_snapshot")).isError, true);
  } finally {
    await demo.close();
  }
});

const browserSettings = { executable: process.execPath, startUrl: "https://example.org/" };
const tools = async client => (await client.listTools()).tools.map(t => t.name).sort();

test("offline VM profile excludes host tools and revokes before any denied start reaches Docker", async t => {
  const { config, workspace, connect } = await fixture(t);
  const vm = { image: "sha256:" + "0".repeat(64), volume: "example-vm", mode: "view" };
  const policy = { access: "agent", vm, permissions: { default: "deny" } };
  for (const changes of [{ permissions: undefined }, { permissions: { default: "allow" } },
    { computer: { mode: "interact" } }, { files: { workspace } }, { window: agentWindow() },
    { browser: browserSettings }, { opencode: { executable: process.execPath, workspace } }]) {
    await replaceProfile(config, { ...policy, ...changes });
    await assert.rejects(loadProfile(config));
  }
  const { client, call, value } = await connect(policy);
  assert.deepEqual(await tools(client), ["computer_screenshot", "remote_info", "vm_start", "vm_stop"]);
  const result = await call("vm_start");
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /запрещено/);
  assert.equal((await value("remote_info")).sandbox.state, "idle");
  await replaceProfile(config, { ...policy, vm: { ...vm, mode: "interact" } });
  assert.equal((await value("remote_info")).capabilities.vm.state, "revoked");
  assert.deepEqual(await tools(client), ["remote_info"]);
});

test("computer needs explicit deny-by-default rules and a live local share", async t => {
  const { config, workspace, connect } = await fixture(t);
  const computer = { mode: "interact", minutes: 5 };
  const permissions = { rules: [{ tool: "computer_screenshot", effect: "allow" }] };
  for (const profile of [
    { computer }, { computer, permissions: { default: "allow" } },
    { computer: { ...computer, minutes: 0 }, permissions },
    { computer: { ...computer, minutes: 61 }, permissions },
    { computer: { ...computer, pid: 123 }, permissions },
  ]) {
    await replaceProfile(config, { access: "agent", ...profile });
    await assert.rejects(loadProfile(config));
  }
  const { client, value, call } = await connect({ access: "agent", computer, files: { workspace }, permissions });
  assert.deepEqual((await value("remote_info")).capabilities.computer, { mode: "interact", state: "unavailable" });
  assert.deepEqual(await tools(client), ["remote_info", "remote_list"]);
  assert.equal((await call("computer_screenshot")).isError, true);
  await writeFile(config + ".desktop-session", JSON.stringify({ pipe: "untrusted", policy: "stale" }));
  assert.deepEqual(await tools(client), ["remote_info", "remote_list"]);
});

test("permission visibility is separate from runtime checks and cannot grant tools", async t => {
  const { config, workspace, connect } = await fixture(t);
  await mkdir(join(workspace, "docs"));
  await mkdir(join(workspace, "docs-old"));
  await writeFile(join(workspace, "docs", "visible.txt"), "demo");
  await writeFile(join(workspace, "docs", "private.txt"), "not for export");
  await writeFile(join(workspace, "docs-old", "visible.txt"), "different folder");
  const permissions = { enabledTools: ["remote_read", "remote_list", "browser_fill"],
    rules: [
      { tool: "remote_read", path: "docs/private.txt", effect: "deny" },
      { tool: "remote_read", path: "docs", effect: "allow" },
    ] };
  const profile = { access: "agent", files: { workspace, mode: "read" }, permissions };
  const { client, call, value } = await connect(profile);
  assert.deepEqual(await tools(client), ["remote_info", "remote_list", "remote_read"]);
  assert.deepEqual(await value("remote_read", { path: "docs/visible.txt" }), { text: "demo" });
  for (const path of ["docs-old/visible.txt", "docs/private.txt", "DOCS/PRIVATE.TXT"]) {
    assert.match((await call("remote_read", { path })).content[0].text, /запрещено/);
  }
  assert.match((await call("remote_list")).content[0].text, /запрещено/);
  const updated = { ...profile, permissions: { default: "allow", enabledTools: ["remote_list"] } };
  await replaceProfile(config, updated);
  assert.equal((await value("remote_info")).capabilities.files.state, "revoked");
  assert.deepEqual(await tools(client), ["remote_info"]);
  const next = await connect(updated);
  assert.deepEqual(await tools(next.client), ["remote_info", "remote_list"]);
  assert.equal((await next.call("remote_read", { path: "docs/visible.txt" })).isError, true);
});

test("permissions and MXC reject invalid tool names, conditions, modes and local launchers", async t => {
  const { workspace, config } = await fixture(t);
  const base = { access: "agent", files: { workspace } };
  for (const permissions of [
    { enabledTools: ["remote_look"] }, { default: "always" }, { enabledTools: ["remote_list", "remote_list"] },
    { rules: [{ tool: "remote_read", path: "../", effect: "allow" }] },
    { rules: [{ tool: "remote_find", path: "docs", effect: "allow" }] },
    { rules: [{ tool: "window_snapshot", id: "ok", effect: "ask" }] },
  ]) {
    await replaceProfile(config, { ...base, permissions });
    await assert.rejects(loadProfile(config));
  }
  const codex = join(workspace, "codex.exe");
  const sandbox = { type: "mxc", codex };
  for (const settings of [
    { mode: "plan", sessionID: "ses_fixture", sandbox },
    { mode: "tools", sandbox: { ...sandbox, persist: true } },
    { mode: "tools", sandbox: { ...sandbox, network: "loopback" } },
    { mode: "build", sandbox: { ...sandbox, network: "unrestricted" } },
    { mode: "build", sandbox: { ...sandbox, writableRoots: [workspace] } },
  ]) {
    await replaceProfile(config, { ...base, opencode: { executable: process.execPath, workspace, ...settings } });
    await assert.rejects(readPolicy(config));
  }
  await writeFile(codex, "fixture");
  for (const mode of ["plan", "build", "tools"]) {
    const opencode = { workspace, executable: process.execPath, mode, sandbox: { type: "mxc", codex } };
    await replaceProfile(config, { ...base, opencode });
    await assert.rejects(loadProfile(config));
  }
});

test("MXC refuses a broken launcher without falling back to ordinary OpenCode", {
  skip: process.platform !== "win32",
}, async t => {
  const { home, workspace, connect } = await fixture(t);
  const codex = join(home, "codex.exe");
  await writeFile(codex, "invalid");
  const { client, call, value } = await connect({ access: "agent", files: { workspace },
    opencode: { executable: process.env.TR_OPENCODE || process.execPath, workspace, sandbox: { type: "mxc", codex } } });
  const failure = await call("remote_find", { query: "needle" });
  assert.equal(failure.isError, true);
  assert.match(failure.content[0].text, /MXC/);
  assert.ok(!failure.content[0].text.includes(home));
  assert.deepEqual(await tools(client), ["remote_info", "remote_list"]);
  const info = await value("remote_info");
  assert.equal(info.sandbox.state, "unavailable");
  assert.equal(info.capabilities.opencode.state, "unavailable");
  assert.equal(info.opencode, null);
  assert.deepEqual((await value("remote_list")).entries, []);
});

async function localReviewer(t, config) {
  const reviewer = spawn(process.env.TR_EXE || process.execPath,
    [...(process.env.TR_EXE ? [] : [resolve("src/cli.mjs")]), "review", "--config", config],
    { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => reviewer.kill());
  const output = createInterface({ input: reviewer.stdout })[Symbol.asyncIterator]();
  async function until(pattern) {
    for (;;) {
      const result = await output.next();
      assert.equal(result.done, false);
      const match = result.value.match(pattern);
      if (match) return match[0];
    }
  }
  await until(/Review готов/);
  return { reviewer, until };
}

test("approval is local, one-use and cancelled on an active profile change", { timeout: 55000 }, async t => {
  const { workspace, config, connect } = await fixture(t);
  const profile = { access: "agent", files: { workspace, mode: "read" }, permissions: {
    rules: [{ tool: "remote_read", effect: "allow" }, { tool: "remote_read", path: "check.txt", effect: "ask" }],
  } };
  await writeFile(join(workspace, "check.txt"), "reviewed");
  const { call, value } = await connect(profile);
  const read = () => call("remote_read", { path: "check.txt" });
  assert.match((await read()).content[0].text, /подтверждения/);
  const { reviewer, until } = await localReviewer(t, config);
  const pending = read();
  await until(/remote_read .*check\.txt/);
  const code = await until(/allow [a-f0-9]{8}/);
  reviewer.stdin.write(code + "\n");
  assert.deepEqual(JSON.parse((await pending).content[0].text), { text: "reviewed" });
  const replay = read();
  assert.notEqual(await until(/allow [a-f0-9]{8}/), code);
  reviewer.stdin.write(code + "\n");
  assert.match((await replay).content[0].text, /подтверждения/);
  if (process.env.TR_EXE) {
    const expired = read();
    const old = await until(/allow [a-f0-9]{8}/);
    assert.match((await expired).content[0].text, /подтверждения/);
    await until(/Запрос закрыт/);
    reviewer.stdin.write(old + "\n");
  }
  const last = read();
  await until(/allow [a-f0-9]{8}/);
  assert.match((await read()).content[0].text, /подтверждения/);
  await replaceProfile(config, { ...profile, permissions: { default: "allow" } });
  assert.equal((await value("remote_info")).capabilities.files.state, "revoked");
  assert.match((await last).content[0].text, /отозван/);
  const closed = once(reviewer, "exit");
  reviewer.stdin.end();
  assert.equal((await closed)[0], 0);
  await assert.rejects(readFile(config + ".review-session"), { code: "ENOENT" });
});

test("harness grants reject cross-project search, permission overrides and ambiguous modes", async t => {
  const { config, home, workspace } = await fixture(t);
  const executable = process.execPath;
  const files = { workspace };
  const other = join(home, "other");
  await mkdir(other);
  const local = join(workspace, "local.exe");
  await writeFile(local, "fixture");
  for (const extra of [
    { workspace: other }, { mode: "admin" }, { permissions: [] }, { sessionID: "ses_123" },
    { executable: local }, { executable: "opencode" }, { workspace: home }, { agent: "build" },
  ]) {
    await replaceProfile(config, { access: "agent", files, opencode: { executable, workspace, ...extra } });
    await assert.rejects(loadProfile(config));
  }
  await replaceProfile(config, { access: "agent", opencode: { executable, workspace } });
  await assert.rejects(loadProfile(config));
});

test("harness search filters hidden names, links, stale entries and traversal", async t => {
  const { workspace, home } = await fixture(t);
  await mkdir(join(workspace, "src"));
  await writeFile(join(workspace, "src", "demo.txt"), "ok");
  await writeFile(join(workspace, ".env"), "hidden");
  await writeFile(join(home, "private"), "private");
  await link(join(home, "private"), join(workspace, "alias"));
  await symlink(home, join(workspace, "outside"), "junction");
  const paths = ["missing", "alias", "outside/private", "../private", ".env", "src/", "src/demo.txt"];
  assert.deepEqual((await filterMatches(workspace, paths.map(path => ({ path })))).entries,
    [{ path: "src", type: "directory" }, { path: "src/demo.txt", type: "file" }]);
});

test("harness validates the native agent and denies policy drift before sending", async t => {
  const { workspace } = await fixture(t);
  for (const mode of ["plan", "build"]) {
    let record;
    const session = bindSession({ workspace, mode }, async (path, body) => {
      if (path === "/session") record = { ...body, location: { directory: workspace }, id: "ses_test" };
      else if (path.endsWith("/prompt")) assert.fail("must not post");
      else if (path.endsWith("/diff")) return { data: [{ file: "secret", patch: "private", additions: 2, deletions: 1 }] };
      return { data: record };
    });
    await session.open();
    assert.equal(record.agent, mode);
    assert.deepEqual(record.permissions.map(rule => rule.action),
      ["external_directory", "shell", "subagent", ...(mode === "plan" ? ["edit"] : [])]);
    assert.ok(record.permissions.every(rule => rule.effect === "deny" && rule.resource === "*"));
    assert.deepEqual(await session.changes(), { sessionID: "ses_test", files: 1, additions: 2, deletions: 1 });
    record.agent = "other";
    await assert.rejects(session.send("Demo"), /Unexpected/);
    record.agent = mode;
    record.permissions = [...record.permissions, { action: "*", effect: "allow", resource: "*" }];
    await assert.rejects(session.send("Demo"), /Unexpected/);
  }
});

const harnessTest = { skip: !process.env.TR_OPENCODE, timeout: 50000 };
test("MXC profile allows disposable writes and blocks a synthetic project write", {
  skip: !process.env.TR_CODEX, timeout: 25000,
}, async t => {
  const { home, workspace } = await fixture(t);
  const { cwd, env, args } = mxcOptions(join(home, "state"), {
    SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, DEMO_API_KEY: "synthetic",
  });
  assert.equal(env.SYSTEMDRIVE.toUpperCase(), process.env.SystemRoot.slice(0, 2).toUpperCase());
  assert.equal(env.DEMO_API_KEY, undefined);
  await mkdir(cwd);
  const file = join(workspace, "unchanged.txt");
  await writeFile(file, "original");
  const probe = `
    const fs = require("node:fs");
    fs.writeFileSync("private.txt", "ok");
    console.log(fs.readFileSync(process.argv[1], "utf8"));
    try { fs.writeFileSync(process.argv[1], "modified"); }
    catch (e) { console.log(e.code); }
  `;
  const output = execFileSync(process.env.TR_CODEX, [...args, process.execPath, "-e", probe, file],
    { env, cwd, encoding: "utf8", windowsHide: true, timeout: 20000, stdio: ["ignore", "pipe", "pipe"] });
  assert.match(output, /original\s+(EPERM|EACCES)/);
  assert.equal(await readFile(file, "utf8"), "original");
  assert.equal(await readFile(join(cwd, "private.txt"), "utf8"), "ok");
});

test("MXC runs private OpenCode search and revokes the worker with files", {
  skip: !process.env.TR_CODEX || !process.env.TR_OPENCODE, timeout: 65000,
}, async t => {
  const { config, workspace, connect } = await fixture(t);
  await writeFile(join(workspace, "needle.txt"), "demo");
  await writeFile(join(workspace, "needle.key"), "hidden");
  const profile = { access: "agent", files: { workspace },
    permissions: { enabledTools: ["remote_find"], rules: [{ tool: "remote_find", effect: "allow" }] },
    opencode: { workspace, executable: process.env.TR_OPENCODE, sandbox: { type: "mxc", codex: process.env.TR_CODEX } } };
  const { client, value } = await connect(profile);
  assert.deepEqual(await tools(client), ["remote_find", "remote_info"]);
  assert.equal((await value("remote_info")).sandbox.state, "pending");
  for (const query of ["needle", "needle.txt"]) {
    assert.deepEqual(await value("remote_find", { query }), { entries: [{ path: "needle.txt", type: "file" }] });
  }
  const info = await value("remote_info");
  assert.deepEqual(info.sandbox, { type: "mxc", scope: "opencode", state: "running" });
  assert.match(info.opencode, /^2\./);
  await replaceProfile(config, { ...profile, files: undefined });
  assert.equal((await value("remote_info")).sandbox.state, "revoked");
  assert.deepEqual(await tools(client), ["remote_info"]);
});

test("harness tools mode searches with real OpenCode without a model and requires both grants", harnessTest, async t => {
  const { config, workspace, connect } = await fixture(t);
  await writeFile(join(workspace, "needle.txt"), "Hello");
  await writeFile(join(workspace, "needle.key"), "hidden");
  const profile = { access: "agent", files: { workspace }, browser: browserSettings,
    opencode: { workspace, executable: process.env.TR_OPENCODE } };
  const { client, value, call } = await connect(profile);
  assert.equal((await value("remote_info")).opencode, null);
  assert.equal((await call("opencode_open")).isError, true);
  assert.deepEqual(await value("remote_find", { query: "needle" }), { entries: [{ path: "needle.txt", type: "file" }] });
  assert.match((await value("remote_info")).opencode, /^2\./);
  await replaceProfile(config, { ...profile, files: undefined });
  const info = await value("remote_info");
  assert.equal(info.capabilities.opencode.state, "revoked");
  assert.equal(info.opencode, null);
  assert.equal(info.capabilities.browser.state, "active");
  assert.ok(!(await tools(client)).includes("remote_find"));
});

test("harness pins a real plan session, resumes it and revokes it independently", harnessTest, async t => {
  const { config, workspace, connect } = await fixture(t);
  await writeFile(join(workspace, "item.txt"), "ok");
  const files = { workspace, mode: "read" };
  const opencode = { workspace, mode: "plan", executable: process.env.TR_OPENCODE };
  const profile = { access: "agent", files, opencode };
  const { client, value, call } = await connect(profile);
  const [first, second] = await Promise.all([value("opencode_open"), value("opencode_open")]);
  assert.deepEqual(first, second);
  const { sessionID } = first;
  assert.equal((await call("opencode_send", { text: "ignored", agent: "build" })).isError, true);
  const status = await value("opencode_status");
  assert.equal(status.agent, "plan");
  assert.equal(status.phase, "idle");
  assert.equal((await value("opencode_changes")).files, 0);
  await replaceProfile(config, { ...profile, opencode: { ...opencode, mode: "build" } });
  assert.equal((await call("opencode_status")).isError, true);
  assert.equal((await value("remote_info")).capabilities.opencode.state, "revoked");
  assert.equal((await value("remote_read", { path: "item.txt" })).text, "ok");
  assert.deepEqual(await tools(client), ["remote_info", "remote_list", "remote_read"]);
  await client.close();
  const next = await connect({ ...profile, opencode: { ...opencode, sessionID } });
  assert.deepEqual(await next.value("opencode_open"), first);
  await next.client.close();
  const different = await connect({ ...profile, opencode: { ...opencode, mode: "build", sessionID } });
  assert.equal((await different.call("opencode_open")).isError, true);
});

const mxcTest = { skip: !process.env.TR_CODEX || !process.env.TR_OPENCODE, timeout: 75000 };
const mxc = { type: "mxc", codex: process.env.TR_CODEX };
test("host control rules reject duplicate or missing bindings", async t => {
  const { config } = await fixture(t);
  const control = { action: "click", role: "button", id: "Save", name: "Save" };
  const profile = { access: "agent",
    permissions: { default: "allow", rules: [{ tool: "browser_click", id: "Save", effect: "deny" }] } };
  for (const controls of [undefined, [], [control, control], [{ ...control, role: "textbox" }],
    [control, { ...control, id: "Copy" }]]) {
    await replaceProfile(config, { ...profile, browser: { ...browserSettings, mode: "interact", controls } });
    await assert.rejects(loadProfile(config));
  }
});

test("one reviewer controls MXC prompts, Chrome actions and a shared desktop window", {
  skip: mxcTest.skip || browserTest.skip || windowTest.skip, timeout: 75000,
}, async t => {
  const { workspace, connect, config } = await fixture(t);
  const profile = JSON.parse(await readFile(resolve("mcp.workstation.example.json"), "utf8"));
  profile.files.workspace = workspace;
  Object.assign(profile.opencode, { executable: process.env.TR_OPENCODE, workspace });
  profile.opencode.sandbox.codex = process.env.TR_CODEX;
  profile.browser.executable = process.env.TR_BROWSER;
  profile.browser.startUrl = await site(t, (_, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end('<label>Title<input id="item"></label><label>Other<input></label>' +
      '<button onclick="out.textContent=item.value">Preview</button>' +
      '<button onclick="out.textContent=404">Other</button><h1 id="out">Unchanged</h1>');
  });
  profile.window.executable = windowProfile.executable;
  const demo = await windowFixture(config, profile);
  try {
    const { call, value, client } = await connect(profile, true);
    const { reviewer, until } = await localReviewer(t, config);
    async function reviewed(name, args, allow = true) {
      const result = call(name, args);
      await until(new RegExp(" \\| " + name + " \\| "));
      const code = await until(/allow [a-f0-9]{8}/);
      reviewer.stdin.write((allow ? code : "deny") + "\n");
      return result;
    }
    await value("opencode_open");
    assert.match((await reviewed("opencode_send", { text: "not sent" }, false)).content[0].text, /подтверждения/);
    assert.deepEqual((await value("opencode_status")).messages, []);
    const first = await value("browser_open");
    const wrong = { id: "Title", ref: ref(first.tree, 'textbox "Other"'), text: "bad", revision: first.revision };
    assert.equal((await call("browser_fill", wrong)).isError, true);
    const form = await value("browser_snapshot");
    await value("browser_fill", { id: "Title", ref: ref(form.tree, 'textbox "Title"'), text: "Demo", revision: form.revision });
    const page = await value("browser_snapshot");
    const click = { id: "Preview", ref: ref(page.tree, 'button "Preview"'), revision: page.revision };
    assert.match((await reviewed("browser_click", click, false)).content[0].text, /подтверждения/);
    assert.ok(!(await reviewed("browser_click", click)).isError);
    assert.match((await value("browser_snapshot")).tree, /heading "Demo"/);
    assert.match((await call("browser_screenshot")).content[0].text, /запрещено/);
    const snapshot = () => value("window_snapshot");
    await value("window_fill", { id: "Item", revision: (await snapshot()).revision, text: "Reviewed" });
    const ready = await waitForField(snapshot, "Item", "Reviewed");
    const save = { id: "Save", revision: ready.revision };
    assert.ok(!(await reviewed("window_invoke", save)).isError);
    const saved = await waitForField(snapshot, "Result", "Saved Reviewed");
    const pending = call("window_invoke", { id: "Save", revision: saved.revision });
    await until(/allow [a-f0-9]{8}/);
    await replaceProfile(config, { ...profile, permissions: { default: "deny" } });
    assert.match((await pending).content[0].text, /отозван/);
    assert.equal((await value("remote_info")).sandbox.state, "revoked");
    assert.deepEqual(await tools(client), ["remote_info"]);
    assert.equal(await demo.hostClosed, 0);
    reviewer.stdin.end();
  } finally {
    await demo.close();
  }
});

test("MXC plan pins its session outside the project and resumes only in the same mode", mxcTest, async t => {
  const { workspace, connect } = await fixture(t);
  const opencode = { workspace, executable: process.env.TR_OPENCODE, mode: "plan", sandbox: { ...mxc, persist: true } };
  const profile = { access: "agent", opencode };
  const first = await connect(profile);
  assert.ok(!(await tools(first.client)).includes("remote_find"));
  assert.ok(!(await tools(first.client)).includes("opencode_send"));
  const { sessionID } = await first.value("opencode_open");
  assert.match(sessionID, /^ses_/);
  assert.equal((await first.value("opencode_status")).agent, "plan");
  assert.equal((await first.value("remote_info")).sandbox.state, "running");
  await first.client.close();
  const second = await connect({ ...profile, opencode: { ...opencode, sessionID } });
  assert.deepEqual(await second.value("opencode_open"), { sessionID });
  await second.client.close();
  const other = await connect({ ...profile, opencode: { ...opencode, mode: "build", sessionID } });
  assert.equal((await other.call("opencode_open")).isError, true);
});

for (const mode of ["plan", "build"]) {
  test("MXC filesystem rights for " + mode + " exclude neighbouring folders and protected metadata", mxcTest, async t => {
    const { workspace, home, config } = await fixture(t);
    const state = join(home, "temporary");
    await mkdir(state);
    await mkdir(join(workspace, ".git"));
    const { cwd, env, args } = await workerOptions(state, {
      harness: { root: workspace }, profilePath: config, opencode: { mode, sandbox: mxc },
    });
    const probe = `
      const fs = require("node:fs");
      for (const file of process.argv.slice(1)) {
        try { fs.writeFileSync(file, "fixture"); console.log("ok"); }
        catch (e) { console.log(e.code); }
      }`;
    const output = execFileSync(process.env.TR_CODEX, [...args, process.execPath, "-e", probe,
      join(workspace, "target.txt"), join(workspace, ".git", "demo"), join(home, "outside.txt")],
      { env, cwd, encoding: "utf8", windowsHide: true, timeout: 20000, stdio: ["ignore", "pipe", "pipe"] });
    assert.deepEqual(output.trim().split(/\s+/).map(s => s.replace(/^(EACCES|EPERM)$/, "blocked")),
      [mode === "build" ? "ok" : "blocked", "blocked", "blocked"]);
  });
}

test("harness runs a native OpenCode build turn with a loopback model fixture", harnessTest,
  t => modelTurn(t, "build"));
for (const mode of ["plan", "build"]) {
  test("MXC runs a native OpenCode " + mode + " turn with a loopback model fixture", mxcTest,
    t => modelTurn(t, mode, { ...mxc, network: "loopback" }));
}

async function modelTurn(t, mode, sandbox) {
  const { workspace, connect, config } = await fixture(t);
  execFileSync("git", ["init", "-q"], { cwd: workspace, windowsHide: true });
  let requests = 0;
  const pending = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  let exposed;
  const base = await site(t, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    if (input.model !== "demo" || req.url !== "/v1/chat/completions") return res.writeHead(400).end();
    exposed ??= input.tools.map(tool => tool.function.name);
    if (requests === (mode === "plan" ? 1 : 2)) {
      res.once("close", disconnected.resolve);
      pending.resolve();
      return;
    }
    const first = ++requests === 1 && mode === "build";
    const delta = first ? { tool_calls: [{ index: 0, id: "call_fixture", type: "function",
      function: { name: "write", arguments: JSON.stringify({ path: "result.txt", content: "local-only" }) } }] }
      : { content: "loopback-complete" };
    const chunk = (delta, finish_reason) => "data: " + JSON.stringify({
      id: "chatcmpl-demo", object: "chat.completion.chunk", created: 1, model: "demo",
      choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n";
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(chunk({ role: "assistant", ...delta }, null) +
      chunk({}, first ? "tool_calls" : "stop") + "data: [DONE]\n\n");
  });
  await writeFile(join(workspace, "opencode.json"), JSON.stringify({
    $schema: "https://opencode.ai/v2/config.json", model: "fixture/demo",
    providers: { fixture: { package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: base + "/v1", apiKey: "local-test" }, models: { demo: {} } } },
  }));
  const files = { workspace, mode: "read" };
  const { value } = await connect({ access: "agent", files,
    opencode: { executable: process.env.TR_OPENCODE, workspace, mode, sandbox } });
  const { sessionID } = await value("opencode_open");
  if (sandbox) assert.deepEqual((await value("remote_info")).sandbox, {
    scope: "opencode", type: "mxc", state: "running", projectWrite: mode === "build",
    network: "loopback", persist: false,
  });
  const sent = await value("opencode_send", { text: mode === "build" ? "Create a test fixture." : "Plan a test." });
  assert.equal(sent.sessionID, sessionID);
  assert.equal(sent.queued, true);
  let status;
  for (let i = 0; i < 80; i++) {
    status = await value("opencode_status");
    if (status.outcome || status.pendingPermissions) break;
    await delay(150);
  }
  assert.equal(status.outcome, "succeeded", JSON.stringify(status));
  assert.equal(status.phase, "idle");
  assert.equal(requests, mode === "build" ? 2 : 1);
  assert.ok(!exposed.includes("shell") && !exposed.includes("subagent"));
  assert.equal(exposed.includes("write"), mode === "build");
  assert.ok(status.messages.some(m => m.type === "assistant" && m.text === "loopback-complete"));
  if (mode === "build") {
    assert.equal((await readFile(join(workspace, "result.txt"), "utf8")).trim(), "local-only");
    assert.equal((await value("remote_read", { path: "result.txt" })).text.trim(), "local-only");
  }
  assert.equal((await value("opencode_changes")).files, mode === "build" ? 1 : 0);
  await value("opencode_send", { text: "Wait for revocation." });
  await pending.promise;
  assert.equal((await value("opencode_status")).phase, "busy");
  await replaceProfile(config, { access: "agent", files });
  // No MCP call prompts this check. The background policy refresh must stop the active provider request.
  await Promise.race([disconnected.promise, once(AbortSignal.timeout(6000), "abort").then(() => {
    throw new Error("OpenCode was still connected after revocation");
  })]);
  assert.equal((await value("remote_info")).capabilities.opencode.state, "revoked");
  if (mode === "build") assert.equal((await value("remote_read", { path: "result.txt" })).text.trim(), "local-only");
}

test("agent profile rejects empty grants, unknown keys and mixed permission scopes", async (t) => {
  const { config, home, workspace } = await fixture(t);
  for (const extra of [
    {}, { workspace }, { files: {} }, { files: { workspace: home } },
    { files: { workspace, mode: "write" } }, { files: { workspace, opencode: process.execPath } },
    { browser: { ...browserSettings, access: "delegate" } }, { window: { ...agentWindow(), mode: "view" } },
    { browser: browserSettings, delegate: { workspace } }, { files: { workspace }, window: {} },
  ]) {
    await replaceProfile(config, { access: "agent", ...extra });
    await assert.rejects(loadProfile(config));
  }
});

test("agent advertises only granted tools and no host paths when there is no shared window", async (t) => {
  const { workspace, connect } = await fixture(t);
  const { client, call, value } = await connect({
    access: "agent", files: { workspace }, browser: browserSettings, window: agentWindow(),
  });
  const info = await value("remote_info");
  assert.deepEqual(info.capabilities, {
    files: { mode: "list", state: "active" },
    browser: { mode: "view", state: "active" },
    window: { mode: "interact", state: "unavailable" },
  });
  assert.equal(info.opencode, null);
  assert.deepEqual(await tools(client), [
    "browser_close", "browser_open", "browser_screenshot", "browser_scroll", "browser_snapshot",
    "remote_info", "remote_list",
  ]);
  assert.equal((await call("remote_read", { path: "demo.txt" })).isError, true);
  assert.equal((await call("window_snapshot")).isError, true);
  assert.equal((await call("opencode_open")).isError, true);
});

test("agent only loses grants on live edits and never gains access without reconnect", async (t) => {
  const { config, workspace, connect } = await fixture(t);
  await writeFile(join(workspace, "demo.txt"), "Hello");
  const original = { access: "agent", files: { workspace, mode: "read" }, browser: browserSettings };
  const { client, call, value } = await connect(original);
  assert.equal((await value("remote_read", { path: "demo.txt" })).text, "Hello");
  await replaceProfile(config, { ...original, files: { workspace } });
  assert.equal((await call("remote_read", { path: "demo.txt" })).isError, true);
  const { capabilities } = await value("remote_info");
  assert.equal(capabilities.files.state, "revoked");
  assert.equal(capabilities.browser.state, "active");
  assert.ok(!(await tools(client)).includes("remote_list"));
  await replaceProfile(config, original);
  assert.equal((await call("remote_read", { path: "demo.txt" })).isError, true);
  const upgraded = { ...original, browser: { ...browserSettings, mode: "interact" } };
  await replaceProfile(config, upgraded);
  assert.equal((await value("remote_info")).capabilities.browser.state, "revoked");
  assert.deepEqual(await tools(client), ["remote_info"]);
  const fresh = await connect(upgraded, true);
  assert.ok((await tools(fresh.client)).includes("browser_click"));
  assert.equal((await fresh.value("remote_read", { path: "demo.txt" })).text, "Hello");
});

test("agent revokes grants when policy is corrupted or removed", async (t) => {
  const { config, workspace, connect } = await fixture(t);
  for (const invalidate of [() => writeFile(config, "{"), () => rm(config)]) {
    const { client, value } = await connect({ access: "agent", files: { workspace }, browser: browserSettings });
    await invalidate();
    const { capabilities } = await value("remote_info");
    assert.equal(capabilities.files.state, "revoked");
    assert.equal(capabilities.browser.state, "revoked");
    assert.deepEqual(await tools(client), ["remote_info"]);
    await client.close();
  }
});

test("agent closes a revoked browser while file access survives", browserTest, async (t) => {
  const { config, workspace, connect } = await fixture(t);
  const startUrl = await site(t, (_, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<h1>Agent demo</h1>");
  });
  const profile = { access: "agent", files: { workspace }, browser: { startUrl, executable: process.env.TR_BROWSER } };
  const { client, call, value } = await connect(profile);
  assert.match((await value("browser_open")).tree, /Agent demo/);
  await replaceProfile(config, { access: "agent", files: { workspace } });
  assert.equal((await call("browser_snapshot")).isError, true);
  assert.deepEqual((await value("remote_list")).entries, []);
  assert.deepEqual(await tools(client), ["remote_info", "remote_list"]);
});

test("agent cancels a pending browser response on revocation without another tool call", browserTest, async (t) => {
  const { config, workspace, connect } = await fixture(t);
  const page = Promise.withResolvers();
  const startUrl = await site(t, (_, res) => page.resolve(res));
  const profile = { access: "agent", files: { workspace }, browser: { startUrl, executable: process.env.TR_BROWSER } };
  const { call, value, client } = await connect(profile);
  const pending = call("browser_open");
  const response = await Promise.race([
    page.promise,
    pending.then(() => { throw new Error("Page did not start loading"); }),
  ]);
  try {
    await replaceProfile(config, { access: "agent", files: profile.files });
    const result = await Promise.race([
      pending,
      delay(6000, null, { ref: false }).then(() => { throw new Error("Browser was not cancelled"); }),
    ]);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /отозван/);
    assert.deepEqual(await tools(client), ["remote_info", "remote_list"]);
    assert.deepEqual((await value("remote_list")).entries, []);
  } finally {
    response.end("discarded");
  }
});

test("agent keeps the window grant through unrelated edits, then detects a new window policy", windowTest, async (t) => {
  const { config, workspace, connect } = await fixture(t);
  const profile = { access: "agent", files: { workspace }, window: agentWindow() };
  const demo = await windowFixture(config, profile);
  try {
    const { client, call, value } = await connect(profile, true);
    assert.equal((await value("window_snapshot")).controls[0].text, "Sample");
    const updated = { ...profile, files: { workspace, mode: "read" } };
    await replaceProfile(config, updated);
    assert.equal((await value("remote_info")).capabilities.files.state, "revoked");
    assert.equal((await value("window_snapshot")).controls[0].text, "Sample");
    updated.window = { ...profile.window, mode: "view", controls: [{ id: "Result" }] };
    await replaceProfile(config, updated);
    assert.equal((await call("window_snapshot")).isError, true);
    assert.deepEqual(await tools(client), ["remote_info"]);
    assert.equal(await demo.hostClosed, 0);
  } finally {
    await demo.close();
  }
});
