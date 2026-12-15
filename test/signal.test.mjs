import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import test from "node:test";
import { exchange, PairingError, seal, subscribe } from "../src/rtc-signal.mjs";
import { grant, token, offerPath } from "../src/signal-protocol.mjs";
import { createSignalServer } from "../src/signal-server.mjs";

test("grants contain only distinct role digests and duplicates are rejected", () => {
  const key = randomBytes(32);
  const row = grant(key);
  assert.match(row, /^[a-f0-9]{64} [a-f0-9]{64}\n$/);
  for (const secret of [key.toString("base64url"), token(key, "host"), token(key, "operator")]) {
    assert.ok(!row.includes(secret));
  }
  assert.notEqual(token(key, "host"), token(key, "operator"));
  for (const grants of ["", "invalid", row + row]) {
    assert.throws(() => createSignalServer({ grants }), /разрешен/);
  }
});

test("HTTPS broker isolates pairs, rejects duplicate hosts, correlates offers and reconnects", {
  skip: process.env.TR_SSH_TEST !== "1", timeout: 20000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "tr-signal-"));
  const file = name => join(dir, name);
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=signal.test.invalid",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", file("key"), "-out", file("cert"), "-days", "1",
  ], { stdio: "pipe", windowsHide: true });
  const a = randomBytes(32), b = randomBytes(32), c = randomBytes(32), unknown = randomBytes(32);
  const cert = await readFile(file("cert"), "utf8");
  const config = { cert, key: await readFile(file("key")), grants: grant(a) + grant(b) + grant(c) };
  const defaults = getCACertificates();
  setDefaultCACertificates([cert]);
  t.after(() => setDefaultCACertificates(defaults));
  let broker;
  async function start(port = 0) {
    broker = createSignalServer(config);
    broker.server.listen(port, "127.0.0.1");
    await once(broker.server, "listening");
    return broker.server.address().port;
  }
  const port = await start();
  const url = "https://127.0.0.1:" + port;
  t.after(() => broker.close());
  function watch(key, answer) {
    const first = Promise.withResolvers();
    const reconnect = Promise.withResolvers();
    let connected = false;
    const subscription = subscribe(url, key, answer, status => {
      first.resolve(status);
      if (status === "ready") {
        if (connected) reconnect.resolve();
        connected = true;
      }
    });
    t.after(() => subscription.close());
    return { status: first.promise, reconnected: reconnect.promise, ...subscription };
  }
  const release = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const host = watch(a, async value => {
    if (value === "slow") {
      waiting.resolve();
      await release.promise;
    }
    return "a-" + value;
  });
  assert.equal(await host.status, "ready");
  const other = watch(b, async value => "b-" + value);
  assert.equal(await other.status, "ready");
  for (const [key, status] of [[a, "busy"], [unknown, "denied"]]) {
    const extra = watch(key, async () => "unexpected");
    assert.equal(await extra.status, status);
    extra.close();
  }
  const ask = (key, offer) => exchange(url, key, offer, AbortSignal.timeout(3000));
  await assert.rejects(ask(unknown, "unknown"), PairingError);
  const slow = ask(a, "slow");
  await waiting.promise;
  assert.equal(await ask(b, "fast"), "b-fast");
  assert.equal(await ask(a, "fast"), "a-fast");
  release.resolve();
  assert.equal(await slow, "a-slow");

  const packet = seal(a, "unique");
  const post = role => new Promise((resolve, reject) => {
    const req = request(url + offerPath, { method: "POST",
      headers: { Authorization: "Bearer " + token(a, role), "Content-Length": packet.length } }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.end(packet);
  });
  assert.equal(await post("host"), 403);
  assert.equal(await post("operator"), 200);
  assert.equal(await post("operator"), 403);
  const closed = once(broker.server, "close");
  broker.close();
  await closed;
  await start(port);
  await host.reconnected;
  assert.equal(await post("operator"), 403);
  assert.equal(await ask(a, "again"), "a-again");

  // An invitation does not grant SSH access or expose the registered secret.
  const ephemeral = randomBytes(32);
  const ready = Promise.withResolvers();
  const session = subscribe(url, ephemeral, async value => "pair-" + value, ready.resolve, unknown);
  assert.equal(await ready.promise, "denied");
  session.close();
  const ended = Promise.withResolvers();
  broker.server.on("upgrade", (req, socket) => {
    if (req.headers.authorization === "Bearer " + token(c, "host")) socket.once("close", ended.resolve);
  });
  const attached = Promise.withResolvers();
  const temporary = subscribe(url, ephemeral, async value => "pair-" + value, attached.resolve, c);
  t.after(() => temporary.close());
  assert.equal(await attached.promise, "ready");
  const pair = key => exchange(url, key, "hello", AbortSignal.timeout(3000), undefined, true);
  await assert.rejects(ask(c, "no"), PairingError);
  await assert.rejects(ask(ephemeral, "no"), PairingError);
  await assert.rejects(pair(c), PairingError);
  assert.equal(await pair(ephemeral), "pair-hello");
  temporary.close();
  await ended.promise;
  await assert.rejects(pair(ephemeral), PairingError);
});
