import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { withLocalLock } from "./local-lock.mjs";

const directory = resolve(process.env.TUNNEL_REMOTE_DATA_DIR || join(homedir(), ".tunnel-remote"));
const marker = join(directory, "active.pair-session");
const lock = "TunnelRemoteClient-" + createHash("sha256").update(directory.toLowerCase()).digest("hex");
const proof = (key, role, nonce) => createHmac("sha256", key).update(role).update(nonce).digest();

async function bytes(socket, size) {
  for (;;) {
    const data = socket.read(size);
    if (data) return data;
    if (socket.destroyed || socket.readableEnded) throw new Error("Сеанс закрыт.");
    await once(socket, "readable", { signal: AbortSignal.timeout(4000) });
  }
}

// Only an authenticated local stdio adapter can consume the single client slot.
// Neither the invitation nor the session secret is passed on the command line.
export async function publishClient(peer, signal, notify) {
  return withLocalLock(lock, "Клиент уже подключён.", async () => {
    const key = randomBytes(32);
    let agent;
    const pending = new Set();
    const server = createServer(socket => {
      pending.add(socket);
      socket.on("error", () => socket.destroy());
      socket.once("close", () => pending.delete(socket));
      const nonce = randomBytes(32);
      socket.write(nonce);
      bytes(socket, 32).then(response => {
        if (agent || signal.aborted || !timingSafeEqual(response, proof(key, "agent", nonce))) return socket.destroy();
        agent = socket;
        server.close();
        socket.write(proof(key, "panel", nonce));
        socket.once("close", () => peer.stdin.end());
        socket.pipe(peer.stdin);
        peer.stdout.pipe(socket);
        notify("streaming");
      }).catch(() => socket.destroy());
    });
    server.maxConnections = 8;
    const temp = marker + "." + randomBytes(12).toString("hex") + ".pair-session";
    let published = false;
    try {
      signal.throwIfAborted();
      await mkdir(directory, { recursive: true, mode: 0o700 });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const data = { port: server.address().port, key: key.toString("hex") };
      await writeFile(temp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
      signal.throwIfAborted();
      await rename(temp, marker);
      published = true;
      signal.throwIfAborted();
      notify("connected");
      await once(signal, "abort");
    } finally {
      server.close();
      for (const socket of pending) socket.destroy();
      await rm(published ? marker : temp, { force: true });
    }
  });
}

export async function pairedAgent() {
  let socket;
  try {
    const { port, key } = JSON.parse(await readFile(marker, "utf8"));
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[0-9a-f]{64}$/.test(key)) throw new Error();
    const secret = Buffer.from(key, "hex");
    socket = createConnection({ port, host: "127.0.0.1" });
    socket.on("error", () => socket.destroy());
    const nonce = await bytes(socket, 32);
    socket.write(proof(secret, "agent", nonce));
    if (!timingSafeEqual(await bytes(socket, 32), proof(secret, "panel", nonce))) throw new Error();
    const closed = once(socket, "close");
    process.stdin.pipe(socket);
    socket.pipe(process.stdout, { end: false });
    await closed;
  } catch {
    throw new Error("Откройте клиент Tunnel Remote и подтвердите сопряжение. На сеанс доступен один агент.");
  } finally {
    if (socket) {
      process.stdin.unpipe(socket);
      process.stdin.pause();
      socket.destroy();
    }
  }
}
