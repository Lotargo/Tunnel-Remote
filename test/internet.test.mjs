import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { createServer, connect } from "node:tls";
import { parseInternet, selectRoute } from "../src/internet.mjs";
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

test("a mismatched probe aborts both ends without falling back", { timeout: 5000 }, async t => {
  const [client, host] = await sockets(t);
  const results = await Promise.allSettled([selectRoute(client, true, t.signal, ice("wrong")),
    selectRoute(host, false, t.signal, ice("open"))]);
  assert.deepEqual(results.map(r => r.status), ["rejected", "rejected"]);
});
