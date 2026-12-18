// Exercise the real packaged workspace MCP and chat broker without a model key
// or a personal browser profile. Only a loopback test site receives form data.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WorkspaceLinkServer, workspaceHello } from "../src/agent-workspace-link.mjs";
import { browserTools } from "../src/agent-workspace-tools.mjs";
import { loadProfile } from "../src/workspace.mjs";

const dir = await mkdtemp(join(tmpdir(), "tr-browser-check-"));
const secret = randomUUID(), cookie = randomUUID();
let visits = 0, logins = 0, scrolls = 0;
const site = createServer(async (req, res) => {
  const loggedIn = req.headers.cookie === "lab=" + cookie;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (req.url === "/scroll") { scrolls++; return res.writeHead(204).end(); }
  if (req.method === "POST" && req.url === "/login") {
    let body = "";
    for await (const chunk of req) body += chunk;
    const params = new URLSearchParams(body);
    if (params.get("name") !== "fixture" || params.get("password") !== secret) return res.writeHead(403).end("Denied");
    logins++;
    return res.writeHead(303, { Location: "/account", "Set-Cookie": "lab=" + cookie + "; HttpOnly; SameSite=Strict; Path=/" }).end();
  }
  if (req.url !== "/favicon.ico") visits++;
  res.end('<!doctype html><title>Tunnel Remote</title><style>body{background:#10141c;color:#eee;font:18px Segoe UI;padding:60px}input,button{padding:10px;margin:12px}</style>' +
    (loggedIn ? '<h1>Вход выполнен</h1><p>Тестовая учётная запись</p><label>Поиск<input onkeydown="if(event.key===\'Enter\')document.title=this.value"></label>' +
      '<div style="height:1800px"></div><script>window.onscroll=()=>fetch("/scroll")</script>'
    : '<h1>Войти</h1><form action="/login" method="post"><label>Логин<input name="name"></label>' +
      '<label>Пароль<input type="password" name="password"></label><button>Продолжить</button></form>'));
});
const controller = new AbortController();
let child, link, turn, ready, failure, approvals = 0, exposed = false;
const ran = new Set();
const runtimes = {
  available: id => id === "codex",
  catalog: async () => [{ id: "fixture" }],
  open: async () => ({
    nativeId: randomUUID(), close: async () => {},
    async prompt(_, invoke) {
      try {
        await turn(async (name, args = {}) => {
          const op = "browser_" + name;
          ran.add(op);
          const reply = await invoke(op, args);
          if (typeof reply !== "string") return reply;
          if (reply.includes(secret) || reply.includes(cookie)) exposed = true;
          return JSON.parse(reply);
        });
      } catch (error) { failure = error; throw error; }
      return "Done";
    },
  }),
};
const target = (snapshot, label) => {
  const ref = snapshot.tree.split("\n").find(line => line.includes(label) && line.includes("ref="))?.match(/ref=((?:f\d+)?e\d+)/)?.[1];
  assert.ok(ref, "Missing control: " + label);
  return { ref, revision: snapshot.revision };
};
const waitFor = async (probe, label) => {
  for (let i = 0; i < 50; i++) {
    if (await probe()) return;
    await delay(100);
  }
  throw Error("Timed out: " + label);
};
try {
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const url = "http://127.0.0.1:" + site.address().port;
  const file = join(dir, "full.json");
  await writeFile(file, JSON.stringify({ access: "full" }));
  const hash = createHash("sha256").update(JSON.stringify(await loadProfile(file))).digest("hex");
  process.env.TUNNEL_REMOTE_DATA_DIR = dir;
  child = spawn(process.env.TR_EXE || process.execPath, [
    ...(process.env.TR_EXE ? [] : [resolve("src/cli.mjs")]), "mcp", "--config", file, "--pair-hash", hash,
  ], { env: { ...process.env, TR_WORKSPACE_CLIENT: "1" }, windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  child.stdin.on("error", () => {});
  const channel = {
    stdin: child.stdin, stdout: child.stdout,
    sendWorkspace(message) {
      if (message.type === "ready") ready = message.tools;
      if (message.event?.type === "approval") {
        approvals++;
        const allow = message.event.tool === "browser_fill";
        assert.equal(message.event.tool, allow ? "browser_fill" : "browser_open");
        if (allow) assert.equal(message.event.arguments.text, "••••••");
        void link.broker.request({ action: "approval", approval: message.event.approval, allow });
      }
      if (JSON.stringify(message).includes(secret)) exposed = true;
    },
  };
  const binding = randomUUID();
  link = new WorkspaceLinkServer({ channel, binding, signal: controller.signal, runtimes,
    fail() { throw Error("MCP workspace connection failed"); } });
  await link.receive(await workspaceHello(binding, "a".repeat(64)));
  for (const name of Object.keys(browserTools)) assert.ok(ready.includes(name), name + " unavailable");
  const request = command => link.broker.request(command, randomUUID());
  const chat = mode => request({ action: "new", provider: "codex", model: "fixture", mode });
  const a = await chat("ask"), b = await chat("full");
  async function run(chat, task) {
    failure = null;
    turn = task;
    try { await request({ action: "prompt", chat: chat.id, text: "Browser test" }); }
    catch (error) { throw failure ?? error; }
  }
  await run(a, async call => {
    await assert.rejects(call("open", { url }), /TOOL_DENIED/);
    assert.equal(approvals, 1);
    assert.equal(visits, 0);
  });
  await request({ action: "access", chat: a.id, mode: "full" });
  console.log("Browser tools registered. Refused navigation did not reach site.");
  let tab;
  await run(a, async call => {
    await assert.rejects(call("open", { url: "file:///test" }));
    const first = await call("open", { url });
    const name = target(first, "Логин");
    await call("fill", { ...name, text: "fixture" });
    await assert.rejects(call("fill", { ...name, text: "stale" }), /TOOL_DENIED/);
    const form = await call("snapshot");
    assert.match(form.tree, /\[protected\]/);
    const password = target(form, "Пароль");
    await request({ action: "access", chat: a.id, mode: "auto" });
    await call("fill", { ...password, text: secret });
    assert.equal(approvals, 2);
    await request({ action: "access", chat: a.id, mode: "full" });
    const submit = target(await call("snapshot"), "Продолжить");
    await call("click", submit);
    await waitFor(async () => (await call("snapshot")).tree.includes("Вход выполнен"), "login");
    assert.equal(logins, 1);
    console.log("Form, stale reference rejection and login passed. Sensitive value in response:", exposed);
    const account = await call("snapshot");
    const search = target(account, "Поиск");
    await call("fill", { ...search, text: "Тест поиска" });
    await call("press", { key: "Enter" });
    const tabs = await call("tabs");
    assert.equal(tabs[0].title, "Тест поиска");
    tab = tabs[0].tab;
    const { imageUrl } = await call("screenshot");
    const png = Buffer.from(imageUrl.split(",")[1], "base64");
    assert.equal(png.subarray(1, 4).toString(), "PNG");
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1280, 800]);
    if (process.env.TR_BROWSER_SHOT) await writeFile(process.env.TR_BROWSER_SHOT, png);
    await call("scroll", { pixels: 690 });
    await waitFor(() => scrolls > 0, "scroll");
    assert.match((await call("open", { url: url + "/second" })).tree, /Вход выполнен/);
    assert.equal((await call("tabs")).length, 2);
    assert.equal((await call("select", { tab })).url, url + "/account");
    await call("close");
    assert.equal((await call("tabs")).length, 1);
    tab = (await call("tabs"))[0].tab;
  });
  console.log("Keyboard, PNG, scroll, tabs and same-chat cookies passed.");
  await run(b, async call => {
    assert.deepEqual(await call("tabs"), []);
    assert.match((await call("open", { url: url + "/account" })).tree, /Войти/);
    await assert.rejects(call("select", { tab }), /TOOL_DENIED/);
    await call("close");
  });
  await run(a, async call => {
    assert.match((await call("navigate", { url: url + "/account" })).tree, /Вход выполнен/);
    await call("close");
    assert.deepEqual(await call("tabs"), []);
    assert.match((await call("open", { url })).tree, /Войти/);
    await call("close");
  });
  assert.equal(logins, 1);
  assert.deepEqual([...ran].sort(), Object.keys(browserTools).sort());
  assert.equal(exposed, false, "Browser result contained a password or session cookie");
  console.log("All " + ran.size + " browser tools passed. Separate chats and fresh session after last tab close verified.");
} finally {
  await link?.close();
  child?.stdin.end();
  if (child && child.exitCode === null && !child.signalCode) {
    await once(child, "exit", { signal: AbortSignal.timeout(12000) }).catch(() => child.kill());
  }
  child?.stdout.destroy();
  child?.stdin.destroy();
  await new Promise(done => {
    site.close(done);
    site.closeAllConnections();
  });
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
// Finish the standalone Windows SSH check only after cleanup and output flush.
await new Promise(done => process.stdout.write("Browser fixture closed\n", done));
if (process.platform === "win32" && process.env.SSH_CONNECTION) process.exit(0);
