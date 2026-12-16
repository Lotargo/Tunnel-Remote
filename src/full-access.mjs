import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, open, opendir, rename, rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const MAX_OUTPUT = 512 * 1024;
const MAX_READ = 8 * 1024 * 1024;
const DEFAULT_READ = 1024 * 1024;

function desktopCallOnce(pipe, command, signal, limit = 16 * 1024 * 1024) {
  return new Promise((resolvePromise, reject) => {
    const socket = createConnection({ path: "\\\\.\\pipe\\" + pipe, signal });
    const fail = () => socket.destroy(new Error("Desktop helper unavailable"));
    socket.setTimeout(15000, fail);
    socket.once("error", reject);
    const payload = Buffer.from(JSON.stringify(command)).toString("base64");
    socket.once("connect", () => socket.write(payload + "\n"));
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk;
      if (buffer.length > limit) return fail();
      const idx = buffer.indexOf("\n");
      if (idx === -1) return;
      try {
        const reply = JSON.parse(buffer.slice(0, idx));
        if (!reply.ok) throw new Error(reply.error || "Desktop operation failed");
        resolvePromise(reply);
      } catch (error) {
        reject(error);
      } finally {
        socket.destroy();
      }
    });
    socket.once("close", () => reject(new Error("Desktop helper closed")));
  });
}

export async function desktopCall(pipe, command, signal, limit = 16 * 1024 * 1024) {
  for (let attempt = 0; attempt < 40; attempt++) {
    signal?.throwIfAborted();
    try {
      return await desktopCallOnce(pipe, command, signal, limit);
    } catch (error) {
      const busy = error?.code === "ENOENT" || error?.code === "EBUSY" || error?.code === "EPIPE";
      if (!busy || attempt === 39) throw error;
      await new Promise(r => setTimeout(r, 20));
    }
  }
}

export async function startFullDesktop() {
  if (process.platform !== "win32") return null;
  const host = isSea() ? join(dirname(process.execPath), "runtime/window-host.exe")
    : fileURLToPath(new URL("../.local/runtime/window-host.exe", import.meta.url));
  const pipe = "TunnelRemoteFull-" + randomBytes(24).toString("hex");
  const child = spawn(host, ["full-desktop", pipe], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const lines = createInterface({ input: child.stdout });
  child.stdin.on("error", () => {});
  const closed = once(child, "close");
  try {
    await once(child, "spawn");
    const ready = await Promise.race([
      once(lines, "line", { signal: AbortSignal.timeout(10000) }).then(([line]) => line),
      closed.then(() => null),
    ]);
    if (ready !== "READY") throw new Error("FullDesktopHost failed to start");
  } catch (error) {
    lines.close();
    child.kill();
    throw error;
  }
  const highQueue = [];
  const lowQueue = [];
  let draining = false;
  let closedHelper = false;
  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (!closedHelper && (highQueue.length || lowQueue.length)) {
        const job = highQueue.length ? highQueue.shift() : lowQueue.shift();
        try {
          job.resolve(await desktopCall(pipe, job.command, job.signal));
        } catch (error) {
          job.reject(error);
        }
      }
    } finally {
      draining = false;
    }
  }
  return {
    pipe,
    call: (command, signal) => new Promise((resolvePromise, reject) => {
      if (closedHelper) return reject(new Error("Desktop helper closed"));
      const q = command?.action === "screenshot" ? lowQueue : highQueue;
      q.push({ command, signal, resolve: resolvePromise, reject });
      void drain();
    }),
    close() {
      closedHelper = true;
      for (const job of [...highQueue, ...lowQueue]) job.reject(new Error("Desktop helper closed"));
      highQueue.length = 0;
      lowQueue.length = 0;
      lines.close();
      try { child.stdin.end(); } catch {}
      if (child.exitCode === null) child.kill();
    },
  };
}

