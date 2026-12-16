import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { access, lstat, mkdir, open, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";

const CHUNK_CHARS = 30000;
const FILE_CHUNK_BYTES = 24576;

async function exists(p) {
  try { await access(p); return true; } catch { return false; }
}

async function pickUniqueName(dir, name) {
  if (!await exists(join(dir, name))) return name;
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let n = 1; n < 1000; n++) {
    const candidate = `${stem} (${n})${ext}`;
    if (!await exists(join(dir, candidate))) return candidate;
  }
  return `${stem} (${Date.now()})${ext}`;
}

async function walkPaths(topPaths) {
  const entries = [];
  const roots = [];
  let totalBytes = 0;
  let fileCount = 0;

  async function visit(absPath, relPath) {
    let info;
    try { info = await lstat(absPath); } catch { return; }
    if (info.isSymbolicLink()) return;
    if (info.isDirectory()) {
      entries.push({ rel: relPath, abs: absPath, dir: true, size: 0 });
      let children;
      try { children = await readdir(absPath); } catch { return; }
      for (const child of children) {
        await visit(join(absPath, child), relPath + "/" + child);
      }
    } else if (info.isFile()) {
      entries.push({ rel: relPath, abs: absPath, dir: false, size: info.size });
      totalBytes += info.size;
      fileCount++;
    }
  }

  for (const raw of topPaths) {
    const abs = resolve(raw);
    const name = basename(abs);
    if (!name) continue;
    roots.push(name);
    await visit(abs, name);
  }
  return { entries, roots, totalBytes, fileCount };
}

async function sendBatch({ id, paths, target, cut, autoPaste, send, writableLength, isClosed, onProgress }) {
  const { entries, roots, totalBytes, fileCount } = await walkPaths(paths);
  if (!entries.length) return false;
  send({
    op: "fx_start", id, target, cut: !!cut, autoPaste: !!autoPaste,
    roots, sourcePaths: paths, totalBytes, fileCount,
  });
  let sentBytes = 0;
  let lastReport = 0;
  const buf = Buffer.allocUnsafe(FILE_CHUNK_BYTES);

  for (const entry of entries) {
    if (isClosed()) return false;
    if (entry.dir) {
      send({ op: "fx_mkdir", id, rel: entry.rel });
      continue;
    }
    let fh;
    try { fh = await open(entry.abs, "r"); } catch { continue; }
    send({ op: "fx_open", id, rel: entry.rel, size: entry.size });
    try {
      let offset = 0;
      for (;;) {
        if (isClosed()) return false;
        while (!isClosed() && writableLength() > 256 * 1024) await delay(25);
        if (isClosed()) return false;
        const { bytesRead } = await fh.read(buf, 0, FILE_CHUNK_BYTES, offset);
        if (!bytesRead) break;
        offset += bytesRead;
        sentBytes += bytesRead;
        send({ op: "fx_data", id, d: buf.subarray(0, bytesRead).toString("base64") });
        const now = Date.now();
        if (onProgress && now - lastReport >= 150) {
          lastReport = now;
          onProgress(sentBytes, totalBytes, entry.rel);
        }
      }
    } finally {
      await fh.close();
    }
    send({ op: "fx_close", id });
  }
  if (onProgress) onProgress(totalBytes, totalBytes, "");
  send({ op: "fx_done", id });
  return true;
}

class BatchReceiver {
  constructor({ onProgress, onComplete, onError }) {
    this.onProgress = onProgress;
    this.onComplete = onComplete;
    this.onError = onError;
    this.active = null;
    this.chain = Promise.resolve();
    this.tempDirs = [];
  }

  enqueue(packet) {
    this.chain = this.chain.then(() => this.handle(packet)).catch(err => {
      this.onError?.(err);
    });
  }

  mapRel(rel) {
    const parts = rel.split("/").filter(p => p && p !== "." && p !== "..");
    if (!parts.length) throw new Error("Invalid relative path");
    parts[0] = this.active.rootMap.get(parts[0]) || parts[0];
    return join(this.active.destRoot, ...parts);
  }

