import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buffer, text } from "node:stream/consumers";
import test from "node:test";
import { createPairKey, readPairKey, seal, signalServer } from "../src/rtc-signal.mjs";
import { transportOptions } from "../src/proxy.mjs";

test("transport selection requires explicit pairing and a specific private LAN address", () => {
  const options = args => transportOptions(args, {});
  assert.equal(options({}).mode, "auto");
  assert.throws(() => options({ transport: "webrtc" }), /rtc-key/);
  assert.throws(() => options({ "rtc-key": "key" }), /rtc-server/);
  assert.throws(() => options({ "rtc-key": "key", "rtc-server": "https://signal.test", "rtc-lan": "10.0.0.2:456" }), /rtc-server/);
  for (const endpoint of ["http://signal.test", "https://a:b@signal.test", "https://signal.test/offer", "not a url"]) {
    assert.throws(() => options({ "rtc-key": "key", "rtc-server": endpoint }), /rtc-server/);
  }
  assert.throws(() => options({ transport: "other" }), /transport/);
  assert.throws(() => options({ "rtc-key": "key", stun: "turn:user:password@example.com" }), /stun/);
  for (const lan of ["0.0.0.0:80", "192.0.2.2:443", "172.32.0.1:42", "localhost:80", "10.0.0.1:65536"]) {
    assert.throws(() => options({ "rtc-key": "key", "rtc-lan": lan }), /IPv4/);
  }
  assert.equal(options({ "rtc-key": "key", "rtc-lan": "172.16.0.2:9876" }).lan, "172.16.0.2:9876");
});

test("signaling rejects forged, tampered, stale and replayed offers before starting a peer", async t => {
  const key = randomBytes(32);
  const description = "private-test-sdp";
  let calls = 0;
  const server = signalServer(key, async offer => {
    calls++;
    assert.equal(offer, description);
    return "private-reply";
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const post = data => fetch("http://127.0.0.1:" + server.address().port + "/v1/ssh", { method: "POST", body: data });
  const valid = seal(key, description);
  assert.ok(!valid.includes(description));
  const tampered = Buffer.from(valid);
  tampered[13] ^= 1;
  t.mock.method(Date, "now", () => 1);
  const expired = seal(key, description);
  Date.now.mock.restore();
  for (const offer of [tampered, seal(randomBytes(32), description), expired]) {
    assert.equal((await post(offer)).status, 403);
  }
  assert.equal(calls, 0);
  const reply = await post(valid);
  assert.equal(reply.status, 200);
  assert.ok(!Buffer.from(await reply.arrayBuffer()).includes("private-reply"));
  assert.equal((await post(valid)).status, 403);
  assert.equal(calls, 1);
});

for (const mode of ["LAN", "server", "auto host"]) {
  test(mode + " WebRTC carries binary data in both directions without OpenTunnel", {
    skip: process.env.TR_RTC_TEST !== "1" || (mode !== "LAN" && process.env.TR_SSH_TEST !== "1"),
    timeout: 25000,
  }, t => verifyBinary(t, mode));
}

async function verifyBinary(t, mode) {
  const dir = await mkdtemp(join(tmpdir(), "tr-rtc-"));
  const file = join(dir, "test pair.key");
  const cert = join(dir, "cert.pem");
  const key = join(dir, "tls.key");
  const grants = join(dir, "pairs.grants");
  const children = [];
  const run = (...args) => {
    const child = spawn(process.env.TR_EXE || process.execPath,
      [...(process.env.TR_EXE ? [] : [resolve("src/cli.mjs")]), ...args], {
        windowsHide: true,
        env: { ...process.env, TR_RTC_LOOPBACK_ONLY: "1", OPENTUNNEL_API: "http://127.0.0.1:1",
          TUNNEL_REMOTE_DATA_DIR: dir, NO_PROXY: "127.0.0.1", ...(mode !== "LAN" ? { NODE_EXTRA_CA_CERTS: cert } : {}) },
      });
    children.push(child);
    return child;
  };
  const banner = Buffer.from("SSH-2.0-loopback\r\n");
  const payload = randomBytes(2 * 1024 * 1024 + 17);
  let connections = 0;
  const ssh = createServer(socket => {
    socket.on("error", () => socket.destroy());
    if (++connections === 1) return socket.end(banner);
    socket.write(banner);
    let remaining = payload.length;
    socket.on("data", chunk => {
      remaining -= chunk.length;
      socket.write(chunk);
      if (remaining === 0) socket.end();
    });
  });
  t.after(async () => {
    for (const child of children) child.kill();
    ssh.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  ssh.listen(0, "127.0.0.1");
  await once(ssh, "listening");
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = String(probe.address().port);
  const lan = "127.0.0.1:" + port;
  await new Promise(done => probe.close(done));
  if (mode !== "LAN") {
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=signal.test.invalid",
      "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert, "-days", "1",
    ], { stdio: "pipe", windowsHide: true });
  }
  const generate = run("rtc-key", file);
  assert.equal((await once(generate, "close"))[0], 0);
  const original = await readPairKey(file);
  await assert.rejects(createPairKey(file), { code: "EEXIST" });
  assert.deepEqual(await readPairKey(file), original);
  const options = ["--transport", "webrtc", "--rtc-key", file];
  if (mode !== "LAN") {
    const registration = run("rtc-grant", file, "--out", grants);
    assert.equal((await once(registration, "close"))[0], 0);
    const script = process.env.TR_EXE ? join(dirname(process.env.TR_EXE), "signal-server.cjs") : resolve("scripts/signal-server.mjs");
    const server = spawn(process.execPath, [script, "--port", port, "--grants", grants, "--cert", cert, "--key", key],
      { windowsHide: true });
    children.push(server);
    const ready = await Promise.race([once(server.stdout, "data").then(([chunk]) => chunk.toString()), text(server.stderr)]);
    assert.match(ready, /WebRTC готов/);
    options.push("--rtc-server", "https://" + lan);
  } else {
    options.push("--rtc-lan", lan);
  }
  const hostOptions = mode === "auto host" ? options.slice(2) : options;
  const host = run("host", "--port", String(ssh.address().port), ...hostOptions);
  const ready = await new Promise((resolve, reject) => {
    let output = "";
    const check = chunk => {
      output += chunk;
      if (output.includes("WebRTC готов") &&
          (mode !== "auto host" || output.includes("Подключаем OpenTunnel"))) resolve(output);
      if (output.includes("Сервер согласования недоступен")) reject(new Error(output));
    };
    host.stdout.setEncoding("utf8").on("data", check);
    host.stderr.setEncoding("utf8").on("data", check);
    host.once("exit", () => reject(new Error(output)));
  });
  if (mode === "auto host") assert.match(ready, /Подключаем OpenTunnel/);
  else assert.doesNotMatch(ready, /OpenTunnel/);
  const proxy = run("proxy", "ssh.test.invalid", ...options);
  const closed = once(proxy, "close");
  const result = buffer(proxy.stdout);
  const log = text(proxy.stderr);
  proxy.stdin.on("error", () => {});
  proxy.stdin.write(payload);
  const output = await result;
  assert.equal((await closed)[0], 0, await log);
  assert.equal(output.length, payload.length + banner.length);
  assert.ok(output.equals(Buffer.concat([banner, payload])));
  assert.equal(connections, 2);
}