function execCommand({ command, cwd, shell, timeoutMs = 60000 }, signal) {
  return new Promise((resolvePromise, reject) => {
    const win = process.platform === "win32";
    const chosen = shell || (win ? "powershell" : "sh");
    let file, args;
    if (win && chosen === "powershell") {
      file = "powershell.exe";
      const prefix = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; ";
      args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", prefix + command];
    } else if (win && chosen === "cmd") {
      file = process.env.ComSpec || "cmd.exe";
      args = ["/d", "/s", "/c", "chcp 65001>nul && " + command];
    } else {
      file = "/bin/sh";
      args = ["-c", command];
    }
    const child = spawn(file, args, {
      cwd: cwd ? resolve(cwd) : undefined,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "", stdoutTruncated = false, stderrTruncated = false, timedOut = false;
    const killTree = () => {
      if (child.exitCode !== null) return;
      if (win && child.pid) {
        spawn("taskkill.exe", ["/T", "/F", "/PID", String(child.pid)], { windowsHide: true, stdio: "ignore" });
      } else {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => { timedOut = true; killTree(); }, timeoutMs);
    const onAbort = () => killTree();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", chunk => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk.toString("utf8");
      else stdoutTruncated = true;
    });
    child.stderr.on("data", chunk => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk.toString("utf8");
      else stderrTruncated = true;
    });
    child.once("error", error => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.once("close", exitCode => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise({
        exitCode: exitCode ?? -1,
        stdout: stdout.slice(0, MAX_OUTPUT),
        stderr: stderr.slice(0, MAX_OUTPUT),
        stdoutTruncated,
        stderrTruncated,
        timedOut,
      });
    });
  });
}

async function listDrives() {
  const drives = [];
  if (process.platform === "win32") {
    for (let c = 65; c <= 90; c++) {
      const root = String.fromCharCode(c) + ":\\";
      try { await access(root); drives.push(root); } catch {}
    }
  } else {
    drives.push("/");
  }
  return {
    platform: process.platform,
    drives,
    home: homedir(),
    desktop: join(homedir(), "Desktop"),
    cwd: process.cwd(),
  };
}

async function listDir(target, limit = 500) {
  const dir = resolve(target);
  const entries = [];
  let truncated = false;
  for await (const item of await opendir(dir)) {
    if (entries.length >= limit) { truncated = true; break; }
    let size = 0, modified = 0;
    try {
      const info = await stat(join(dir, item.name));
      size = info.isDirectory() ? 0 : info.size;
      modified = Math.floor(info.mtimeMs);
    } catch {}
    entries.push({
      name: item.name,
      type: item.isDirectory() ? "directory" : item.isSymbolicLink() ? "symlink" : "file",
      size,
      modified,
    });
  }
  return { path: dir, entries, truncated };
}

