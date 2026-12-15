import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { withLocalLock } from "./local-lock.mjs";
import { readPolicy } from "./workspace.mjs";
import { computerTools } from "./computer.mjs";

const hash = (data) => createHash("sha256").update(data).digest("hex");
const marker = (config) => config.profilePath + (config.computer ? ".desktop-session" : ".window-session");
const policy = ({ access, executable, mode, controls, permissions, computer }) => {
  if (computer) return hash(JSON.stringify({ access, computer, permissions }));
  // Keep the 0.5.0 fingerprint for a standalone window, separate from a combined grant.
  const settings = { executable, mode, controls };
  return hash(JSON.stringify(access === "agent" ? { access, ...settings, permissions } : settings));
};

function windowSection(config) {
  if (config.access === "window") return config;
  if (config.access === "agent" && config.window) {
    return { ...config.window, access: "agent", profilePath: config.profilePath, permissions: config.permissions };
  }
}

async function unchanged(config) {
  try {
    const profile = await readPolicy(config.profilePath);
    const current = config.computer ? profile : windowSection(profile);
    return !!current && policy(current) === policy(config);
  } catch {
    return false;
  }
}

export async function shareWindow(file, pid) {
  const config = windowSection(await readPolicy(file));
  if (process.platform !== "win32" || !config) {
    throw new Error("Для share-window нужны Windows и настройки window.");
  }
  return share(config, String(pid), { executable: config.executable, mode: config.mode, controls: config.controls });
}

export async function shareDesktop(file, pids) {
  const config = await readPolicy(file);
  if (process.platform !== "win32" || !config.computer || config.access !== "agent") {
    throw new Error("Для share-desktop нужен профиль agent с разделом computer на Windows.");
  }
  if ((config.computer.mode === "interact") !== !!pids.length || pids.length > 8 ||
      pids.some(id => !/^[1-9]\d{0,9}$/.test(id) || Number(id) > 2147483647)) {
    throw new Error("Для interact укажите от одного до восьми --pid, для view не указывайте PID.");
  }
  return share(config, "desktop", { ...config.computer, pids: [...new Set(pids.map(Number))] });
}

async function share(config, target, settings) {
  const desktop = target === "desktop";
  const lock = "tunnel-remote-" + (desktop ? "desktop-" : "window-") + hash(config.profilePath.toLowerCase());
  return withLocalLock(lock, "Этот профиль уже используется.", async () => {
    const host = isSea() ? join(dirname(process.execPath), "runtime/window-host.exe")
      : fileURLToPath(new URL("../.local/runtime/window-host.exe", import.meta.url));
    const pipe = "TunnelRemote-" + randomBytes(24).toString("hex");
    const child = spawn(host, [target, pipe], { stdio: ["pipe", "pipe", "inherit"], windowsHide: !desktop });
    const lines = createInterface({ input: child.stdout });
    let revoked = false;
    const stop = () => {
      revoked = true;
      child.kill();
    };
    const temp = marker(config) + "." + pipe + (desktop ? ".desktop-session" : ".window-session");
    let published = false;
    let monitor;
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    child.stdin.on("error", () => {});
    try {
      await once(child, "spawn");
      const closed = once(child, "close");
      child.stdin.write(JSON.stringify(settings) + "\n");
      const timer = AbortSignal.timeout(desktop ? 60000 : 15000);
      const ready = await Promise.race([
        once(lines, "line", { signal: timer }).then(([line]) => line),
        closed.then(() => null),
      ]);
      if (ready !== "READY" || !await unchanged(config)) throw new Error("Проверьте PID, профиль и согласие в текущем сеансе.");
      await writeFile(temp, JSON.stringify({ pipe, policy: policy(config) }), { flag: "wx", mode: 0o600 });
      await rename(temp, marker(config));
      published = true;
      monitor = setInterval(async () => {
        if (!await unchanged(config)) stop();
      }, 500);
      process.stdin.once("data", stop);
      console.log((desktop ? "Основной экран доступен" : "Окно доступно. PID " + target) +
        ", " + settings.mode + ". Enter или Ctrl+C отзывает доступ.");
      const [code] = await closed;
      if (code && !revoked) throw new Error("Показ прерван.");
    } finally {
      clearInterval(monitor);
      process.stdin.off("data", stop);
      process.stdin.pause();
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      lines.close();
      child.stdin.destroy();
      if (child.exitCode === null) child.kill();
      await rm(published ? marker(config) : temp, { force: true });
    }
  });
}

