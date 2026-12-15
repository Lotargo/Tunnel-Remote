import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { hostname } from "node:os";

// An inherited TR_WINDOW_TEST alone must never open windows on a developer PC.
export const windowLab = process.platform === "win32" && process.env.TR_WINDOW_TEST === "1" &&
  process.env.TR_WINDOW_VM?.toLowerCase() === hostname().toLowerCase();

export const windowProfile = {
  access: "window", mode: "interact", executable: resolve(".local/runtime/window-demo.exe"),
  controls: [
    { id: "Item", action: "fill" }, { id: "Save", action: "invoke" },
    { id: "Result" }, { id: "Password" }, { id: "Duplicate" },
  ],
};

export function agentWindow() {
  const { executable, controls, mode } = windowProfile;
  return { executable, controls, mode };
}

// UI Automation can acknowledge an input before WPF has painted the updated state.
// Wait only on reads. Never repeat an input or button action to make a test pass.
export async function waitForField(snapshot, id, text) {
  const until = Date.now() + 3000;
  do {
    const state = await snapshot();
    if (state.controls.some(c => c.id === id && c.text === text)) return state;
    await delay(50);
  } while (Date.now() < until);
  throw new Error("WPF did not update field " + id);
}

async function launch(command, args) {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const closed = once(child, "close").then(([code]) => code);
  // Cold WPF and .NET startup can take tens of seconds in the lab VM.
  const started = once(child.stdout, "data", { signal: AbortSignal.timeout(60000) });
  try {
    await Promise.race([started, closed.then(code => { throw new Error("Launch failed: " + code); })]);
    return { child, closed };
  } catch (error) {
    child.kill();
    if (error.name === "AbortError") throw new Error("Timed out waiting for " + command, { cause: error });
    throw error;
  }
}

export async function windowFixture(config, profile = windowProfile) {
  if (!windowLab) throw new Error("Run the desktop fixture only in the selected Windows lab VM");
  const demo = await launch(windowProfile.executable, []);
  const command = process.env.TR_EXE || process.execPath;
  const args = process.env.TR_EXE ? [] : [resolve("src/cli.mjs")];
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    demo.child.stdin.end();
    await demo.closed;
  };
  try {
    await writeFile(config, JSON.stringify(profile));
    const host = await launch(command, [...args, "share-window", "--pid", String(demo.child.pid), "--config", config]);
    return {
      hostClosed: host.closed,
      change: async () => {
        const ack = once(demo.child.stdout, "data", { signal: AbortSignal.timeout(3000) });
        demo.child.stdin.write("change\n");
        await ack;
      },
      revoke: async () => {
        host.child.stdin.write("\n");
        return host.closed;
      },
      close: async () => {
        await stop();
        await host.closed;
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
