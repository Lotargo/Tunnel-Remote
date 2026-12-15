import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, request as lanRequest } from "node:http";
import { request as tlsRequest } from "node:https";
import { isIPv4 } from "node:net";
import { WebSocket } from "ws";
import { digest, grant, hostPath, idBytes, maxSize, offerPath, invitationHostPath, invitationPath, token } from "./signal-protocol.mjs";

const skew = 60000;

export function serverOrigin(value) {
  let url;
  try { url = new URL(value); } catch { /* handled below */ }
  if (!url || url.protocol !== "https:" || url.port === "0" || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Укажите --rtc-server https://имя-сервера:порт без пути и учётных данных.");
  }
  return url.origin;
}

export async function createGrant(file, output) {
  await writeFile(output, grant(await readPairKey(file)), { flag: "wx", mode: 0o600 });
}

export function lanEndpoint(value) {
  if (value === undefined) return;
  const [host, port, ...extra] = value.split(":");
  if (extra.length || !isIPv4(host) || !/^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host) ||
      !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) {
    throw new Error("Укажите частный IPv4 и порт в --rtc-lan, например 192.168.1.5:8787.");
  }
  return { host, port: Number(port) };
}

export class PairingError extends Error {
  constructor() {
    super("WebRTC не подтвердил параметры соединения. Проверьте ключ пары, разрешение сервера и часы обоих ПК.");
  }
}

export async function createPairKey(file) {
  await writeFile(file, randomBytes(32).toString("base64url") + "\n", { flag: "wx", mode: 0o600 });
}

export async function readPairKey(file) {
  const value = (await readFile(file, "utf8")).trim();
  const key = Buffer.from(value, "base64url");
  if (key.length !== 32 || key.toString("base64url") !== value) throw new PairingError();
  return key;
}

// The direction and the offer nonce bind each authenticated response to
// exactly one request. ICE candidates and DTLS fingerprints stay encrypted.
export function seal(key, description, context = "offer") {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from("tunnel-remote/v1/" + context));
  const body = cipher.update(JSON.stringify({ time: Date.now(), description }));
  return Buffer.concat([nonce, body, cipher.final(), cipher.getAuthTag()]);
}

function open(key, data, context = "offer") {
  try {
    const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
    cipher.setAAD(Buffer.from("tunnel-remote/v1/" + context));
    cipher.setAuthTag(data.subarray(-16));
    const text = Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]);
    const { time, description } = JSON.parse(text);
    if (!Number.isSafeInteger(time) || Math.abs(Date.now() - time) > skew ||
        typeof description !== "string" || /[\r\n]/.test(description)) throw new PairingError();
    return description;
  } catch {
    throw new PairingError();
  }
}

function replyContext(data) {
  return "answer/" + data.subarray(0, 12).toString("hex");
}

async function body(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > maxSize) throw new PairingError();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function responder(key, answer) {
  const recent = new Map();
  return async data => {
    const description = open(key, data);
    const id = replyContext(data);
    const now = Date.now();
    for (const [nonce, expiry] of recent) if (expiry < now) recent.delete(nonce);
    if (recent.has(id)) throw new PairingError();
    if (recent.size >= 512) throw new Error("WebRTC занят.");
    recent.set(id, now + 2 * skew);
    return seal(key, await answer(description), id);
  };
}

export function signalServer(key, answer) {
  const respond = responder(key, answer);
  const server = createServer({ headersTimeout: 5000, requestTimeout: 8000, connectionsCheckingInterval: 1000 },
    async (req, res) => {
      res.setHeader("Connection", "close");
      if (req.method !== "POST" || req.url !== offerPath) return res.writeHead(404).end();
      const length = Number(req.headers["content-length"]);
      if (!Number.isInteger(length) || length < 29 || length > maxSize) return res.writeHead(400).end();
      try {
        const response = await respond(await body(req));
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" });
        res.end(response);
      } catch (error) {
        res.writeHead(error instanceof PairingError ? 403 : 503).end();
      }
    });
  server.maxConnections = 32;
  return server;
}

export async function exchange(endpoint, key, description, signal, lan, invitation = false) {
  let url;
  const headers = { "Content-Type": "application/octet-stream" };
  if (lan) {
    const { host, port } = lanEndpoint(lan);
    url = new URL("http://" + host + ":" + port + offerPath);
  } else {
    url = new URL(invitation ? invitationPath : offerPath, serverOrigin(endpoint));
    headers.Authorization = "Bearer " + token(key, "operator");
  }
  const request = lan ? lanRequest : tlsRequest;
  const data = seal(key, description);
  const res = await new Promise((resolve, reject) => {
    const req = request(url, {
      method: "POST", agent: false, signal, rejectUnauthorized: true,
      headers: { ...headers, "Content-Length": data.length },
    }, resolve);
    req.once("error", reject);
    req.end(data);
  });
  if (res.statusCode !== 200) {
    res.destroy();
    if ([401, 403].includes(res.statusCode)) throw new PairingError();
    throw new Error("Сервер согласования или хост недоступен.");
  }
  return open(key, await body(res), replyContext(data));
}

export function subscribe(endpoint, key, answer, report = () => {}, hostKey) {
  const url = new URL(hostKey ? invitationHostPath : hostPath, serverOrigin(endpoint));
  url.protocol = "wss:";
  const respond = responder(key, answer);
  let socket, retry, watchdog;
  let stopped = false;
  let delay = 1000;
  function connect() {
    const ws = new WebSocket(url, {
      headers: { Authorization: "Bearer " + token(hostKey ?? key, "host"),
        ...(hostKey && { "X-Tunnel-Invite": digest(token(key, "operator")) }) },
      perMessageDeflate: false, maxPayload: maxSize + idBytes, handshakeTimeout: 8000,
      rejectUnauthorized: true, followRedirects: false,
    });
    socket = ws;
    const reset = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => ws.terminate(), 40000);
    };
    ws.on("open", () => {
      delay = 1000;
      reset();
      report("ready");
    });
    ws.on("ping", reset);
    ws.on("message", async (packet, binary) => {
      if (!binary || packet.length < idBytes + 29) return ws.terminate();
      const id = packet.subarray(0, idBytes);
      let response;
      try {
        response = Buffer.concat([id, Buffer.of(0), await respond(packet.subarray(idBytes))]);
      } catch (error) {
        response = Buffer.concat([id, Buffer.of(error instanceof PairingError ? 1 : 2)]);
      }
      if (ws.readyState === WebSocket.OPEN) ws.send(response);
    });
    let status = "offline";
    ws.on("unexpected-response", (_, res) => {
      if (res.statusCode === 403) status = "denied";
      if (res.statusCode === 409) status = "busy";
      res.destroy();
      ws.terminate();
    });
    ws.on("error", () => ws.terminate());
    ws.once("close", () => {
      clearTimeout(watchdog);
      if (stopped) return;
      report(status);
      retry = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 30000);
    });
  }
  connect();
  return {
    close() {
      stopped = true;
      clearTimeout(retry);
      clearTimeout(watchdog);
      socket.terminate();
    },
  };
}
