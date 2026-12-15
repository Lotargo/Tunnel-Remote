import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, writeFile, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer, getCACertificates, setDefaultCACertificates } from "node:tls";
import { createServer as createTcpServer } from "node:net";
import { createSignalServer } from "../src/signal-server.mjs";
import { grant } from "../src/signal-protocol.mjs";
import { listenRtc } from "../src/rtc.mjs";
import { createPairKey, readPairKey } from "../src/rtc-signal.mjs";
import { createServer as createHttpServer } from "node:http";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import ssh2 from "ssh2";
import { agentWindow, waitForField, windowFixture, windowLab } from "../scripts/window-fixture.mjs";

const sshTest = process.env.TR_SSH_TEST === "1";
const rtcTest = sshTest && process.env.TR_RTC_TEST === "1";
for (const mode of ["direct", "lan", "fallback", "timeout", "forced", "mismatch", "strict", "wrong-host"]) {
  test("WebRTC SSH via loopback: " + mode, { skip: !rtcTest, timeout: 30000 },
    t => verifyTunnel(t, "read", mode));
}
test("agent with minimal MCP environment runs the fixed SSH command over loopback TLS",
  { skip: !sshTest, timeout: 30000 }, t => verifyTunnel(t, "read"));
test("MCP over Windows SSH returns a snapshot from the host browser",
  { skip: !sshTest || !process.env.TR_BROWSER, timeout: 45000 }, t => verifyTunnel(t, "browser"));
test("MCP over Windows SSH operates an explicitly shared WPF form",
  { skip: !sshTest || !windowLab, timeout: 45000 }, t => verifyTunnel(t, "window"));
test("agent uses files, browser and a WPF window over one SSH connection with independent revocation",
  { skip: !sshTest || !process.env.TR_BROWSER || !windowLab, timeout: 60000 },
  t => verifyTunnel(t, "agent"));
test("unified harness uses OpenCode, files, browser and WPF over WebRTC and SSH",
  { skip: !rtcTest || !process.env.TR_OPENCODE || !process.env.TR_BROWSER || !windowLab,
    timeout: 60000 }, t => verifyTunnel(t, "agent", "direct"));

test("MXC and tool permissions survive WebRTC and SSH with browser and WPF outside MXC",
  { skip: !rtcTest || !process.env.TR_CODEX || !process.env.TR_OPENCODE || !process.env.TR_BROWSER ||
      !windowLab, timeout: 75000 }, t => verifyTunnel(t, "agent", "direct", true));