  async handle(packet) {
    if (packet.op === "fx_start") {
      if (this.active?.fh) await this.active.fh.close().catch(() => {});
      const isDesktop = packet.target === "desktop";
      const destRoot = isDesktop
        ? join(homedir(), "Desktop")
        : join(tmpdir(), "TunnelRemote-Clip", packet.id);
      await mkdir(destRoot, { recursive: true });
      if (!isDesktop) this.tempDirs.push(destRoot);
      const rootMap = new Map();
      for (const root of (packet.roots || [])) {
        rootMap.set(root, isDesktop ? await pickUniqueName(destRoot, root) : root);
      }
      this.active = {
        id: packet.id,
        target: packet.target,
        cut: !!packet.cut,
        autoPaste: !!packet.autoPaste,
        roots: packet.roots || [],
        sourcePaths: packet.sourcePaths || [],
        totalBytes: packet.totalBytes || 0,
        fileCount: packet.fileCount || 0,
        receivedBytes: 0,
        lastReport: 0,
        destRoot,
        rootMap,
        fh: null,
        currentRel: "",
      };
      return;
    }
    if (!this.active || packet.id !== this.active.id) return;
    if (packet.op === "fx_mkdir") {
      await mkdir(this.mapRel(packet.rel), { recursive: true });
      return;
    }
    if (packet.op === "fx_open") {
      if (this.active.fh) await this.active.fh.close().catch(() => {});
      const full = this.mapRel(packet.rel);
      await mkdir(dirname(full), { recursive: true });
      this.active.fh = await open(full, "w");
      this.active.currentRel = packet.rel;
      return;
    }
    if (packet.op === "fx_data") {
      if (!this.active.fh || typeof packet.d !== "string") return;
      const chunk = Buffer.from(packet.d, "base64");
      await this.active.fh.write(chunk);
      this.active.receivedBytes += chunk.length;
      const now = Date.now();
      if (this.onProgress && now - this.active.lastReport >= 150) {
        this.active.lastReport = now;
        this.onProgress(this.active.receivedBytes, this.active.totalBytes, this.active.currentRel);
      }
      return;
    }
    if (packet.op === "fx_close") {
      if (this.active.fh) {
        await this.active.fh.close();
        this.active.fh = null;
      }
      return;
    }
    if (packet.op === "fx_done") {
      if (this.active.fh) {
        await this.active.fh.close().catch(() => {});
        this.active.fh = null;
      }
      const done = this.active;
      this.active = null;
      const stagedPaths = done.roots.map(r => join(done.destRoot, done.rootMap.get(r) || r));
      await this.onComplete?.({ ...done, stagedPaths });
    }
  }

  async cleanup() {
    if (this.active?.fh) await this.active.fh.close().catch(() => {});
    this.active = null;
    for (const dir of this.tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    this.tempDirs = [];
  }
}

function formatProgress(prefix, done, total) {
  const pct = total > 0 ? Math.min(100, Math.round((done * 100) / total)) : 100;
  return `${prefix} ${pct}%`;
}

export class RemoteDesktopHost {
  constructor({ helper, send, writableLength }) {
    this.helper = helper;
    this.send = send;
    this.writableLength = writableLength;
    this.streaming = false;
    this.closed = false;
    this.frameId = 0;
    this.ackedId = 0;
    this.ackWaiter = null;
    this.opts = { maxWidth: 1280, maxHeight: 720, quality: 65, fps: 12 };
    this.loopPromise = null;
    this.sendingFiles = false;
    this.receiver = new BatchReceiver({
      onProgress: (done, total) => {
        if (!this.closed) this.send({ op: "fx_status", text: formatProgress("Приём на удалённый ПК:", done, total) });
      },
      onComplete: async info => {
        if (this.closed) return;
        if (info.target === "desktop") {
          const n = info.roots.length;
          this.send({ op: "fx_status", id: info.id, done: true, cut: false, text: `Передано на рабочий стол: ${n}` });
        } else if (info.target === "clipboard") {
          await this.helper.call({ action: "clipboard_set_files", paths: info.stagedPaths, cut: false }).catch(() => {});
          if (info.autoPaste) {
            await delay(80);
            await this.helper.call({ action: "key", key: "Ctrl+V" }).catch(() => {});
          }
          this.send({
            op: "fx_status", id: info.id, done: true, cut: info.cut,
            text: info.autoPaste ? `Вставлено на удалённый ПК: ${info.roots.length}` : `Файлы в буфере удалённого ПК: ${info.roots.length}`,
          });
        }
      },
      onError: () => {
        if (!this.closed) this.send({ op: "fx_status", text: "Ошибка передачи файлов" });
      },
    });
  }

