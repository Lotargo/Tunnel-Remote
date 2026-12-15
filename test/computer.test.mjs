import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { computerTools } from "../src/computer.mjs";

function harness(mode = "interact") {
  const handlers = {}, calls = [];
  let serial = 0;
  computerTools({ mode }, (name, _, schema, readOnly, run) => {
    assert.equal(readOnly, name === "computer_screenshot");
    handlers[name] = async (args = {}) => run(z.strictObject(schema).parse(args), new AbortController().signal);
  }, async command => {
    calls.push(command);
    if (command.action === "screenshot") return {
      ok: true, revision: (++serial).toString(16).padStart(32, "0"), width: 200, height: 100,
      png: "iVBORw0KGgo=", inputReady: mode === "interact", hostPath: "private",
    };
    return { ok: true };
  });
  return { calls, handlers };
}

test("computer view exposes only the frame and no private fields", async () => {
  const { handlers } = harness("view");
  assert.deepEqual(Object.keys(handlers), ["computer_screenshot"]);
  const frame = await handlers.computer_screenshot();
  assert.equal(frame.inputReady, false);
  assert.equal(frame.hostPath, undefined);
});

test("computer input consumes a connection-local frame once and checks pixel bounds", async () => {
  const { handlers, calls } = harness();
  const point = { x: 199, y: 99 };
  const { revision } = await handlers.computer_screenshot();
  await assert.rejects(harness().handlers.computer_click({ revision, ...point }));
  const args = { revision, ...point };
  const attempts = await Promise.allSettled([handlers.computer_click(args), handlers.computer_click(args)]);
  assert.equal(attempts.filter(x => x.status === "fulfilled").length, 1);
  assert.deepEqual(calls.at(-1), { action: "click", button: "left", ...args });
  for (const [action, fields] of [
    ["move", { x: 200, y: 0 }], ["scroll", { x: 0, y: 100, ticks: 2 }],
    ["drag", { ...point, toX: 0, toY: 100 }],
  ]) {
    const { revision } = await handlers.computer_screenshot();
    await assert.rejects(handlers["computer_" + action]({ revision, ...fields }));
    await assert.rejects(handlers.computer_move({ revision, ...point }));
  }
  assert.equal(calls.filter(c => c.action !== "screenshot").length, 1);
});

test("computer rejects arbitrary chords, control characters, invalid gestures and extra fields", async () => {
  const { handlers, calls } = harness();
  const { revision } = await handlers.computer_screenshot();
  for (const [action, fields] of [
    ["key", { key: "Alt+Tab" }], ["key", { key: "Ctrl+V" }],
    ["type", { text: "test\n" }], ["type", { text: "x".repeat(513) }],
    ["click", { x: 1, y: 2, pid: 100 }], ["drag", { x: 1, y: 2, toX: -1, toY: 10 }],
    ["scroll", { x: 10, y: 20, ticks: 0 }], ["click", { x: 10.1, y: 20 }],
  ]) await assert.rejects(handlers["computer_" + action]({ revision, ...fields }));
  assert.equal(calls.length, 1);
  await handlers.computer_type({ revision, text: "Привет" });
  assert.equal(calls[1].text, "Привет");
});