async function verifyTunnel(t, profile, mode, mxc = false) {
  const dir = await mkdtemp(join(tmpdir(), "tr-ssh-"));
  const file = (name) => join(dir, name);
  const name = "ssh.test.invalid";
  const client = new Client({ name: "local-test", version: "1" });
  const harness = profile === "agent" && mode === "direct";
  const isolated = {
    OPENCODE_DISABLE_AUTOUPDATE: "true", OPENCODE_DISABLE_MODELS_FETCH: "true",
    HOME: dir, USERPROFILE: dir, APPDATA: file("AppData/Roaming"), LOCALAPPDATA: file("AppData/Local"),
    XDG_DATA_HOME: dir, XDG_STATE_HOME: dir, XDG_CACHE_HOME: dir, XDG_CONFIG_HOME: dir,
  };
  if (harness) {
    await mkdir(isolated.APPDATA, { recursive: true });
    await mkdir(isolated.LOCALAPPDATA, { recursive: true });
  }
  let tls, host, peer, demo, rtc, direct, broker, endpoint;
  let signals = 0, relays = 0, directs = 0;
  let executions = 0;
  t.after(async () => {
    await client.close();
    await demo?.close();
    host?.kill();
    peer?.destroy();
    rtc?.close();
    broker?.close();
    direct?.close();
    tls?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=" + name,
    "-addext", "subjectAltName=DNS:" + name + ",DNS:slow.test.invalid,IP:127.0.0.1", "-keyout", file("key"), "-out", file("cert"), "-days", "1",
  ], { stdio: "pipe", windowsHide: true });
  for (const key of ["host", "user"]) {
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file(key)], { windowsHide: true });
  }
  const pub = ssh2.utils.parseKey(await readFile(file("user.pub")));
  const ssh = new ssh2.Server({ hostKeys: [await readFile(file("host"))] }, (connection) => {
    connection.on("authentication", (ctx) => {
      if (ctx.method === "publickey" && ctx.username === "demo" && ctx.key.data.equals(pub.getPublicSSH()) &&
          (!ctx.signature || pub.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true)) {
        ctx.accept();
      } else {
        ctx.reject();
      }
    });
    connection.on("ready", () => connection.on("session", (accept) => {
      accept().on("exec", (ok, reject, info) => {
        executions++;
        if (info.command !== "tunnel-remote mcp" || host) return reject();
        const channel = ok();
        const args = process.env.TR_EXE ? [] : [resolve("src/cli.mjs")];
        host = spawn(process.env.TR_EXE || process.execPath, [...args, "mcp", "--config", file("config.json")], {
          env: harness ? { ...process.env, ...isolated } : process.env,
          windowsHide: true, stdio: ["pipe", "pipe", "inherit"],
        });
        channel.pipe(host.stdin);
        host.stdout.pipe(channel, { end: false });
        host.on("exit", (code) => {
          channel.exit(code ?? 1);
          channel.end();
        });
        channel.on("close", () => host.stdin.end());
      });
    }));
    connection.on("error", (error) => {
      if (error.code !== "ECONNRESET") throw error;
    });
  });
  const credentials = { key: await readFile(file("key")), cert: await readFile(file("cert")) };
  if (mode) {
    process.env.TR_RTC_LOOPBACK_ONLY = "1";
    await createPairKey(file("pair key"));
    direct = createTcpServer(socket => {
      directs++;
      ssh.injectSocket(socket);
    });
    direct.listen(0, "127.0.0.1");
    await once(direct, "listening");
    const key = await readPairKey(file("pair key"));
    if (mode === "lan") {
      rtc = await listenRtc(direct.address().port, key);
    } else {
      broker = createSignalServer({ ...credentials, grants: grant(key) });
      broker.server.on("request", () => signals++);
      broker.server.listen(0, "127.0.0.1");
      await once(broker.server, "listening");
      endpoint = "https://127.0.0.1:" + broker.server.address().port;
      if (["direct", "wrong-host", "mismatch"].includes(mode)) {
        const defaults = getCACertificates();
        setDefaultCACertificates([credentials.cert.toString()]);
        t.after(() => setDefaultCACertificates(defaults));
        const { promise, resolve: report } = Promise.withResolvers();
        rtc = await listenRtc(direct.address().port, key, { endpoint, report });
        assert.equal(await promise, "ready");
      }
    }
    if (mode === "mismatch") await createPairKey(file("other"));
  }
  tls = createServer(credentials, (socket) => {
    if (socket.servername === "slow.test.invalid") {
      signals++;
      socket.resume();
      return;
    }
    relays++;
    peer = socket;
    ssh.injectSocket(socket);
  });
  tls.listen(0, "127.0.0.1");
  await once(tls, "listening");
  const dest = name + ":" + tls.address().port;
  if (mode === "timeout") endpoint = "https://slow.test.invalid:" + tls.address().port;
  await writeFile(file("known_hosts"), dest + " " + await readFile(file(mode === "wrong-host" ? "user.pub" : "host.pub")));
  // Resolve only the synthetic hostname in the source CLI and its proxy child.
  // SSH still checks its pinned host key and Node verifies the real TLS certificate.
  await writeFile(file("dns.mjs"), [
    'import dns from "node:dns";',
    'dns.lookup = (name, opts, callback) => {',
    '  if (!["ssh.test.invalid", "slow.test.invalid"].includes(name)) throw Error("Unexpected hostname");',
    '  const entry = { address: "127.0.0.1", family: 4 };',
    '  process.nextTick(callback, null, opts.all ? [entry] : entry.address, 4);',
    '};',
  ].join("\n"));
  const combined = profile === "agent";
  const policy = { access: "agent" };
  if (harness) policy.opencode = { mode: "plan", executable: process.env.TR_OPENCODE, workspace: file("demo") };
  if (mxc) {
    policy.opencode.mode = "plan";
    policy.opencode.sandbox = { type: "mxc", codex: process.env.TR_CODEX };
    policy.permissions = { rules: [
      ...["remote_find", "opencode_open", "opencode_status", "browser_open", "browser_close", "browser_snapshot", "window_snapshot"]
        .map(tool => ({ tool, effect: "allow" })),
      { tool: "remote_read", effect: "allow", path: "item.txt" },
      { tool: "window_invoke", effect: "allow", id: "Save" },
      { tool: "window_fill", effect: "allow", id: "Item" },
    ] };
  }
  if (combined || profile === "read") {
    await mkdir(file("demo"));
    await writeFile(file("demo/item.txt"), "tunnel-ok");
    policy.files = { workspace: file("demo"), mode: "read" };
  }
  if (combined || profile === "browser") {
    const app = createHttpServer((_, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<h1>Browser via SSH</h1>");
    });
    app.listen(0, "127.0.0.1");
    await once(app, "listening");
    t.after(() => app.close());
    policy.browser = {
      executable: process.env.TR_BROWSER,
      startUrl: "http://127.0.0.1:" + app.address().port,
    };
  }
  if (combined || profile === "window") {
    policy.window = agentWindow();
    demo = await windowFixture(file("config.json"), combined ? policy : undefined);
  } else {
    const single = profile === "browser" ? { access: "browser", ...policy.browser } : { workspace: file("demo") };
    await writeFile(file("config.json"), JSON.stringify(single));
  }
  const packaged = mode === "lan" && process.env.TR_EXE;
  const transport = new StdioClientTransport({
    command: packaged || process.execPath,
    args: [...(packaged ? [] : [resolve("src/cli.mjs")]), "agent", "https://" + dest, "--user", "demo",
      "--identity", file("user"), "--known-hosts", file("known_hosts"),
      ...(mode ? ["--rtc-key", file(mode === "mismatch" ? "other" : "pair key")] : []),
      ...(mode === "forced" ? ["--transport", "opentunnel"] : []),
      ...(endpoint ? ["--rtc-server", endpoint] : []),
      ...(mode === "lan" ? ["--transport", "webrtc", "--rtc-lan", rtc.target] : []),
      ...(mode === "strict" ? ["--transport", "webrtc"] : [])],
    env: { ...(packaged ? {} : { NODE_EXTRA_CA_CERTS: file("cert"), NODE_OPTIONS: "--import=" + pathToFileURL(file("dns.mjs")).href }),
      TR_RTC_LOOPBACK_ONLY: "1" },
  });
  if (["mismatch", "strict", "wrong-host"].includes(mode)) {
    await assert.rejects(client.connect(transport));
    assert.equal(signals, 1);
    assert.equal(relays, 0);
    assert.equal(directs, mode === "wrong-host" ? 1 : 0);
    assert.equal(host, undefined);
    return;
  }
  await client.connect(transport);
  if (mode) {
    const usesRtc = mode === "direct" || mode === "lan";
    assert.equal(signals, mode === "forced" || mode === "lan" ? 0 : 1);
    assert.equal(relays, usesRtc ? 0 : 1);
    assert.equal(directs, usesRtc ? 1 : 0);
  }
  if (profile === "window" || combined) {
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    const snapshot = () => call("window_snapshot");
    if (combined) {
      assert.match((await call("browser_open")).tree, /Browser via SSH/);
      assert.equal((await call("remote_read", { path: "item.txt" })).text, "tunnel-ok");
      assert.deepEqual((await call("remote_info")).capabilities, {
        files: { mode: "read", state: "active" },
        browser: { mode: "view", state: "active" },
        window: { mode: "interact", state: "active" },
        ...(harness ? { opencode: { mode: policy.opencode.mode, state: "active" } } : {}),
      });
      if (harness) {
        const session = await call("opencode_open");
        assert.match(session.sessionID, /^ses_/);
        assert.equal((await call("opencode_status")).sessionID, session.sessionID);
        assert.deepEqual((await call("remote_find", { query: "item" })).entries, [{ path: "item.txt", type: "file" }]);
        if (mxc) {
          assert.equal((await call("remote_info")).sandbox.state, "running");
          const denied = await client.callTool({ name: "browser_screenshot", arguments: {} });
          assert.match(denied.content[0].text, /запрещено/);
        }
        await writeFile(file("config.next"), JSON.stringify({ ...policy, opencode: undefined }));
        await rename(file("config.next"), file("config.json"));
        const { capabilities } = await call("remote_info");
        assert.equal(capabilities.opencode.state, "revoked");
        assert.equal(capabilities.window.state, "active");
        assert.ok(!(await client.listTools()).tools.some(tool => tool.name.startsWith("opencode_") || tool.name === "remote_find"));
      }
    }
    const { revision } = await snapshot();
    await call("window_fill", { id: "Item", revision, text: "Демо SSH" });
    const filled = await waitForField(snapshot, "Item", "Демо SSH");
    await call("window_invoke", { id: "Save", revision: filled.revision });
    await waitForField(snapshot, "Result", "Saved Демо SSH");
    if (combined) {
      assert.equal(await demo.revoke(), 0);
      assert.equal((await call("remote_info")).capabilities.window.state, "revoked");
      const names = (await client.listTools()).tools.map(t => t.name);
      assert.ok(!names.some(n => n.startsWith("window_") || n.startsWith("opencode_")));
      assert.ok(!names.includes("browser_fill"));
      assert.match((await call("browser_snapshot")).tree, /Browser via SSH/);
      assert.equal((await call("remote_read", { path: "item.txt" })).text, "tunnel-ok");
      await call("browser_close");
    }
    return;
  }
  if (profile === "browser") {
    const opened = await client.callTool({ name: "browser_open", arguments: {} });
    assert.ok(!opened.isError, opened.content[0].text);
    assert.match(JSON.parse(opened.content[0].text).tree, /heading "Browser via SSH"/);
    const result = await client.callTool({ name: "browser_screenshot", arguments: {} });
    assert.equal(result.content[0].mimeType, "image/png");
    await client.callTool({ name: "browser_close", arguments: {} });
    return;
  }
  if (mode === "direct") {
    broker.close();
    broker = null;
  }
  const reply = await client.callTool({ name: "remote_read", arguments: { path: "item.txt" } });
  assert.equal(JSON.parse(reply.content[0].text).text, "tunnel-ok");
  if (mode === "direct") {
    const closed = new Promise(done => { client.onclose = done; });
    rtc.close();
    rtc = null;
    await closed;
    assert.equal(relays, 0);
  }
  assert.equal(executions, 1);
}
