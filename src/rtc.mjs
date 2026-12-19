import { spawn } from "node:child_process";
import { once } from "node:events";
import { access } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import { exchange, lanEndpoint, signalServer, subscribe } from "./rtc-signal.mjs";
import { maxPending } from "./signal-protocol.mjs";

const runtime = isSea() ? join(dirname(process.execPath), "runtime")
  : fileURLToPath(new URL("../.local/runtime/", import.meta.url));
const peerPath = join(runtime, process.platform === "win32" ? "rtc-peer.exe" : "rtc-peer");
const timeout = 8000;
const invitationTimeout = 20000;

export function validateStun(stun) {
  if (stun === undefined) return "";
  const match = /^stun:([a-z0-9.-]+):([1-9]\d{0,4})$/i.exec(stun);
  if (!match || Number(match[2]) > 65535) throw new Error("Укажите --stun stun:имя:порт.");
  return stun;
}

export function startPeer(role, stun, invitation = false) {
  const peer = spawn(peerPath, [role, validateStun(stun), ...(invitation ? ["mcp"] : [])],
    { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  peer.on("error", () => peer.stdout.destroy());
  peer.stdin.on("error", () => peer.kill());
  peer.stdout.on("error", () => peer.kill());
  const timer = setTimeout(() => peer.kill(), (invitation ? invitationTimeout : timeout) + (role === "offer" ? 0 : 2000));
  peer.once("close", () => clearTimeout(timer));
  peer.markReady = () => clearTimeout(timer);
  return peer;
}

// A read can contain the status line and the SSH banner in one chunk.
export async function peerLine(peer) {
  const stream = peer.stdout;
  let text = "";
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    const end = chunk.indexOf(10);
    text += chunk.toString("latin1", 0, end < 0 ? chunk.length : end);
    if (text.length > 65536) break;
    if (end < 0) continue;
    if (end + 1 < chunk.length) stream.unshift(chunk.subarray(end + 1));
    return Buffer.from(text, "latin1").toString("utf8");
  }
  throw new Error("Нет ответа WebRTC.");
}

async function attachSsh(peer, port) {
  if (await peerLine(peer) !== "OPEN") throw new Error("WebRTC не подключён.");
  const socket = createConnection({ host: "127.0.0.1", port });
  peer.once("close", () => socket.destroy());
  socket.on("error", () => peer.kill());
  await once(socket, "connect");
  peer.markReady();
  peer.stdin.write("READY\n");
  socket.pipe(peer.stdin);
  peer.stdout.pipe(socket);
}

export async function listenRtc(port, key, { stun, lan, endpoint, report, onChannel, hostKey, bind } = {}) {
  if (onChannel && (port !== null || (endpoint && !hostKey))) throw new Error("Проверьте режим сопряжения.");
  validateStun(stun);
  await access(peerPath);
  const peers = new Set();
  let stopped = false;
  const answerOffer = async description => {
    if (stopped || peers.size >= maxPending) throw new Error("WebRTC занят.");
    if (onChannel && peers.size) throw new Error("Приглашение занято.");
    const peer = startPeer("answer", stun, !!onChannel);
    peers.add(peer);
    peer.once("close", () => peers.delete(peer));
    try {
      peer.stdin.write(description + "\n");
      const answer = await peerLine(peer);
      if (onChannel) {
        peerLine(peer).then(state => {
          if (stopped || state !== "OPEN") return peer.kill();
          peer.markReady();
          peer.stdin.write("PAIRED\n");
          onChannel(peer, description, answer);
        }).catch(() => peer.kill());
      } else attachSsh(peer, port).catch(() => peer.kill());
      return answer;
    } catch (error) {
      peer.kill();
      throw error;
    }
  };
  let subscription, server;
  if (endpoint) {
    subscription = subscribe(endpoint, key, answerOffer, report, hostKey);
  } else {
    const local = lanEndpoint(lan) ?? { host: bind ? lanEndpoint(bind + ":1").host : "127.0.0.1", port: 0 };
    server = signalServer(key, answerOffer);
    server.listen(local.port, local.host);
    await once(server, "listening");
  }
  function seal() {
    stopped = true;
    subscription?.close();
    server?.close();
    server?.closeAllConnections();
  }
  return {
    target: server && server.address().address + ":" + server.address().port,
    seal,
    close(retain) {
      seal();
      for (const peer of peers) if (peer !== retain) peer.kill();
    },
  };
}

export async function dialRtc(key, { endpoint, stun, lan, invitation = false, notebook = false, workspace = false, remember = false, cancel }) {
  const signal = AbortSignal.any([AbortSignal.timeout(invitation ? invitationTimeout : timeout), ...(cancel ? [cancel] : [])]);
  signal.throwIfAborted();
  const peer = startPeer("offer", stun, invitation);
  const abort = () => peer.kill();
  signal.addEventListener("abort", abort, { once: true });
  try {
    let offer = await peerLine(peer);
    // Legacy peers ignore extra JSON fields in the session description.
    if (invitation && notebook) offer = JSON.stringify({ ...JSON.parse(offer), notebook: 1, notebookAgent: 1, files: 1, manager: 1, desktop: 1 });
    if (invitation && workspace) offer = JSON.stringify({ ...JSON.parse(offer), agentWorkspace: 1 });
    if (invitation && remember) offer = JSON.stringify({ ...JSON.parse(offer), savePair: 1 });
    const answer = await exchange(endpoint, key, offer, signal, lan, invitation);
    peer.stdin.write(answer + "\n");
    if (await peerLine(peer) !== "OPEN" || await peerLine(peer) !== (invitation ? "PAIRED" : "READY")) {
      throw new Error("WebRTC не подключён.");
    }
    peer.markReady();
    return invitation ? { peer, offer, answer } : peer;
  } catch (error) {
    peer.kill();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function relayRtc(peer) {
  const stop = () => peer.kill();
  process.stdin.on("error", stop);
  process.stdout.on("error", stop);
  try {
    const closed = once(peer, "close");
    peer.stdout.pipe(process.stdout, { end: false });
    process.stdin.pipe(peer.stdin);
    const [code] = await closed;
    if (code !== 0) throw new Error("Соединение WebRTC прервано.");
  } finally {
    process.stdin.unpipe(peer.stdin);
    process.stdin.pause();
    process.stdin.removeListener("error", stop);
    process.stdout.removeListener("error", stop);
    peer.kill();
  }
}
