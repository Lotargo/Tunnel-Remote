import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { getAsset, isSea } from "node:sea";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { WorkspaceGit } from "./agent-workspace-git.mjs";

const assets = {
  "/": ["agent-workspace.html", "text/html; charset=utf-8", true],
  "/workspace.js": ["agent-workspace-ui.js", "text/javascript; charset=utf-8", true],
  "/workspace-shell.js": ["agent-workspace-shell.js", "text/javascript; charset=utf-8", true],
  "/workspace-git.js": ["agent-workspace-git.js", "text/javascript; charset=utf-8", true],
  "/workspace-browser.js": ["agent-workspace-browser.js", "text/javascript; charset=utf-8", true],
  "/workspace.css": ["agent-workspace-ui.css", "text/css; charset=utf-8", true],
  "/fonts/TunnelSans-Regular.ttf": ["fonts/TunnelSans-Regular.ttf", "font/ttf", false],
  "/fonts/TunnelSans-SemiBold.ttf": ["fonts/TunnelSans-SemiBold.ttf", "font/ttf", false],
};
const request = z.strictObject({ type: z.literal("request"), id: z.uuid(), command: z.unknown() });

export class WorkspaceUi {
  constructor({ channel, signal, display, full = false, browser, localControls }) {
    this.localControls = localControls;
    Object.assign(this, { channel, signal, display, full });
    this.token = randomBytes(32).toString("base64url");
    this.pending = new Map();
    this.prompts = new Map();
    this.ready = false;
    this.browser = full && browser;
    this.browser?.on?.("message", msg => {
      if (msg?.kind !== "browser") return;
      for (const socket of this.ws?.clients ?? []) {
        if (socket.view !== msg.view || socket.readyState !== 1) continue;
        if (msg.frame && socket.bufferedAmount > 2 * 1024 * 1024) continue;
        socket.send(JSON.stringify(msg.id ? { type: "response", id: msg.id, error: msg.error, result: msg.result }
          : { type: "browser", ...msg }));
      }
    });
  }
  async start() {
    // Android packages fonts next to the engine. Source checkouts share the native assets.
    const fontBase = process.platform === "android" ? "./" : "../native/";
    const files = Object.fromEntries(await Promise.all(Object.entries(assets).map(async ([route, [name, type, text]]) => {
      const path = name.startsWith("fonts/") ? fontBase + name : name;
      const body = isSea()
        ? (text ? getAsset(name, "utf8") : Buffer.from(getAsset(name)))
        : await readFile(new URL(path, import.meta.url), text ? "utf8" : undefined);
      return [route, { type, body }];
    })));
    this.ws = new WebSocketServer({ noServer: true, maxPayload: 65536 });
    const http = this.http = createServer((req, res) => {
      if (req.method !== "GET" || req.headers.host !== this.host) return res.writeHead(403).end();
      const file = files[req.url];
      if (!file) return res.writeHead(404).end();
      res.writeHead(200, {
        "Content-Type": file.type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src blob:; connect-src ws://${this.host}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      }).end(file.body);
    });
    http.on("upgrade", (req, socket, head) => {
      if (req.headers.host !== this.host || req.headers.origin !== `http://${this.host}` || req.url !== "/ws/" + this.token)
        return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      this.ws.handleUpgrade(req, socket, head, client => this.connect(client));
    });
    http.listen(0, "127.0.0.1"); await once(http, "listening");
    this.host = `127.0.0.1:${http.address().port}`;
    this.signal.addEventListener("abort", () => this.close(), { once: true });
    if (this.signal.aborted) this.close();
    return `http://${this.host}/#${this.token}`;
  }
  connect(socket) {
    const git = this.full ? new WorkspaceGit() : null;
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, this.signal]);
    socket.once("close", () => lifetime.abort());
    socket.view = randomUUID();
    socket.draft = randomUUID();
    socket.chats = new Set();
    socket.send(JSON.stringify({ type: "status", online: this.ready, display: this.display, git: !!git, browser: !!this.browser }));
    for (const message of this.prompts.values()) socket.send(JSON.stringify(message));
    socket.on("message", bytes => {
      let parsed;
      try { parsed = request.parse(JSON.parse(bytes.toString())); } catch { return socket.close(1008); }
      if (this.pending.has(parsed.id)) return socket.close(1008);
      if (!this.ready || this.signal.aborted) return socket.send(JSON.stringify({ type: "response", id: parsed.id, error: "DEVICE_OFFLINE" }));
      if (parsed.command?.action === "mobile") {
        const reply = payload => {
          if (socket.readyState === 1) socket.send(JSON.stringify({ type: "response", id: parsed.id, ...payload }));
        };
        if (!this.localControls) return reply({ error: "Недоступно" });
        void Promise.resolve().then(() => this.localControls(parsed.command, signal))
          .then(result => reply({ result }), () => reply({ error: "Не удалось выполнить действие на телефоне." }));
        return;
      }
      // These controls only go to the local child. The remote MCP stream
      // cannot invoke panel input or subscribe to its live frames.
      if (parsed.command?.action === "browser") {
        const { chat, ...command } = parsed.command;
        const reject = () => {
          if (socket.readyState === 1) socket.send(JSON.stringify({ type: "response", id: parsed.id, error: "Браузер недоступен для этого чата." }));
        };
        if (!this.browser?.connected || (chat != null && !socket.chats.has(chat))) return reject();
        this.browser.send({ kind: "browser", view: socket.view, session: chat ?? socket.draft,
          id: parsed.id, command }, error => { if (error) reject(); });
        return;
      }
      // Only local, authenticated browser requests reach the working PC's Git.
      // No project contents, credentials or Git requests travel over the pair.
      if (parsed.command?.action === "git") {
        const reply = payload => {
          if (socket.readyState === 1) socket.send(JSON.stringify({ type: "response", id: parsed.id, ...payload }));
        };
        if (!git) return reply({ error: "Git доступен только при полном доступе к ПК с проектом." });
        void git.request(parsed.command, signal).then(result => reply({ result }), error => reply({ error: error.message }));
        return;
      }
      this.pending.set(parsed.id, { socket, action: parsed.command?.action });
      if (!this.channel.sendWorkspace(parsed)) {
        this.pending.delete(parsed.id);
        socket.send(JSON.stringify({ type: "response", id: parsed.id, error: "DEVICE_OFFLINE" }));
      }
    });
    socket.once("close", () => {
      for (const [id, target] of this.pending) if (target.socket === socket) this.pending.delete(id);
      if (this.browser?.connected) this.browser.send({ kind: "detach", view: socket.view, draft: socket.draft }, () => {});
    });
    socket.on("error", () => socket.close());
  }
  receive(message) {
    if (message?.type === "ready") { this.ready = true; this.broadcast({ type: "status", online: true }); }
    else if (message?.type === "response") {
      const { socket, action } = this.pending.get(message.id) ?? {}; this.pending.delete(message.id);
      if (socket && !message.error && action === "list" && Array.isArray(message.result))
        socket.chats = new Set(message.result.map(chat => chat.id));
      if (socket && !message.error && action === "new" && z.uuid().safeParse(message.result?.id).success) {
        const session = message.result.id;
        socket.chats.add(session);
        if (this.browser?.connected) this.browser.send({ kind: "adopt", view: socket.view, draft: socket.draft, session }, () => {});
        socket.draft = randomUUID();
      }
      if (socket?.readyState === 1) socket.send(JSON.stringify(message));
    } else if (message?.type === "event") {
      const event = message.event;
      if (event?.type === "approval" || event?.type === "question") this.prompts.set(event.approval ?? event.question, message);
      if (event?.type === "approvalClosed") this.prompts.delete(event.approval);
      this.broadcast(message);
    }
  }
  broadcast(message) {
    for (const client of this.ws?.clients ?? []) if (client.readyState === 1) client.send(JSON.stringify(message));
  }
  close() {
    this.ready = false;
    this.broadcast({ type: "status", online: false });
    this.pending.clear(); this.prompts.clear();
    for (const client of this.ws?.clients ?? []) client.close();
    this.ws?.close(); this.http?.close(); this.http?.closeAllConnections();
  }
}