function request(pipe, command, signal, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: "\\\\.\\pipe\\" + pipe, signal });
    const fail = () => socket.destroy(new Error("Window unavailable"));
    socket.setTimeout(8000, fail);
    socket.once("error", reject);
    socket.once("connect", () => socket.write(command + "\n"));
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk;
      if (buffer.length > limit) return fail();
      if (!buffer.includes("\n")) return;
      try {
        const reply = JSON.parse(buffer);
        if (!reply.ok) {
          const error = new Error("Operation rejected");
          if (reply.reason === "changed") error.code = "ERR_WINDOW_CHANGED";
          else if (reply.reason === "revision") error.code = "ERR_WINDOW_STALE";
          else if (reply.reason === "unavailable") error.code = "ERR_CONTROL_UNAVAILABLE";
          else error.code = "ERR_WINDOW_AUTOMATION";
          throw error;
        }
        resolve(reply);
      } catch (error) {
        reject(error);
      } finally {
        socket.destroy();
      }
    });
    socket.once("close", () => reject(new Error("Window closed")));
  });
}

async function grantedPipe(config) {
  try {
    const grant = JSON.parse(await readFile(marker(config), "utf8"));
    if (/^TunnelRemote-[a-f0-9]{48}$/.test(grant.pipe) && grant.policy === policy(config)) return grant.pipe;
  } catch {
    // Sharing may have stopped while the profile was being read.
  }
  return null;
}

export async function registerComputer(profile, tool) {
  const pipe = await grantedPipe(profile);
  if (!pipe) return null;
  const current = async () => await grantedPipe(profile) === pipe;
  computerTools(profile.computer, tool, async (command, signal) => {
    if (!await unchanged(profile) || !await current()) throw new Error("Desktop revoked");
    signal.throwIfAborted();
    return request(pipe, Buffer.from(JSON.stringify(command)).toString("base64"), signal, 9 * 1024 * 1024);
  });
  return current;
}

export async function registerWindow(profile, tool) {
  // Pin a connection to one local grant. Re-sharing never reactivates an old client.
  const config = windowSection(profile);
  const pipe = await grantedPipe(config);
  if (!pipe) {
    if (profile.access === "agent") return null;
    throw new Error("Для этого профиля запустите share-window в сеансе владельца окна.");
  }
  const isCurrent = async () => await grantedPipe(config) === pipe;
  let revoked = false;
  const call = async (line, signal) => {
    if (revoked || !await unchanged(config) || !await isCurrent()) {
      revoked = true;
      throw new Error("Window profile changed");
    }
    return request(pipe, line, signal);
  };
  tool("window_snapshot", "Read the controls shared by the host and get a single-use revision.", {}, true,
    (_, signal) => call("snapshot", signal));
  if (config.mode !== "interact") return isCurrent;
  for (const action of ["fill", "invoke"]) {
    const ids = config.controls.filter(c => c.action === action).map(c => c.id);
    if (!ids.length) continue;
    const schema = { id: z.enum(ids), revision: z.string().regex(/^[a-f0-9]{32}$/) };
    if (action === "fill") schema.text = z.string().max(1024).regex(/^[^\x00-\x1f\x7f]*$/);
    const description = action === "fill" ? "Replace text in a shared field." : "Invoke a shared button.";
    tool("window_" + action, description + " Use a new snapshot before each action.", schema, false,
      ({ id, revision, text }, signal) => {
        const payload = text === undefined ? "" : " " + Buffer.from(text).toString("base64");
        return call(action + " " + id + " " + revision + payload, signal);
      });
  }
  return isCurrent;
}
