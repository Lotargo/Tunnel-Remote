import { randomBytes } from "node:crypto";
import { createServer } from "node:https";
import { WebSocket, WebSocketServer } from "ws";
import { digest, hostPath, offerPath, invitationHostPath, invitationPath, idBytes, maxPending, maxSize } from "./signal-protocol.mjs";

function registry(grants) {
  const hosts = new Map();
  const operators = new Map();
  for (const row of grants.trim().split(/\r?\n/)) {
    if (!/^[a-f0-9]{64} [a-f0-9]{64}$/.test(row)) throw new Error("Проверьте файл разрешений.");
    const [host, operator] = row.split(" ");
    if (host === operator || hosts.has(host) || operators.has(operator) || hosts.has(operator) || operators.has(host)) {
      throw new Error("Повтор разрешения.");
    }
    const pair = { pending: new Map() };
    hosts.set(host, pair);
    operators.set(operator, pair);
  }
  return { hosts, operators };
}

function authorize(req, grants) {
  const match = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(req.headers.authorization ?? "");
  return match && grants.get(digest(match[1]));
}

// A connection is bound to a single registered pair. No SDP, hostnames,
// target ports or SSH bytes are needed to route an encrypted offer.
export function createSignalServer({ cert, key, grants }) {
  const { hosts, operators } = registry(grants);
  const invitations = new Map();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: maxSize + idBytes + 1,
    perMessageDeflate: false });
  const server = createServer({
    cert, key, minVersion: "TLSv1.2", headersTimeout: 5000, requestTimeout: 8000,
    connectionsCheckingInterval: 1000, handshakeTimeout: 5000,
  }, async (req, res) => {
    res.setHeader("Connection", "close");
    res.setHeader("Cache-Control", "no-store");
    const temporary = req.url === invitationPath;
    if (req.method !== "POST" || (!temporary && req.url !== offerPath)) return res.writeHead(404).end();
    const pair = authorize(req, temporary ? invitations : operators);
    if (!pair || temporary !== Boolean(pair.invitation)) return res.writeHead(403).end();
    const length = Number(req.headers["content-length"]);
    if (!Number.isInteger(length) || length < 29 || length > maxSize) return res.writeHead(400).end();
    const host = pair.socket;
    if (host?.readyState !== WebSocket.OPEN) return res.writeHead(503).end();
    if (pair.pending.size >= maxPending) return res.writeHead(429).end();

    const id = randomBytes(idBytes);
    const ref = id.toString("hex");
    const finish = (status, data) => {
      if (!pair.pending.delete(ref)) return;
      clearTimeout(timer);
      if (!res.destroyed) res.writeHead(status, { "Content-Type": "application/octet-stream" }).end(data);
    };
    const timer = setTimeout(() => finish(504), 7000);
    pair.pending.set(ref, finish);
    res.once("close", () => finish(503));
    try {
      const chunks = [id];
      for await (const chunk of req) chunks.push(chunk);
      if (!pair.pending.has(ref)) return;
      host.send(Buffer.concat(chunks), error => { if (error) finish(503); });
    } catch {
      finish(503);
    }
  });
  server.maxConnections = 256;
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const temporary = req.url === invitationHostPath;
    const pair = (temporary || req.url === hostPath) && authorize(req, hosts);
    if (!pair || req.headers.origin) return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    const invitation = temporary ? req.headers["x-tunnel-invite"] : undefined;
    if (temporary && (!/^[0-9a-f]{64}$/.test(invitation ?? "") || invitations.has(invitation))) {
      return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    }
    if (pair.socket) return socket.end("HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n");
    sockets.handleUpgrade(req, socket, head, ws => {
      pair.socket = ws;
      if (temporary) {
        pair.invitation = invitation;
        invitations.set(invitation, pair);
      }
      ws.on("error", () => ws.terminate());
      ws.once("close", () => {
        pair.socket = undefined;
        if (temporary) {
          invitations.delete(invitation);
          delete pair.invitation;
        }
        for (const finish of pair.pending.values()) finish(503);
      });
      ws.on("message", (packet, binary) => {
        if (!binary || packet.length < idBytes + 1) return ws.terminate();
        const finish = pair.pending.get(packet.toString("hex", 0, idBytes));
        if (!finish) return;
        const code = packet[idBytes];
        if (code !== 0) return finish(code === 1 ? 403 : 503);
        finish(200, packet.subarray(idBytes + 1));
      });
      let alive = true;
      ws.on("pong", () => { alive = true; });
      const heartbeat = setInterval(() => {
        if (!alive) return ws.terminate();
        alive = false;
        ws.ping();
      }, 15000);
      ws.once("close", () => clearInterval(heartbeat));
    });
  });
  return {
    server,
    close() {
      server.close();
      for (const ws of sockets.clients) ws.terminate();
      sockets.close();
      server.closeAllConnections();
    },
  };
}