async function readAnyFile({ path: target, encoding = "utf8", offset = 0, maxBytes = DEFAULT_READ }) {
  const filePath = resolve(target);
  const fh = await open(filePath, "r");
  try {
    const info = await fh.stat();
    const toRead = Math.min(maxBytes, Math.max(0, info.size - offset));
    const buffer = Buffer.allocUnsafe(toRead);
    let read = 0;
    while (read < toRead) {
      const { bytesRead } = await fh.read(buffer, read, toRead - read, offset + read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    const slice = buffer.subarray(0, read);
    return {
      path: filePath,
      size: info.size,
      offset,
      bytesRead: read,
      eof: offset + read >= info.size,
      encoding,
      content: encoding === "base64" ? slice.toString("base64") : slice.toString("utf8"),
    };
  } finally {
    await fh.close();
  }
}

async function writeAnyFile({ path: target, content, encoding = "utf8", append = false }) {
  const filePath = resolve(target);
  await mkdir(dirname(filePath), { recursive: true });
  const data = encoding === "base64" ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");
  const fh = await open(filePath, append ? "a" : "w");
  try {
    await fh.writeFile(data);
    return { path: filePath, written: data.length };
  } finally {
    await fh.close();
  }
}

export async function registerFullAccess(tool) {
  let ownedHelper = null;
  let pipe = process.env.TR_FULL_DESKTOP_PIPE || null;
  if (!pipe && process.platform === "win32") {
    try {
      ownedHelper = await startFullDesktop();
      pipe = ownedHelper?.pipe ?? null;
    } catch {
      pipe = null;
    }
  }

  if (pipe) {
    const call = (command, signal) => desktopCall(pipe, command, signal);
    const coord = z.number().int().min(0).max(16384);
    const refDims = { refWidth: z.number().int().positive().max(16384).optional(), refHeight: z.number().int().positive().max(16384).optional() };

    tool("computer_screenshot", "Capture the host primary screen as PNG. Returns pixel dimensions and image.", {
      maxWidth: z.number().int().min(160).max(3840).optional(),
      maxHeight: z.number().int().min(120).max(2160).optional(),
    }, true, async ({ maxWidth, maxHeight }, signal) => {
      const res = await call({ action: "screenshot", format: "png", maxWidth, maxHeight }, signal);
      return { width: res.width, height: res.height, screenWidth: res.screenWidth, screenHeight: res.screenHeight, png: res.data };
    });

    tool("computer_move", "Move the host mouse pointer to (x, y) in screenshot coordinates.", {
      x: coord, y: coord, ...refDims,
    }, false, async (args, signal) => {
      await call({ action: "move", ...args }, signal);
      return { ok: true };
    });

    tool("computer_click", "Click the mouse on the host screen at (x, y).", {
      x: coord, y: coord, button: z.enum(["left", "right", "middle", "double"]).default("left"), ...refDims,
    }, false, async (args, signal) => {
      await call({ action: "click", ...args }, signal);
      return { ok: true };
    });

    tool("computer_scroll", "Scroll the mouse wheel at (x, y). Positive ticks scroll up.", {
      x: coord, y: coord, ticks: z.number().int().min(-30).max(30).refine(n => n !== 0),
      horizontal: z.boolean().optional(), ...refDims,
    }, false, async (args, signal) => {
      await call({ action: "scroll", ...args }, signal);
      return { ok: true };
    });

    tool("computer_drag", "Drag with the mouse from (x, y) to (toX, toY).", {
      x: coord, y: coord, toX: coord, toY: coord, button: z.enum(["left", "right"]).default("left"), ...refDims,
    }, false, async (args, signal) => {
      await call({ action: "drag", ...args }, signal);
      return { ok: true };
    });

    tool("computer_type", "Type arbitrary Unicode text (including Russian, English, newlines, tabs) on the host.", {
      text: z.string().min(1).max(32768),
    }, false, async ({ text }, signal) => {
      await call({ action: "type", text }, signal);
      return { ok: true };
    });

    tool("computer_key", "Send any key or hotkey combination on the host (e.g. Enter, Tab, Win, Alt+Tab, Ctrl+C, Ctrl+V, Ctrl+Shift+Esc, Win+R, F5).", {
      key: z.string().min(1).max(64),
    }, false, async ({ key }, signal) => {
      await call({ action: "key", key }, signal);
      return { ok: true };
    });

    tool("clipboard_read", "Read the current text from the host clipboard.", {}, true,
      async (_, signal) => ({ text: (await call({ action: "clipboard_get" }, signal)).text }));

    tool("clipboard_write", "Write text to the host clipboard.", { text: z.string().max(131072) }, false,
      async ({ text }, signal) => { await call({ action: "clipboard_set", text }, signal); return { ok: true }; });
  }

  tool("shell_exec", "Execute a shell command on the host PC (PowerShell, cmd, or sh) and return stdout, stderr, and exitCode.", {
    command: z.string().min(1).max(65536),
    cwd: z.string().max(2048).optional(),
    shell: z.enum(["powershell", "cmd", "sh"]).optional(),
    timeoutMs: z.number().int().min(1000).max(600000).default(60000),
  }, false, (args, signal) => execCommand(args, signal));

  tool("fs_drives", "List available drives and standard directories on the host PC.", {}, true, () => listDrives());

  tool("fs_list", "List files and folders in any directory on the host PC.", {
    path: z.string().min(1).max(2048),
    limit: z.number().int().min(1).max(2000).default(500),
  }, true, ({ path, limit }) => listDir(path, limit));

  tool("fs_read", "Read any file on the host PC (UTF-8 text or base64 binary).", {
    path: z.string().min(1).max(2048),
    encoding: z.enum(["utf8", "base64"]).default("utf8"),
    offset: z.number().int().min(0).default(0),
    maxBytes: z.number().int().min(1).max(MAX_READ).default(DEFAULT_READ),
  }, true, args => readAnyFile(args));

  tool("fs_write", "Write or append to any file on the host PC (creates parent folders automatically).", {
    path: z.string().min(1).max(2048),
    content: z.string().max(MAX_READ),
    encoding: z.enum(["utf8", "base64"]).default("utf8"),
    append: z.boolean().default(false),
  }, false, args => writeAnyFile(args));

  tool("fs_mkdir", "Create a directory on the host PC (recursive).", {
    path: z.string().min(1).max(2048),
  }, false, async ({ path }) => { const dir = resolve(path); await mkdir(dir, { recursive: true }); return { path: dir }; });

  tool("fs_move", "Move or rename a file or folder on the host PC.", {
    from: z.string().min(1).max(2048),
    to: z.string().min(1).max(2048),
  }, false, async ({ from, to }) => {
    const src = resolve(from), dst = resolve(to);
    await rename(src, dst);
    return { from: src, to: dst };
  });

  tool("fs_delete", "Delete a file or directory on the host PC.", {
    path: z.string().min(1).max(2048),
    recursive: z.boolean().default(false),
  }, false, async ({ path, recursive }) => {
    const target = resolve(path);
    await rm(target, { recursive, force: false });
    return { deleted: target };
  });

  return {
    desktop: !!pipe,
    close() {
      ownedHelper?.close();
    },
  };
}
