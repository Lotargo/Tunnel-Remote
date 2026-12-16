import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../android/assistant/internet.js", import.meta.url), "utf8");
const binding = "a".repeat(64);

function phone({relayOnly = false, missing = false} = {}) {
  const events = [], connection = {};
  let hooks, timer;
  const start = runInNewContext(source + "\ntryDirect", {
    connection, TextEncoder, TextDecoder, btoa,
    setTimeout: fn => timer = fn, clearTimeout: () => { timer = undefined; },
    Phone: {
      answer: sdp => events.push(JSON.parse(sdp).relayOnly ? "skip" : "answer"),
      route: direct => events.push(direct ? "direct" : "relay"),
      relay: bytes => { events.push(Buffer.from(bytes, "base64").toString("utf8")); return true; },
    },
    disconnect: () => events.push("closed"),
    verify: c => events.push("verify " + c.route + " " + c.code),
    onBytes: () => events.push("data"),
    async acceptOffer(offer, emulator, callbacks) {
      if (missing) throw new Error("Unusable WebRTC");
      hooks = callbacks;
      hooks.created({close() {}});
      hooks.answer('{"type":"answer"}');
    },
  });
  start(connection, {binding, offer:JSON.stringify({type:"offer", relayOnly})});
  return {
    connection, events, timeout: () => timer(),
    open: () => hooks.open({readyState:"open", send:value => events.push(value)}),
    message: data => hooks.message({data:new TextEncoder().encode(data)}),
  };
}

test("Android waits for a verified bidirectional channel and the PC's route choice", () => {
  for (const ackFirst of [true,false]) {
    const {events,connection,open,message} = phone();
    open();
    message("C " + binding + "\n");
    if (ackFirst) message("DIRECT\n");
    assert.deepEqual(events, ["answer","H " + binding + "\n","direct"]);
    connection.selected("direct","012345");
    if (!ackFirst) message("DIRECT\n");
    message("payload");
    assert.deepEqual(events.slice(3), ["DIRECT\n","verify direct 012345","data"]);
  }
});

test("Android falls back on timeout or a missing peer without accepting late WebRTC bytes", async () => {
  for (const mode of ["timeout","no pc helper","no WebRTC","pc timeout"]) {
    const {events,connection,timeout,open,message} = phone({relayOnly: mode === "no pc helper", missing: mode === "no WebRTC"});
    await Promise.resolve();
    if (mode === "timeout") timeout();
    if (mode === "pc timeout") { open(); message("C " + binding + "\n"); }
    assert.equal(events.at(-1), mode === "pc timeout" ? "direct" : "relay");
    connection.selected("relay","987654");
    if (mode === "timeout") { open(); message("payload"); }
    connection.dc.send("APPROVED\n");
    connection.dc.send(new TextEncoder().encode("Тест"));
    assert.deepEqual(events.slice(-3), ["verify relay 987654","APPROVED\n","Тест"]);
  }
});

test("Android rejects mismatched ICE probes instead of downgrading", () => {
  const {events,open,message} = phone();
  open();
  message("C incorrect\n");
  assert.deepEqual(events, ["answer","H " + binding + "\n","closed"]);
});