  incoming(packet) {
    if (this.closed || !packet || typeof packet !== "object") return;
    if (packet.op?.startsWith("fx_")) {
      this.receiver.enqueue(packet);
      return;
    }
    if (packet.op === "clip_cut_commit" && Array.isArray(packet.paths)) {
      void Promise.all(packet.paths.map(p => rm(resolve(String(p)), { recursive: true, force: true }).catch(() => {})))
        .then(() => {
          if (!this.closed) this.send({ op: "fx_status", text: "Вырезанные файлы перемещены с удалённого ПК" });
        });
      return;
    }
    if (packet.op === "start") {
      this.opts = {
        maxWidth: clamp(packet.maxWidth, 320, 1920, 1280),
        maxHeight: clamp(packet.maxHeight, 240, 1080, 720),
        quality: clamp(packet.quality, 20, 90, 65),
        fps: clamp(packet.fps, 1, 20, 12),
      };
      if (!this.streaming) {
        this.streaming = true;
        this.loopPromise = this.loop().catch(() => {});
      }
      return;
    }
    if (packet.op === "stop") {
      this.streaming = false;
      this.wakeAck();
      return;
    }
    if (packet.op === "ack") {
      if (typeof packet.id === "number" && packet.id > this.ackedId) {
        this.ackedId = packet.id;
        this.wakeAck();
      }
      return;
    }
    if (packet.op === "clipboard_get") {
      void this.pullClipboard(true);
      return;
    }
    if (packet.op === "input" && packet.cmd && typeof packet.cmd === "object") {
      void this.helper.call(packet.cmd).catch(() => {});
    }
  }

  async pullClipboard(explicit = false) {
    if (this.closed) return;
    try {
      const res = await this.helper.call({ action: "clipboard_get" });
      if (this.closed) return;
      if (res.kind === "files" && Array.isArray(res.paths) && res.paths.length) {
        if (this.sendingFiles) return;
        this.sendingFiles = true;
        try {
          this.send({ op: "fx_status", text: "Подготовка файлов с удалённого ПК…" });
          const id = randomBytes(8).toString("hex");
          const ok = await sendBatch({
            id, paths: res.paths, target: "clipboard", cut: !!res.cut, autoPaste: false,
            send: p => this.send(p),
            writableLength: this.writableLength,
            isClosed: () => this.closed,
          });
          if (!ok && !this.closed) this.send({ op: "fx_status", text: "Не удалось прочитать выбранные файлы/папки" });
        } finally {
          this.sendingFiles = false;
        }
        return;
      }
      if (explicit || (typeof res.text === "string" && res.text.length > 0)) {
        this.send({ op: "clipboard", text: res.text ?? "" });
      }
    } catch {
      if (explicit && !this.closed) this.send({ op: "fx_status", text: "Не удалось получить буфер удалённого ПК" });
    }
  }

  wakeAck() {
    if (this.ackWaiter) {
      const resolve = this.ackWaiter;
      this.ackWaiter = null;
      resolve();
    }
  }

