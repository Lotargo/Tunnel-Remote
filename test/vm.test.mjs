import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { dimensions, mouseEvents, registerVm, usKey } from "../src/vm.mjs";
import { launchArgs, vmProfile } from "../src/vm-runtime.mjs";
import example from "../mcp.vm.example.json" with { type: "json" };

const config = example.vm;
const signal = new AbortController().signal;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVQImWP8z8AARAwMjDAGIwMDAwAzAgICwPxytgAAAABJRU5ErkJggg==", "base64");

function fixture(mode = "interact", custom = {}) {
  const calls = [], handlers = {};
  let launches = 0, closed = 0;
  const runtime = {
    alive: () => !closed,
    close: async () => { closed++; },
    screen: async () => png,
    qmp: async run => run(async (name, args) => calls.push({ name, args })),
    ...custom,
  };
  const vm = registerVm({ ...config, mode }, (name, description, schema, readOnly, run) => {
    handlers[name] = async (args = {}, active = signal) => run(z.strictObject(schema).parse(args), active);
  }, async () => { launches++; return runtime; });
  return { vm, handlers, calls, counts: () => [launches, closed] };
}

test("VM launch pins one local image, read-only template and offline QEMU with a hard deadline", () => {
  const args = launchArgs(config, "fixture");
  assert.equal(args[args.indexOf("--network") + 1], "none");
  assert.equal(args[args.indexOf("--pull") + 1], "never");
  assert.equal(args[args.indexOf("--mount") + 1], "type=volume,source=" + config.volume + ",target=/base,readonly,volume-nocopy");
  assert.equal(args.filter(x => x === "--mount").length, 1);
  assert.ok(args.includes(config.image) && args.includes("900") && args.includes("--rm"));
  assert.match(args.at(-1), /-nic none/);
  assert.doesNotMatch(args.at(-1), /hostfwd|virtfs|tcp:|tunnel-remote-vm-template/);
  for (const changes of [{ image: "latest" }, { volume: "/etc" }, { volume: "a,b" }, { network: "host" },
    { args: ["--privileged"] }, { minutes: 0 }, { minutes: 61 }]) {
    assert.equal(vmProfile.safeParse({ ...config, ...changes }).success, false);
  }
});

test("view VM never registers input, refuses parallel starts and cannot restart in the old connection", async () => {
  const { vm, handlers, counts } = fixture("view");
  assert.deepEqual(Object.keys(handlers).sort(), ["computer_screenshot", "vm_start", "vm_stop"]);
  assert.equal(vm.info().state, "idle");
  await assert.rejects(handlers.computer_screenshot());
  await assert.rejects(handlers.vm_start({ image: "replacement" }));
  const results = await Promise.allSettled([handlers.vm_start(), handlers.vm_start()]);
  assert.equal(results.filter(x => x.status === "fulfilled").length, 1);
  assert.equal((await handlers.computer_screenshot()).inputReady, false);
  await Promise.all([vm.close(), handlers.vm_stop()]);
  assert.equal(vm.info().state, "stopped");
  await assert.rejects(handlers.vm_start());
  await assert.rejects(handlers.computer_screenshot());
  assert.deepEqual(counts(), [1, 1]);
});

test("VM keyboard sends only guest qcodes and rejects replay, unsupported characters and arbitrary chords", async t => {
  const { vm, handlers, calls } = fixture();
  t.after(vm.close);
  await handlers.vm_start();
  const { revision } = await handlers.computer_screenshot();
  await assert.rejects(handlers.computer_type({ revision, text: "тест" }));
  await assert.rejects(handlers.computer_key({ revision, key: "arbitrary" }));
  await handlers.computer_key({ revision, key: "Win" });
  assert.equal(calls.at(-1).args.events[0].data.key.data, "meta_l");
  await assert.rejects(handlers.computer_key({ revision, key: "Win" }));
  for (let i = 32; i < 127; i++) assert.ok(usKey(String.fromCharCode(i)).every(Boolean));
  const next = await handlers.computer_screenshot();
  await handlers.computer_type({ revision: next.revision, text: "A!" });
  assert.deepEqual(calls.at(-1).args.events.map(e => e.data.key.data), ["shift", "1", "1", "shift"]);
});

test("QMP splits press, motion and release into separate tablet reports", () => {
  assert.deepEqual(dimensions(png), { width: 2, height: 2 });
  assert.throws(() => dimensions(Buffer.alloc(50)));
  const base = { x: 0, y: 1 };
  const click = mouseEvents({ ...base, action: "click", button: "double" }, dimensions(png));
  assert.deepEqual(click[0].map(e => e.data.value), [0, 32767]);
  assert.deepEqual(click.slice(1).map(p => p[0].data.down), [true, false, true, false]);
  const drag = mouseEvents({ ...base, action: "drag", toX: 1, toY: 0 }, dimensions(png));
  assert.equal(drag[1][0].data.down, true);
  assert.equal(drag.at(-1)[0].data.down, false);
  assert.deepEqual(drag.at(-2).map(e => e.data.value), [32767, 0]);
  assert.throws(() => mouseEvents({ ...base, action: "move", x: 2 }, dimensions(png)));
});

test("cancel while a guest button is held disposes the VM", async () => {
  const controller = new AbortController();
  const { handlers, counts } = fixture("interact", {
    qmp: run => run(async (name, { events }) => {
      if (events?.[0].data.down) controller.abort();
    }),
  });
  await handlers.vm_start();
  const { revision } = await handlers.computer_screenshot();
  await assert.rejects(handlers.computer_click({ revision, x: 0, y: 1 }, controller.signal));
  assert.deepEqual(counts(), [1, 1]);
});

test("closing during VM startup discards late guest without publishing it", async () => {
  const startup = Promise.withResolvers();
  let stopped = 0, start;
  const vm = registerVm(config, (name, desc, schema, readOnly, run) => {
    if (name === "vm_start") start = run;
  }, () => startup.promise);
  const pending = start({}, signal);
  const closing = vm.close();
  startup.resolve({ close: async () => { stopped++; } });
  await assert.rejects(pending);
  await closing;
  assert.equal(stopped, 1);
  assert.equal(vm.info().state, "stopped");
});
