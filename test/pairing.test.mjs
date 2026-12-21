import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { invitation, PairSession, parseInvitation } from "../src/pairing.mjs";
import { createSignalServer } from "../src/signal-server.mjs";
import { createPairKey, readPairKey } from "../src/rtc-signal.mjs";
import { grant } from "../src/signal-protocol.mjs";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";

test("invitations use fresh keys, expire and reject malformed routes", () => {
  const local = "192.168.10.1:8888";
  const first = invitation(local);
  assert.equal(parseInvitation(first).lan, local);
  assert.notDeepEqual(parseInvitation(first).key, parseInvitation(invitation(local)).key);
  for (const data of ["", first + "|extra", first.replace("TR1", "TR3"),
    invitation(local, "", Date.now() - 3000), invitation(local, "", Date.now() + 600000),
    invitation(local, "invalid"), invitation("8.8.8.8:443"), invitation("http://server.test"),
    invitation("https://x:y@server.test"), invitation("https://server.test/path")]) {
    assert.throws(() => parseInvitation(data));
  }
});

test("the host rejects a channel after the invitation deadline even before its timer runs", t => {
  const states = [];
  const pair = new PairSession(message => states.push(message.state));
  const expiry = Date.now() + 1000;
  pair.setInvitationExpiry(expiry);
  t.mock.method(Date, "now", () => expiry);
  let killed = false;
  pair.attach({ kill() { killed = true; } }, "{}", "{}");
  assert.equal(killed, true);
  assert.equal(pair.closed, true);
  assert.deepEqual(states, ["expired"]);
});