  waitAck(expectedId, timeoutMs) {
    if (this.ackedId >= expectedId || !this.streaming || this.closed) return Promise.resolve();
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        if (this.ackWaiter === done) this.ackWaiter = null;
        resolve();
      }, timeoutMs);
      const done = () => { clearTimeout(timer); resolve(); };
      this.ackWaiter = done;
    });
  }

  async loop() {
    while (this.streaming && !this.closed) {
      const started = Date.now();
      while (this.streaming && !this.closed && this.writableLength() > 256 * 1024) {
        await delay(30);
      }
      if (!this.streaming || this.closed) break;
      try {
        const { maxWidth, maxHeight, quality } = this.opts;
        const shot = await this.helper.call({
          action: "screenshot", format: "jpeg", quality, maxWidth, maxHeight,
        });
        if (!this.streaming || this.closed) break;
        if (shot.clipChanged && !this.sendingFiles) {
          void this.pullClipboard(false);
        }
        const id = ++this.frameId;
        const data = shot.data || "";
        const total = Math.max(1, Math.ceil(data.length / CHUNK_CHARS));
        for (let i = 0; i < total; i++) {
          if (!this.streaming || this.closed) break;
          const slice = data.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS);
          const pkt = i === 0
            ? { op: "frame", id, i, n: total, w: shot.width, h: shot.height, sw: shot.screenWidth, sh: shot.screenHeight, d: slice }
            : { op: "frame", id, i, n: total, d: slice };
          this.send(pkt);
        }
        await this.waitAck(id, 1500);
      } catch {
        await delay(250);
      }
      const minInterval = Math.floor(1000 / this.opts.fps);
      const elapsed = Date.now() - started;
      if (elapsed < minInterval && this.streaming && !this.closed) {
        await delay(minInterval - elapsed);
      }
    }
  }

  close() {
    this.closed = true;
    this.streaming = false;
    this.wakeAck();
    void this.receiver.cleanup();
  }
}

export class RemoteDesktopClient {
  constructor({ send, writableLength = () => 0 }) {
    this.send = send;
    this.writableLength = writableLength;
    this.closed = false;
    this.token = randomBytes(24).toString("hex");
    this.tokenBuf = Buffer.from(this.token, "utf8");
    this.server = null;
    this.port = 0;
    this.socket = null;
    this.assembly = null;
    this.pushing = false;
    this.pendingLocalCuts = new Map();
    this.cutWatchers = new Set();
    this.receiver = new BatchReceiver({
      onProgress: (done, total) => {
        this.writeEvent({ op: "fx_status", text: formatProgress("Загрузка файлов из буфера:", done, total) });
      },
      onComplete: async info => {
        if (this.closed) return;
        this.writeEvent({
          op: "clipboard_files",
          paths: info.stagedPaths,
          cut: info.cut,
          count: info.roots.length,
        });
        if (info.cut && info.sourcePaths.length) {
          this.watchCutCompletion(info.stagedPaths, info.sourcePaths);
        }
      },
      onError: () => {
        this.writeEvent({ op: "fx_status", text: "Ошибка загрузки файлов с удалённого ПК" });
      },
    });
  }

  watchCutCompletion(stagedPaths, remotePaths) {
    const timer = setInterval(async () => {
      if (this.closed) { clearInterval(timer); this.cutWatchers.delete(timer); return; }
      let remaining = 0;
      for (const p of stagedPaths) {
        if (await exists(p)) remaining++;
      }
      if (remaining === 0) {
        clearInterval(timer);
        this.cutWatchers.delete(timer);
        this.send({ op: "clip_cut_commit", paths: remotePaths });
      }
    }, 500);
    timer.unref();
    this.cutWatchers.add(timer);
  }

  async start() {
    if (this.server) return { port: this.port, token: this.token };
    this.server = createServer(socket => this.onSocket(socket));
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    this.port = this.server.address().port;
    return { port: this.port, token: this.token };
  }

