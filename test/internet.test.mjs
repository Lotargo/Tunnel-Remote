import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { createServer, connect, rootCertificates } from "node:tls";
import { authenticatePhone, hostInternet, parseInternet, phoneInvitation, selectRoute } from "../src/internet.mjs";
import { peerLine } from "../src/rtc.mjs";

test("TR2 accepts only fresh invitations for the pairing route and binds the route to the key", () => {
  const secret = randomBytes(32).toString("base64url");
  const time = Math.floor(Date.now() / 1000 + 240).toString(36);
  const ticket = "TR2|" + secret + "|" + time + "|pair.example.opentunnel.xyz";
  const { key } = parseInternet(ticket);
  assert.equal(key.length, 32);
  assert.notDeepEqual(key, parseInternet(ticket.replace("example", "other")).key);
  for (const bad of [ticket + "|", ticket + ".invalid", ticket.replace(secret, "x"), ticket.replace(time, "123456"),
    ticket.replace("pair.", "ssh."), ticket.replace("example", "host@local"), ticket + ":443", ticket + "/"]) {
    assert.throws(() => parseInternet(bad));
  }
});

test("an idle Internet invitation rotates its PSK and rejects the old one at expiry", { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date() });
  const controller = new AbortController();
  const published = [Promise.withResolvers(), Promise.withResolvers()];
  const invitations = [];
  const accepted = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let port;
  const runProfile = operation => operation({ tunnel: { async connect({ routes }) {
    port = Number(routes.pair.split(":").at(-1));
    return { urls: { pair: "https://pair.fixture.opentunnel.xyz" }, closed: closed.promise, async close() { closed.resolve(); } };
  } } }, {});
  const task = hostInternet(controller.signal, (invite, expiry) => {
    invitations.push({ invite, expiry });
    published[invitations.length - 1]?.resolve({ invite, expiry });
  }, () => {}, { renew: true, runProfile, onAccept: accepted.resolve }).catch(error => error);
  t.after(async () => { controller.abort(); await task; });
  const first = await published[0].promise;
  const oldKey = parseInternet(first.invite).key;
  t.mock.timers.tick(first.expiry - Date.now());
  const second = await published[1].promise;
  assert.throws(() => parseInternet(first.invite));
  const newKey = parseInternet(second.invite).key;
  assert.notDeepEqual(oldKey, newKey);
  assert.ok(second.expiry > first.expiry);

  const dial = key => connect({ host: "127.0.0.1", port, minVersion: "TLSv1.2", maxVersion: "TLSv1.2",
    ciphers: "ECDHE-PSK-CHACHA20-POLY1305", pskCallback: () => ({ identity: "tunnel-remote/pc/2", psk: key }),
    checkServerIdentity: () => undefined });
  const stale = dial(oldKey);
  t.after(() => stale.destroy());
  await assert.rejects(once(stale, "secureConnect"));
  const current = dial(newKey);
  t.after(() => current.destroy());
  await once(current, "secureConnect");
  assert.equal(await accepted.promise, second.expiry);
  t.mock.timers.tick(second.expiry - Date.now());
  assert.equal(invitations.length, 2, "an accepted peer stops automatic renewal");
  controller.abort();
});

// Real TLS over loopback, with deterministic ICE outcomes. No public connection.
async function sockets(t) {
  const psk = randomBytes(32);
  const options = { minVersion: "TLSv1.2", maxVersion: "TLSv1.2", ciphers: "ECDHE-PSK-CHACHA20-POLY1305" };
  const server = createServer({ ...options, pskCallback: () => psk });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const incoming = once(server, "secureConnection");
  const client = connect({ ...options, port: server.address().port, host: "127.0.0.1",
    pskCallback: () => ({ identity: "test", psk }), checkServerIdentity: () => undefined });
  await once(client, "secureConnect");
  const [host] = await incoming;
  for (const socket of [host, client]) socket.on("error", () => socket.destroy());
  t.after(() => { host.destroy(); client.destroy(); server.close(); });
  return [client, host];
}

