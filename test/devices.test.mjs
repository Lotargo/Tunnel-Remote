import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { Devices } from "../src/devices.mjs";

const host = { action: "host", full: true, workspace: true, internet: true };
const client = { action: "client", workspace: true };
const password = "example-pass-for-test";
async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "device-test-"));
  const bus = new Map(),
    packets = [],
    started = [];
  class Network {
    routes = new Map();
    constructor(id, receive) {
      this.id = id;
      bus.set(id, receive);
    }
    send(p) {
      packets.push(p);
    }
    close() {
      bus.delete(this.id);
    }
  }
  function flush() {
    for (let i = 0; packets.length; i++) {
      assert.ok(i < 60);
      const packet = packets.shift();
      bus.get(packet.to)?.(packet);
    }
  }
  const peers = [];
  function make(name) {
    const d = new Devices({
      network: Network,
      directory: join(root, name),
      send: (e) => (d.book = e.book),
      busy: () => false,
      start: (p) => {
        started.push(p);
        if (p.action === "host") d.announce("TR2|private-invite");
      },
    });
    d.open();
    peers.push(d);
    return d;
  }
  t.after(() => {
    for (const d of peers) d.close();
    rmSync(root, { recursive: true, force: true });
  });
  const a = make("a"),
    b = make("b");
  await a.ready;
  function pair(preset = host) {
    const key = randomBytes(32).toString("base64url"),
      sid = randomUUID();
    a.remember(b.data.self, key, preset, sid);
    b.remember(a.data.self, key, client, sid);
    a.ended(false);
    b.ended(false);
    flush();
  }
  return { a, b, make, packets, flush, started, pair, root };
}

test("devices: wrong password, one-time consumption, scope and private invitation", async (t) => {
  const { a, b, packets, flush, started } = await fixture(t);
  a.command({ op: "temp" }, host);
  const secret = a.book.code;
  assert.equal(secret.length, 12);
  const login = { op: "login", id: a.book.id, temporary: true, password: secret };
  b.command({ ...login, password: "invalid" }, client);
  flush();
  assert.equal(started.length, 0);
  assert.ok(a.temp);
  b.command(login, client);
  const wire = [];
  while (packets.length) {
    const p = packets.shift();
    wire.push(JSON.stringify(p));
    (p.to === a.book.id ? a : b).receive(p);
  }
  assert.ok(!wire.join("").includes(secret) && !wire.join("").includes("private-invite"));
  assert.deepEqual(
    started.map((p) => p.action),
    ["host", "client"],
  );
  assert.equal(started[1].invite, "TR2|private-invite");
  a.stop();
  flush();
  b.command(login, client);
  flush();
  assert.equal(started.length, 2);
  assert.deepEqual(a.book.contacts, []);
});
test("devices: permanent password survives restart without storing plaintext and accepts reverse workspace roles", async (t) => {
  const { a, b, make, flush, started } = await fixture(t);
  a.command({ op: "password", password }, client);
  assert.ok(!readFileSync(a.file, "utf8").includes(password));
  const id = a.book.id;
  a.close();
  const c = make("a");
  assert.equal(c.book.id, id);
  b.command({ op: "login", id, password }, host);
  flush();
  assert.equal(started.length, 2);
  assert.equal(started[1].workspace, true);
  c.command({ op: "clearPassword" });
  flush();
  assert.equal(c.book.permanent, false);
  assert.equal(b.link, null);
});
test("devices: persisted trust, tamper rejection, presence, revocation and no replay", async (t) => {
  const { a, b, make, packets, flush, started, pair } = await fixture(t);
  pair();
  const id = a.book.id;
  a.close();
  const c = make("a");
  flush();
  assert.equal(c.book.contacts[0].status, "В сети");
  b.command({ op: "connect", id });
  const p = packets[0];
  c.receive({ ...p, payload: p.payload.slice(5) });
  assert.equal(c.link, null);
  flush();
  assert.equal(started.length, 2);
  c.stop();
  flush();
  c.receive(p);
  assert.equal(c.link, null);
  c.command({ op: "forget", id: b.book.id });
  flush();
  assert.equal(b.book.contacts.length, 0);
  assert.equal(c.book.contacts.length, 0);
});
test("devices: changed profile cannot expand saved permissions", async (t) => {
  const { a, b, flush, started, pair, root } = await fixture(t);
  const profile = join(root, "profile.json");
  writeFileSync(profile, "{}");
  pair({ action: "host", profile, workspace: true });
  writeFileSync(profile, '{"access":"full"}');
  b.command({ op: "connect", id: a.book.id });
  flush();
  assert.equal(started.length, 0);
});

test("devices: presence expires, busy/online and the engine list are scoped to a trusted peer", async t => {
  const { a, b, flush, pair, packets } = await fixture(t);
  b.providers = () => ["Codex", "Antigravity"];
  b.busy = () => true;
  pair();
  assert.equal(a.book.contacts[0].status, "Занято");
  assert.deepEqual(a.book.contacts[0].agents, ["Codex", "Antigravity"]);
  a.live.get(b.book.id).time -= 160000;
  a.tick();
  assert.equal(a.book.contacts[0].status, "Не в сети");
  b.busy = () => false;
  b.refresh();
  assert.ok(!JSON.stringify(packets).includes("Antigravity"));
  flush();
  assert.equal(a.book.contacts[0].status, "В сети");
  a.command({op:"settings",name:"Local",enabled:false});
  b.command({op:"connect",id:a.book.id});
  flush();
  assert.equal(a.link, null);
});

test("devices: expiry and explicit cancellation invalidate a pending password exchange", async t => {
  const {a,b,flush,packets,started} = await fixture(t);
  for (const reason of ["timeout","cancel"]) {
    a.command({op:"temp"},host);
    b.command({op:"login",temporary:true,password:a.book.code,id:a.book.id},client);
    a.receive(packets.shift());
    assert.equal(a.auth.size,1);
    if (reason==="timeout") {a.temp.expires=Date.now()-1; a.tick();}
    else a.command({op:"clearTemp"});
    flush();
    assert.equal(started.length,0);
    b.stop();
    flush();
  }
});
