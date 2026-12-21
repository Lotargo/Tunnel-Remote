import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { Devices } from "../src/devices.mjs";
import { DeviceNetwork } from "../src/device-network.mjs";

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
  function flush(until) {
    for (let i = 0; packets.length && packets[0].type !== until; i++) {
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
test("devices: permanent password pairs two hosts with independent grants and reconnects in either direction", async (t) => {
  const { a, b, make, flush, started, root } = await fixture(t);
  const firstFolder = join(root, "first"), secondFolder = join(root, "second");
  mkdirSync(firstFolder);
  mkdirSync(secondFolder);
  const first = { action: "host", folder: firstFolder, internet: true };
  const second = { action: "host", folder: secondFolder, internet: true };
  const id = a.book.id, peer = b.book.id;
  a.command({ op: "password", password }, first);
  assert.equal(a.book.passwordPairing, true);
  b.command({op: "pair", id, password}, second);
  flush();
  assert.equal(a.link, null);
  assert.equal(b.link, null);
  assert.equal(started.length, 0);
  assert.equal(a.book.contacts[0].id, peer);
  assert.equal(b.book.contacts[0].id, id);
  for (const [d, other] of [[a, peer], [b, id]]) {
    const saved = readFileSync(d.file, "utf8");
    assert.ok(!saved.includes(password));
    assert.equal(JSON.parse(saved).contacts[other].mutual, true);
    assert.equal(d.book.enabled, true);
  }
  assert.equal(a.data.contacts[peer].key, b.data.contacts[id].key);
  a.close();
  b.close();
  const c = make("a"), d = make("b");
  c.command({ op: "clearPassword" });
  flush();
  for (const [operator, target, folder] of [[c, d, secondFolder], [d, c, firstFolder]]) {
    operator.command({ op: "connect", id: target.book.id });
    flush();
    assert.equal(operator.link.ask, false);
    assert.equal(target.link.ask, false);
    assert.equal(started.at(-2).folder, folder);
    assert.equal(started.at(-2).action, "host");
    assert.equal(started.at(-1).action, "client");
    assert.equal(started.at(-1).workspace, false);
    operator.stop();
    flush();
  }
  c.command({ op: "forget", id: peer });
  flush();
  assert.equal(c.book.contacts.length, 0);
  assert.equal(d.book.contacts.length, 0);
});

test("devices: an existing password can authorize pairing with the saved workspace roles", async (t) => {
  const { a, b, make, flush, started } = await fixture(t);
  const id = a.book.id;
  a.command({ op: "password", password }, client);
  delete a.data.password.pairing;
  a.save();
  a.close();
  const c = make("a");
  const pair = { op: "pair", id, password };
  assert.equal(c.book.passwordPairing, false);
  b.command(pair, host);
  flush();
  assert.equal(c.book.contacts.length, 0);
  assert.equal(b.book.contacts.length, 0);
  assert.match(b.book.info, /разрешить сопряжение/);
  c.command({ op: "passwordPairing", enabled: true });
  b.command(pair, host);
  flush();
  assert.equal(c.data.contacts[b.book.id].preset.action, "client");
  assert.equal(b.data.contacts[id].preset.action, "host");
  c.command({ op: "connect", id: b.book.id });
  flush();
  assert.equal(started.length, 2);
  assert.equal(started[0].workspace, true);
  assert.equal(started[1].workspace, true);
});

test("devices: password pairing rejects invalid credentials, temporary passwords, confirmation and incompatible roles", async (t) => {
  const { a, b, flush, started } = await fixture(t);
  const pair = { op: "pair", id: a.book.id, password };
  a.command({ op: "password", password }, host);
  a.command({ op: "temp" }, host);
  const secret=a.book.code;
  b.command({ ...pair, password: "wrong" }, client);
  flush();
  b.command({ ...pair, password: secret, temporary: true }, client);
  flush();
  assert.ok(a.temp);
  a.command({op:"settings",name:"Local",ask:true});
  b.command(pair, client);
  flush();
  assert.match(b.book.info, /ручное подтверждение/);
  a.command({op:"settings",name:"Local",ask:false});
  b.command(pair, host);
  flush();
  assert.match(b.book.info, /совместимые роли/);
  assert.equal(a.book.contacts.length, 0);
  assert.equal(b.book.contacts.length, 0);
  assert.equal(started.length, 0);
});

test("devices: interrupted password pairing retries the saved acknowledgement without duplicating trust", async (t) => {
  const { a, b, flush, packets } = await fixture(t);
  a.command({ op: "password", password }, host);
  b.command({ op: "pair", id: a.book.id, password }, client);
  flush("pair-saved");
  assert.equal(packets[0]?.type, "pair-saved");
  packets.shift();
  assert.equal(a.book.contacts.length, 1);
  assert.equal(b.book.contacts.length, 0);
  a.link.pairPacket.next=0;
  a.tick();
  flush();
  assert.equal(a.link, null);
  assert.equal(b.link, null);
  assert.equal(a.data.contacts[b.book.id].key, b.data.contacts[a.book.id].key);
  for (const d of [a, b]) assert.equal(d.book.history.filter(e=>e.event.startsWith("Сопряжение ·")).length, 1);
});

test("devices: revoking the password while pairing prevents a delayed ready from saving trust", async (t) => {
  const { a, b, flush, packets } = await fixture(t);
  a.command({ op: "password", password }, host);
  b.command({ op: "pair", id: a.book.id, password }, client);
  flush("pair-ready");
  assert.equal(packets[0]?.type, "pair-ready");
  a.command({ op: "clearPassword" });
  flush();
  assert.equal(a.link, null);
  assert.equal(b.link, null);
  assert.deepEqual(a.book.contacts, []);
  assert.deepEqual(b.book.contacts, []);
});

test("devices: failure to save a replacement contact restores the previous pair", async (t) => {
  const { a, b, flush, packets, pair } = await fixture(t);
  pair();
  const previous = a.data.contacts[b.book.id].key;
  a.command({ op: "password", password }, host);
  b.command({ op: "pair", id: a.book.id, password }, client);
  flush("pair-saved");
  assert.equal(packets[0]?.type, "pair-saved");
  assert.notEqual(a.data.contacts[b.book.id].key, previous);
  const save = b.save;
  b.save = () => { throw Error("disk unavailable"); };
  try {
    b.receive(packets.shift());
  } finally {
    b.save = save;
  }
  flush();
  assert.equal(a.link, null);
  assert.equal(b.link, null);
  assert.equal(a.data.contacts[b.book.id].key, previous);
  assert.equal(b.data.contacts[a.book.id].key, previous);
  assert.equal(JSON.parse(readFileSync(a.file, "utf8")).contacts[b.book.id].key, previous);
});

test("devices: password login cannot be changed into permanent pairing by modifying the login packet", async (t) => {
  const { a, b, flush, packets, started } = await fixture(t);
  a.command({ op: "password", password }, host);
  b.command({ op: "login", id: a.book.id, password }, client);
  assert.equal(packets[0].type, "login");
  packets[0].payload.kind = "pair";
  flush();
  assert.equal(a.book.contacts.length, 0);
  assert.equal(b.book.contacts.length, 0);
  assert.equal(started.length, 0);
});

test("devices: permanent password pairing through the Internet rendezvous transport", {
  skip: process.env.TR_DEVICES_LAN_ONLY === "1", timeout: 30000,
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "device-internet-"));
  const sockets = new Map(), packets = [], devices = [], started = [];
  const relay = createServer((req, res) => {
    let message = "";
    req.setEncoding("utf8");
    req.on("data", chunk => { message += chunk; });
    req.on("end", () => {
      packets.push(JSON.parse(message));
      const peer = sockets.get(req.url);
      if (!peer) return res.writeHead(404).end();
      peer.send(JSON.stringify({ event: "message", message }));
      res.writeHead(200).end();
    });
  });
  const server = new WebSocketServer({ server: relay });
  server.on("connection", (ws, request) => {
    sockets.set(request.url.replace(/\/ws$/, ""), ws);
    ws.send(JSON.stringify({ event: "open" }));
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  t.after(async () => {
    for (const d of devices) d.close();
    for (const ws of server.clients) ws.terminate();
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => relay.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  const base = "http://127.0.0.1:" + relay.address().port;
  class InternetNetwork extends DeviceNetwork {
    lan() {}
    online() {
      this.base = base;
      super.online();
    }
  }
  function make(name) {
    const d = new Devices({
      network: InternetNetwork, directory: join(root, name), busy: () => false,
      send: ({ book }) => { d.book = book; },
      start: p => {
        started.push(p);
        if (p.action === "host") d.announce("TR2|private-invite");
      },
    });
    d.open();
    devices.push(d);
    return d;
  }
  async function wait(fn) {
    for (let i = 0; i < 250; i++) {
      if (fn()) return;
      await sleep(50);
    }
    assert.fail("Internet rendezvous did not finish");
  }
  const a = make("a"), b = make("b");
  const preset = { action: "host", full: true, internet: true };
  await a.ready;
  a.command({ op: "password", password }, preset);
  await wait(() => a.book.online);
  b.command({ op: "pair", id: a.book.id, password }, preset);
  await wait(() => !a.book.pending && !b.book.pending && a.book.contacts.length && b.book.contacts.length);
  assert.equal(a.book.contacts[0].id, b.book.id);
  const key = a.data.contacts[b.book.id].key;
  assert.equal(b.data.contacts[a.book.id].key, key);
  assert.ok(packets.some(packet => packet.type === "pair-offer"));
  assert.ok(packets.some(packet => packet.type === "pair-saved"));
  assert.ok(!JSON.stringify(packets).includes(password) && !JSON.stringify(packets).includes(key));
  b.command({ op: "connect", id: a.book.id });
  await wait(() => started.length === 2);
  assert.equal(started[0].action, "host");
  assert.equal(started[1].action, "client");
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