  onSocket(socket) {
    socket.setNoDelay(true);
    socket.on("error", () => socket.destroy());
    let authed = false;
    let buf = "";
    const authTimer = setTimeout(() => { if (!authed) socket.destroy(); }, 5000);
    socket.on("data", chunk => {
      buf += chunk.toString("utf8");
      if (buf.length > 512 * 1024) return socket.destroy();
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (!authed) {
          clearTimeout(authTimer);
          const candidate = Buffer.from(line, "utf8");
          if (candidate.length !== this.tokenBuf.length || !timingSafeEqual(candidate, this.tokenBuf)) {
            return socket.destroy();
          }
          authed = true;
          if (this.socket && this.socket !== socket) this.socket.destroy();
          this.socket = socket;
          socket.once("close", () => {
            if (this.socket === socket) {
              this.socket = null;
              if (!this.closed) this.send({ op: "stop" });
            }
          });
          continue;
        }
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (this.closed) continue;
          if (msg.op === "push_files" && Array.isArray(msg.paths) && msg.paths.length) {
            void this.pushFiles(msg);
          } else {
            this.send(msg);
          }
        } catch {}
      }
    });
    socket.once("close", () => clearTimeout(authTimer));
  }

  async pushFiles({ paths, target = "desktop", cut = false, autoPaste = false }) {
    if (this.pushing || this.closed) {
      this.writeEvent({ op: "fx_status", text: "Дождитесь окончания текущей передачи файлов" });
      return;
    }
    this.pushing = true;
    const id = randomBytes(8).toString("hex");
    if (cut && autoPaste) this.pendingLocalCuts.set(id, paths);
    try {
      this.writeEvent({ op: "fx_status", text: "Подготовка передачи файлов…" });
      await sendBatch({
        id, paths, target, cut, autoPaste,
        send: p => this.send(p),
        writableLength: this.writableLength,
        isClosed: () => this.closed,
        onProgress: (done, total) => {
          this.writeEvent({ op: "fx_status", text: formatProgress("Отправка файлов:", done, total) });
        },
      });
    } catch {
      this.pendingLocalCuts.delete(id);
      this.writeEvent({ op: "fx_status", text: "Не удалось передать файлы" });
    } finally {
      this.pushing = false;
    }
  }

  writeLocal(type, payload) {
    if (!this.socket || this.socket.destroyed || this.socket.writableLength > 4 * 1024 * 1024) return;
    const header = Buffer.allocUnsafe(5);
    header[0] = type;
    header.writeUInt32BE(payload.length, 1);
    this.socket.write(header);
    this.socket.write(payload);
  }

  writeEvent(obj) {
    this.writeLocal(2, Buffer.from(JSON.stringify(obj), "utf8"));
  }

  incoming(packet) {
    if (this.closed || !packet || typeof packet !== "object") return;
    if (packet.op?.startsWith("fx_")) {
      if (packet.op === "fx_status") {
        if (packet.done && packet.cut && packet.id && this.pendingLocalCuts.has(packet.id)) {
          const toDelete = this.pendingLocalCuts.get(packet.id);
          this.pendingLocalCuts.delete(packet.id);
          void Promise.all(toDelete.map(p => rm(resolve(String(p)), { recursive: true, force: true }).catch(() => {})));
        }
        this.writeEvent({ op: "fx_status", text: packet.text ?? "" });
        return;
      }
      this.receiver.enqueue(packet);
      return;
    }
    if (packet.op === "clipboard") {
      this.writeEvent({ op: "clipboard", text: packet.text ?? "" });
      return;
    }
    if (packet.op === "frame") {
      const { id, i, n, d } = packet;
      if (!Number.isInteger(id) || !Number.isInteger(i) || !Number.isInteger(n) || n < 1 || n > 128 || typeof d !== "string") return;
      if (i === 0) {
        this.assembly = { id, n, w: packet.w || 0, h: packet.h || 0, sw: packet.sw || 0, sh: packet.sh || 0, parts: new Array(n), count: 0 };
      }
      if (!this.assembly || this.assembly.id !== id || i < 0 || i >= this.assembly.n) return;
      if (this.assembly.parts[i] === undefined) {
        this.assembly.parts[i] = d;
        this.assembly.count++;
      }
      if (this.assembly.count === this.assembly.n) {
        const frame = this.assembly;
        this.assembly = null;
        this.send({ op: "ack", id: frame.id });
        const jpeg = Buffer.from(frame.parts.join(""), "base64");
        const payload = Buffer.allocUnsafe(8 + jpeg.length);
        payload.writeUInt16BE(frame.w, 0);
        payload.writeUInt16BE(frame.h, 2);
        payload.writeUInt16BE(frame.sw, 4);
        payload.writeUInt16BE(frame.sh, 6);
        jpeg.copy(payload, 8);
        this.writeLocal(1, payload);
      }
    }
  }

  close() {
    this.closed = true;
    for (const timer of this.cutWatchers) clearInterval(timer);
    this.cutWatchers.clear();
    this.pendingLocalCuts.clear();
    this.socket?.destroy();
    this.socket = null;
    this.server?.close();
    this.server = null;
    void this.receiver.cleanup();
  }
}

function clamp(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