for (const full of [false, true]) test("workspace pairing exposes the private chat API without the paired MCP adapter " + (full ? "(full)" : "(read only)"), {
  skip: process.env.TR_RTC_TEST !== "1", timeout: process.env.TR_WORKSPACE_CATALOG_TEST === "1" ? 180000 : 60000,
}, async t => {
  const home = await mkdtemp(join(tmpdir(), "tr-workspace-pair-"));
  const folder = join(home, "project"); await mkdir(folder);
  const children = [];
  let socket;
  t.after(async () => {
    socket?.terminate();
    for (const child of children) child.stdin.end();
    await Promise.all(children.map(child => child.exitCode === null && !child.signalCode
      ? once(child, "close", { signal: AbortSignal.timeout(6000) }).catch(() => child.kill()) : null));
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  function panel(name) {
    const executable = process.env.TR_EXE || process.execPath;
    const args = process.env.TR_EXE ? [] : [resolve("src/cli.mjs")];
    const currentAuth = name === "agent" && process.env.TR_WORKSPACE_CATALOG_TEST === "1";
    const child = spawn(executable, [...args, "panel-engine"], {
      env: { ...process.env, TR_RTC_LOOPBACK_ONLY: "1", TUNNEL_REMOTE_DATA_DIR: join(home, name), ...(currentAuth ? {} : { HOME: home, USERPROFILE: home }) },
      stdio: ["pipe", "pipe", "inherit"], windowsHide: true,
    });
    children.push(child); child.stdin.on("error", () => {});
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    return {
      send: (action, fields = {}) => child.stdin.write(JSON.stringify({ action, ...fields }) + "\n"),
      next: async state => {
        const line = await lines.next(); assert.ok(!line.done);
        const message = JSON.parse(line.value); assert.equal(message.state, state); return message;
      },
    };
  }
  const client = panel("client"), agent = panel("agent");
  await Promise.all([client.next("ready"), agent.next("ready")]);
  client.send("host", { ...(full ? { full } : { folder }), bind: "127.0.0.1", workspace: true });
  await client.next("starting"); const { invite } = await client.next("inviting");
  agent.send("client", { invite, workspace: true }); await agent.next("starting");
  const [a, b] = await Promise.all([client.next("verify"), agent.next("verify")]);
  assert.equal(a.code, b.code); assert.equal(a.canGrantNotebook, false);
  agent.send("confirm"); await agent.next("waiting"); client.send("confirm"); await client.next("waiting");
  const [connected, provider] = await Promise.all([client.next("connected"), agent.next("connected")]);
  assert.equal(provider.workspace, true); assert.equal(connected.workspace, true);
  const url = new URL(connected.workspaceUrl);
  for (const asset of ["/workspace.js", "/workspace-shell.js", "/workspace-git.js", "/workspace-browser.js", "/workspace.css", "/fonts/TunnelSans-Regular.ttf", "/fonts/TunnelSans-SemiBold.ttf"]) {
    const response = await fetch(new URL(asset, url));
    assert.equal(response.status, 200);
    assert.ok((await response.arrayBuffer()).byteLength > 0);
  }
  socket = new WebSocket(`ws://${url.host}/ws/${url.hash.slice(1)}`, { origin: url.origin });
  const online = Promise.withResolvers(); const responses = new Map();
  let display;
  socket.on("message", bytes => {
    const message = JSON.parse(bytes.toString());
    if (message.type === "status" && message.display) display = message.display;
    if (message.type === "status" && message.online) online.resolve();
    if (message.type === "response") { responses.get(message.id)?.(message); responses.delete(message.id); }
  });
  await once(socket, "open"); await online.promise;
  assert.deepEqual(display, full ? { access: "Полный доступ", project: "Этот компьютер" } : { access: "Только чтение", project: "project" });
  const request = command => new Promise(resolve => {
    const id = randomUUID(); responses.set(id, resolve); socket.send(JSON.stringify({ type: "request", id, command }));
  });
  const providers = (await request({ action: "providers" })).result;
  const watch = { action: "browser", op: "watch", token: randomUUID(), width: 800, height: 600 };
  assert.ok((await request({ ...watch, chat: randomUUID() })).error);
  if (full) assert.equal((await request(watch)).result, true);
  else assert.ok((await request(watch)).error);
  const agy = process.platform === "win32" && !!process.env.LOCALAPPDATA &&
    existsSync(join(process.env.LOCALAPPDATA, "agy/bin/agy.exe"));
  assert.equal(providers.find(item => item.id === "agy").available, agy);
  if (!full && process.env.TR_WORKSPACE_CATALOG_TEST === "1") {
    for (const provider of ["codex", "opencode"]) {
      assert.equal(providers.find(item => item.id === provider).available, true);
      const { result, error } = await request({ action: "models", provider });
      assert.equal(error, undefined); assert.ok(result.length > 0);
      assert.ok(result.some(model => model.efforts?.length > 0));
      t.diagnostic(`${provider} catalogue: ${result.length} models`);
    }
  }
  assert.deepEqual((await request({ action: "accessDefault" })).result, { mode: "ask", available: full });
  const open = { action: "git", op: "open", path: folder };
  if (full) {
    execFileSync("git", ["init", "-q", "-b", "main", folder], { windowsHide: true });
    await writeFile(join(folder, "check.txt"), "paired workspace\n");
    const { result, error } = await request(open);
    assert.equal(error, undefined);
    assert.equal(result.files[0].path, "check.txt");
    const { repo, version } = result;
    const diff = await request({ action: "git", op: "diff", repo, version, item: 0, group: "worktree" });
    assert.match(diff.result.patch, /\+paired workspace/);
  } else assert.match((await request(open)).error, /полном доступе/);
  if (full) {
    for (const mode of ["full", "auto", "ask"]) {
      assert.deepEqual((await request({ action: "accessDefault", mode })).result, { mode, available: true });
    }
  } else assert.equal((await request({ action: "accessDefault", mode: "full" })).error, "TOOL_DENIED");
  assert.deepEqual((await request({ action: "list" })).result, []);
  assert.equal((await request({ action: "history", chat: randomUUID() })).error, "CHAT_UNAVAILABLE");
  await assert.rejects(readFile(join(home, "agent", "active.pair-session")), { code: "ENOENT" });
  const closed = once(socket, "close"); client.send("stop");
  await client.next("closed"); await agent.next("closed"); await closed;
});

for (const mode of ["lan", "notebook", "server", "reject", "changed", "internet"]) {
  const internet = mode === "internet";
  test("attended pairing over " + mode + " connects only the confirmed MCP session", {
    skip: internet ? !process.env.TR_INTERNET_TEST_DIR :
      process.env.TR_RTC_TEST !== "1" || (mode === "server" && !process.env.TR_SSH_TEST),
    timeout: internet ? 360000 : 35000,
  }, async t => {
    const home = await mkdtemp(join(tmpdir(), "tr-app-"));
    const folder = join(home, "demo");
    await mkdir(folder);
    await writeFile(join(folder, "hello.txt"), "paired demo");
    const directory = internet ? resolve(process.env.TR_INTERNET_TEST_DIR) : join(home, "session");
    const marker = join(directory, "active.pair-session");
    const env = { ...process.env, TR_RTC_LOOPBACK_ONLY: "1", TUNNEL_REMOTE_DATA_DIR: directory,
      HOME: home, USERPROFILE: home };
    if (internet) delete env.TR_RTC_LOOPBACK_ONLY;
    const exe = process.env.TR_EXE || process.execPath;
    const args = process.env.TR_EXE ? [] : [resolve("src/cli.mjs")];
    const children = [];
    const client = new Client({ name: "test", version: "1" });
    let server;
    t.after(async () => {
      for (const child of children) child.stdin.end();
      await client.close();
      server?.close();
      await Promise.all(children.map(child => child.exitCode === null && !child.signalCode ?
        once(child, "close", { signal: AbortSignal.timeout(3500) }).catch(() => child.kill()) : null));
      await rm(home, { recursive: true, force: true, maxRetries: 5 });
    });
    let route = internet ? { internet: true } : { bind: "127.0.0.1" };
    if (mode === "server") {
      const cert = join(home, "cert.pem"), key = join(home, "server.pem"), hostKey = join(home, "pair.key");
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=signal.test.invalid",
        "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert, "-days", "1"],
        { stdio: "pipe", windowsHide: true });
      await createPairKey(hostKey);
      server = createSignalServer({ cert: await readFile(cert), key: await readFile(key), grants: grant(await readPairKey(hostKey)) });
      server.server.listen(0, "127.0.0.1");
      await once(server.server, "listening");
      route = { endpoint: "https://127.0.0.1:" + server.server.address().port, hostKey };
      env.NODE_EXTRA_CA_CERTS = cert;
    }
    function panel() {
      const child = spawn(exe, [...args, "panel-engine"], { env, windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
      children.push(child);
      child.stdin.on("error", () => {});
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      return {
        async end() {
          const closed = once(child, "close");
          child.stdin.end();
          await closed;
        },
        send: (action, fields = {}) => child.stdin.write(JSON.stringify({ action, ...fields }) + "\n"),
        next: async state => {
          const line = await lines.next();
          assert.ok(!line.done, "unexpected disconnect waiting for " + state);
          const message = JSON.parse(line.value);
          assert.equal(message.state, state);
          return message;
        },
      };
    }
    const host = panel(), operator = panel();
    await host.next("ready");
    const adapter = (await operator.next("ready")).mcp;
    assert.equal(adapter.args.at(-1), "paired");
    const profile = join(home, "agent.json");
    await writeFile(profile, JSON.stringify({ access: "agent", files: { workspace: folder }, permissions: { default: "deny" } }));
    host.send("host", { ...route, ...(mode === "changed" ? { profile } : { folder }) });
    await host.next("starting");
    const { invite } = await host.next("inviting");
    if (route.hostKey) assert.ok(!invite.includes((await readFile(route.hostKey, "utf8")).trim()));
    if (internet) {
      assert.ok(invite.startsWith("TR2|"));
      // Wrong PSK must neither reach verification nor consume the host's invitation.
      const wrong = invite.slice(0, 4) + (invite[4] === "A" ? "B" : "A") + invite.slice(5);
      operator.send("client", { invite: wrong });
      await operator.next("starting");
      await operator.next("internetError");
    }
    operator.send("client", { invite });
    await operator.next("starting");
    const { code, canGrantNotebook, transport: path } = await host.next("verify");
    assert.equal(canGrantNotebook, true);
    assert.match(code, /^\d{6}$/);
    const verification = await operator.next("verify");
    assert.equal(verification.code, code);
    if (internet) {
      assert.match(path, /^(direct|relay)$/);
      assert.equal(verification.transport, path);
      t.diagnostic("Internet route: " + path);
    }
    operator.send("confirm", { notebookAgent: true }); // client cannot grant itself access
    await operator.next("waiting");
    await assert.rejects(readFile(marker), { code: "ENOENT" });
    if (mode === "reject") {
      host.send("stop");
      await host.next("closed");
      await operator.next("closed");
      await assert.rejects(readFile(marker), { code: "ENOENT" });
      return;
    }
    if (mode === "changed") await writeFile(profile, JSON.stringify({ workspace: folder }));
    const grantBook = mode === "notebook" || internet;
    host.send("confirm", grantBook ? { notebookAgent: true } : {});
    if (mode === "changed") {
      await host.next("failed");
      await operator.next("closed");
      await assert.rejects(readFile(marker), { code: "ENOENT" });
      return;
    }
    await host.next("waiting");
    for (const panel of [host, operator]) {
      const connected = await panel.next("connected");
      assert.equal(connected.notebook, true);
      assert.equal(connected.notebookAgent, grantBook);
    }
    const note = "Проверка связи 📒\nВторая строка";
    operator.send("note", { text: note });
    for (const panel of [host, operator]) {
      assert.deepEqual(await panel.next("note"), { state: "note", author: "client", text: note });
    }
    // A connection without the local proof must not consume the agent slot.
    const { port } = JSON.parse(await readFile(marker, "utf8"));
    const probe = createConnection({ port, host: "127.0.0.1" });
    const disconnected = once(probe, "close");
    await once(probe, "data");
    probe.write(Buffer.alloc(32));
    await disconnected;
    const extra = panel();
    await extra.next("ready");
    extra.send("client", { invite });
    await extra.next("starting");
    await extra.next(internet ? "internetError" : "failed");
    if(mode==="lan" || internet){
      const command=(endpoint,command)=>endpoint.send("file",{command});
      for(const p of [host,operator]){
        command(p,{op:"policy",send:true,receive:true,agentSend:false,agentReceive:false});
        await p.next("filePolicy");
      }
      const payload=Buffer.alloc(131073,207);
      const input=join(home,"received.bin");
      await writeFile(input,payload);
      async function exchange(sender,receiver,path,output){
        command(sender,{op:"send",path});
        const started=(await sender.next("transfer")).transfer;
        const offer=(await receiver.next("transfer")).transfer;
        assert.equal(offer.phase,"offer");
        assert.equal(offer.id,started.id);
        command(receiver,{op:"accept",id:offer.id,path:output});
        for(const p of [sender,receiver]){
          let event;
          do { event=(await p.next("transfer")).transfer; }
          while(["progress","checking"].includes(event.phase));
          assert.equal(event.phase,"complete");
        }
        assert.ok(payload.equals(await readFile(output)));
      }
      await exchange(host,operator,input,join(home,"out.bin"));
      await exchange(operator,host,join(home,"out.bin"),join(home,"back.bin"));
      t.diagnostic("Binary transfer verified in both directions before MCP connection");
      for(const [p,root] of [[host,folder],[operator,home]]){
        p.send("manager",{command:{op:"share",folder:root,peer:["read","write"],agent:["read","write"]}});
        await p.next("managerEvent");
        await p.next("managerEvent");
        assert.ok((await p.next("managerResult")).mcp);
      }
      operator.send("manager",{command:{op:"list",side:"remote"}});
      assert.equal((await operator.next("managerResult")).result.entries[0].name,"hello.txt");
      operator.send("manager",{command:{op:"copy",side:"local",paths:["received.bin","out.bin"]}});
      await operator.next("managerEvent");
      await operator.next("managerEvent");
      assert.equal((await operator.next("managerResult")).result.ids.length,2);
      for(;;){
        const {jobs}=(await operator.next("managerEvent")).result;
        assert.ok(!jobs.some(j=>j.phase==="failed"),JSON.stringify(jobs));
        if(jobs.every(j=>j.phase==="complete"))break;
      }
      assert.ok(payload.equals(await readFile(join(folder,"received.bin"))));
      assert.ok(payload.equals(await readFile(join(folder,"out.bin"))));
      t.diagnostic("Manager directory and batch queue verified");
    }
    const transport = new StdioClientTransport({ ...adapter, env });
    await client.connect(transport, { timeout: 10000 });
    await operator.next("streaming");
    host.send("note", { text: "Вижу" });
    operator.send("note", { text: "Продолжаю" });
    const entries = async panel => [await panel.next("note"), await panel.next("note")];
    const history = await entries(host);
    assert.deepEqual(await entries(operator), history);
    assert.deepEqual(history.map(entry => entry.text).sort(), ["Вижу", "Продолжаю"]);
    const names = async () => (await client.listTools()).tools.map(t => t.name).sort();
    const base = ["remote_info", "remote_list", "remote_read"];
    const call = (name, args = {}) => client.callTool({ name, arguments: args });
    const read = async (name, args) => {
      const result = await call(name, args);
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    if (grantBook) {
      assert.deepEqual(await names(), ["notebook_read", "notebook_wait", "notebook_write", ...base]);
      assert.equal((await read("remote_info")).notebookAgent, true);
      const page = await read("notebook_read", { limit: 1, after: 0 });
      assert.equal(page.entries[0].text, note);
      assert.equal(page.hasMore, true);
      assert.equal((await read("notebook_read", { after: page.nextAfter })).entries.length, 2);
      const question = "Отчёт открылся? 📒";
      const { id } = await read("notebook_write", { text: question });
      assert.equal(id, 4);
      for (const panel of [host, operator]) {
        assert.deepEqual(await panel.next("note"), { state: "note", author: "agent", text: question });
      }
      const wait = read("notebook_wait", { after: id, timeoutMs: 5000 });
      operator.send("note", { text: "Клиент" });
      await host.next("note");
      await operator.next("note");
      assert.equal((await read("notebook_wait", { after: 3, timeoutMs: 120 })).timedOut, true);
      host.send("note", { text: "Да" });
      await host.next("note");
      await operator.next("note");
      const reply = await wait;
      assert.deepEqual(reply.entry, { id: 6, author: "host", text: "Да" });
      assert.deepEqual((await read("notebook_wait")).entry, reply.entry);
      const pending = call("notebook_wait", { after: reply.nextAfter });
      await read("notebook_read");
      host.send("revokeNotebook");
      await host.next("notebookRevoked");
      await operator.next("notebookRevoked");
      assert.equal((await pending).isError, true);
      assert.equal((await read("remote_info")).notebookAgent, false);
      host.send("note", { text: "Личная запись" });
      await host.next("note");
      await operator.next("note");
    }
    assert.deepEqual(await names(), base);
    assert.equal((await call("notebook_read")).isError, true);
    const value = await client.callTool({ name: "remote_read", arguments: { path: "hello.txt" } });
    assert.equal(JSON.parse(value.content[0].text).text, "paired demo");
    const other = new Client({ name: "extra", version: "1" });
    await assert.rejects(other.connect(new StdioClientTransport({ ...adapter, env, stderr: "ignore" })));
    await other.close();
    host.send("stop");
    await host.next("closed");
    await operator.next("closed");
    await operator.end();
    await assert.rejects(readFile(marker), { code: "ENOENT" });
  });
}