test("phone proof is fresh, role-specific and bound to the invitation", {timeout: 5000}, async t => {
  const time = Math.floor(Date.now()/1000 + 240).toString(36);
  const name = "phone.example.opentunnel.xyz";
  const details = phoneInvitation(name, rootCertificates[0], time);
  assert.throws(() => parseInternet(details.invite));
  assert.throws(() => phoneInvitation("pair.example.opentunnel.xyz", rootCertificates[0], time));
  assert.notEqual(details.context, phoneInvitation(name, rootCertificates[1], time).context);
  const [android, pc] = await sockets(t);
  const read = () => peerLine({stdout:android});
  const first = authenticatePhone(pc, details);
  const challenge = await read();
  const proof = role => createHmac("sha256", details.key).update([role,details.context,challenge].join("|")).digest("hex");
  android.write(proof("android") + "\n");
  assert.equal(await first, proof("windows"));
  assert.equal(await read(), proof("windows"));
  const replay = authenticatePhone(pc, details);
  assert.notEqual(await read(), challenge);
  android.write(proof("android") + "\n");
  await assert.rejects(replay, /Invalid phone proof/);
});

function ice(outcome) {
  return role => {
    const stdout = new PassThrough();
    const caller = role === "offer";
    if (outcome === "unavailable") stdout.end();
    else if (caller) stdout.write('{"type":"offer"}\n');
    const stdin = new Writable({
      write(chunk, _, done) {
        const line = chunk.toString();
        if (line.startsWith("{")) {
          if (outcome === "unavailable") return done();
          if (!caller) stdout.write('{"type":"answer"}\n');
          if (outcome === "blocked") stdout.end();
          else stdout.write("OPEN\n");
        } else if (line === "DIRECT\n") stdout.write(line);
        else stdout.write(outcome === "wrong" ? "invalid\n" : (caller ? "H" : "C") + line.slice(1));
        done();
      },
    });
    return { stdout, stdin, kill: () => stdout.destroy(), markReady() {} };
  };
}

for (const [left, right, expected] of [
  ["open", "open", "direct"], ["blocked", "blocked", "relay"], ["open", "blocked", "relay"],
  ["unavailable", "open", "relay"], ["open", "unavailable", "relay"],
]) {
  test("route agreement " + left + "/" + right, { timeout: 5000 }, async t => {
    const [client, host] = await sockets(t);
    const [c, h] = await Promise.all([selectRoute(client, true, t.signal, ice(left)),
      selectRoute(host, false, t.signal, ice(right))]);
    assert.equal(c.transport, expected);
    assert.equal(h.transport, expected);
    assert.equal(c.answer, h.answer);
    if (expected === "relay") {
      h.peer.stdin.write("APPROVED\n");
      assert.equal(await peerLine(c.peer), "APPROVED");
      c.peer.stdin.write("message\n");
      assert.equal(await peerLine(h.peer), "message");
    }
  });
}

test("a phone offer excludes PC notebook features and retains the relay after ICE fails", {timeout:5000}, async t => {
  const [pc, android] = await sockets(t);
  const binding = randomBytes(32).toString("hex");
  const negotiation = selectRoute(pc, true, t.signal, ice("blocked"), binding);
  const read = () => peerLine({stdout:android});
  assert.deepEqual(JSON.parse(await read()), {type:"offer"});
  android.write('{"type":"answer"}\n');
  assert.equal(await read(), "RELAY");
  android.write("RELAY\nAPPROVED\n");
  const result = await negotiation;
  assert.equal(result.transport, "relay");
  assert.equal(await peerLine(result.peer), "APPROVED");
});

test("a mismatched probe aborts both ends without falling back", { timeout: 5000 }, async t => {
  const [client, host] = await sockets(t);
  const results = await Promise.allSettled([selectRoute(client, true, t.signal, ice("wrong")),
    selectRoute(host, false, t.signal, ice("open"))]);
  assert.deepEqual(results.map(r => r.status), ["rejected", "rejected"]);
});
