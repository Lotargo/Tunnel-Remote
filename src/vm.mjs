import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { computerTools } from "./computer.mjs";
import { launchVm } from "./vm-runtime.mjs";

const keys = new Map(Object.entries({
  Enter: ["ret"], Tab: ["tab"], "Shift+Tab": ["shift", "tab"], Escape: ["esc"],
  Backspace: ["backspace"], Delete: ["delete"], Space: ["spc"], Left: ["left"],
  Right: ["right"], Up: ["up"], Down: ["down"], Home: ["home"], End: ["end"],
  PageUp: ["pgup"], PageDown: ["pgdn"], "Ctrl+A": ["ctrl", "a"], "Ctrl+Z": ["ctrl", "z"],
  "Ctrl+Y": ["ctrl", "y"], "Ctrl+S": ["ctrl", "s"], Win: ["meta_l"], "Alt+Tab": ["alt", "tab"],
}));

const plain = "1234567890-=[]\\;',./`";
const shifted = "!@#$%^&*()_+{}|:\"<>?~";
const symbols = ["1","2","3","4","5","6","7","8","9","0","minus","equal","bracket_left",
  "bracket_right","backslash","semicolon","apostrophe","comma","dot","slash","grave_accent"];

export function usKey(c) {
  if (c === " ") return ["spc"];
  if (/^[a-z]$/.test(c)) return [c];
  if (/^[A-Z]$/.test(c)) return ["shift", c.toLowerCase()];
  if (c.length === 1 && plain.includes(c)) return [symbols[plain.indexOf(c)]];
  if (c.length === 1 && shifted.includes(c)) return ["shift", symbols[shifted.indexOf(c)]];
  throw new Error("Unsupported guest key");
}

function chord(codes) {
  const event = (data, down) => ({ type: "key", data: { down, key: { type: "qcode", data } } });
  return [...codes.map(code => event(code, true)), ...codes.toReversed().map(code => event(code, false))];
}

export function mouseEvents(command, { width, height }) {
  const move = (x, y) => [x, y].map((n, i) => {
    const size = i ? height : width;
    if (!Number.isInteger(n) || n < 0 || n >= size) throw new Error("Outside guest screen");
    return { type: "abs", data: { axis: i ? "y" : "x", value: Math.round(n * 32767 / (size - 1)) } };
  });
  const button = (button, down) => ({ type: "btn", data: { button, down } });
  // The tablet publishes one final button state per QMP batch. Send edges
  // separately so short clicks and intermediate drag positions reach Windows.
  const events = [move(command.x, command.y)];
  const press = name => events.push([button(name, true)], [button(name, false)]);
  switch (command.action) {
    case "move": break;
    case "scroll":
      for (let i = 0; i < Math.abs(command.ticks); i++) press(command.ticks > 0 ? "wheel-up" : "wheel-down");
      break;
    case "click":
      press(command.button === "right" ? "right" : "left");
      if (command.button === "double") press("left");
      break;
    case "drag":
      events.push([button("left", true)]);
      for (let i = 1; i <= 12; i++) {
        const point = (a, b) => Math.round(a + (b - a) * i / 12);
        events.push(move(point(command.x, command.toX), point(command.y, command.toY)));
      }
      events.push([button("left", false)]);
      break;
    default: throw new Error("Unknown gesture");
  }
  return events;
}

export function dimensions(png) {
  if (png.length < 33 || png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
      png.toString("ascii", 12, 16) !== "IHDR") throw new Error("Invalid guest display");
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  if (width < 2 || width > 1600 || height < 2 || height > 1000) throw new Error("Unsupported guest display");
  return { width, height };
}

export function registerVm(config, tool, launch = launchVm) {
  let phase = "idle", runtime, starting, expiry, deadline, frame, busy = false, closing;
  const lifetime = new AbortController();
  const info = () => ({
    scope: "vm", type: "qemu", state: phase, network: "offline", persist: false,
    minutes: config.minutes, ...(phase === "running" && { expiresAt: new Date(deadline).toISOString() }),
  });
  function close() {
    if (closing) return closing;
    phase = "stopping";
    lifetime.abort();
    frame = undefined;
    clearTimeout(expiry);
    return closing = (async () => {
      const guest = runtime ?? await starting?.catch(() => undefined);
      try {
        await guest?.close();
        phase = "stopped";
      } catch {
        phase = "stop_unconfirmed";
      }
    })();
  }
  const current = () => {
    if (phase === "running" && (!runtime.alive() || Date.now() >= deadline)) {
      void close();
      return false;
    }
    return true;
  };

  tool("vm_start", "Boot one disposable offline Windows VM. Wait for Windows to load before interacting. No host desktop.", {}, false,
    async (_, signal) => {
      if (phase !== "idle") throw new Error("Reconnect for a new VM");
      phase = "starting";
      deadline = Date.now() + config.minutes * 60000;
      const active = AbortSignal.any([signal, lifetime.signal]);
      try {
        starting = launch(config, active);
        runtime = await starting;
        active.throwIfAborted();
        phase = "running";
        expiry = setTimeout(() => void close(), deadline - Date.now());
        expiry.unref();
        return info();
      } catch (error) {
        await close();
        throw error;
      }
    });
  tool("vm_stop", "Stop the guest and discard all files in this VM. Reconnect for a new VM.", {}, false,
    async () => {
      await close();
      if (phase === "stop_unconfirmed") throw new Error("Check VM on host");
      return info();
    });

  computerTools(config, tool, async (command, signal) => {
    if (busy || phase !== "running" || !current()) throw new Error("VM unavailable");
    busy = true;
    const active = AbortSignal.any([signal, lifetime.signal]);
    const previous = frame;
    frame = undefined;
    try {
      active.throwIfAborted();
      if (command.action === "screenshot") {
        await runtime.qmp(send => send("screendump", { filename: "/vm/frame.png", format: "png" }), active);
        const png = await runtime.screen(active);
        active.throwIfAborted();
        const size = dimensions(png);
        frame = { ...size, revision: randomBytes(16).toString("hex"), time: performance.now() };
        return { ...size, revision: frame.revision, inputReady: config.mode === "interact", png: png.toString("base64") };
      }
      if (!previous || command.revision !== previous.revision || performance.now() - previous.time > 45000) {
        throw Object.assign(new Error("Stale guest frame"), { code: "ERR_WINDOW_STALE" });
      }
      const packets = command.action === "type" ? [...command.text].map(c => chord(usKey(c))) :
        command.action === "key" ? [chord(keys.get(command.key))] : mouseEvents(command, previous);
      let held;
      try {
        await runtime.qmp(async send => {
          for (const events of packets) {
            active.throwIfAborted();
            const edge = events[0].type === "btn" && events[0].data;
            if (edge?.down) held = edge.button;
            await send("input-send-event", { events });
            if (edge && !edge.down) held = undefined;
            if (packets.length > 1) await delay(22, undefined, { signal: active });
          }
        }, active);
      } catch (error) {
        // A cancelled drag must not leave the guest with a pressed button.
        if (held) await close();
        throw error;
      }
    } finally { busy = false; }
  }, true);
  return { info, current: async () => current(), close };
}
