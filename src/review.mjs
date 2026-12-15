import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID, sign, timingSafeEqual, verify } from "node:crypto";
import { once } from "node:events";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { withLocalLock } from "./local-lock.mjs";
import { toolName } from "./permissions.mjs";
import { readPolicy } from "./workspace.mjs";

const ttl = 30000;
const marker = path => path + ".review-session";
const hash = data => createHash("sha256").update(data).digest("hex");
const endpoint = pipe => (process.platform === "win32" ? "\\\\.\\pipe\\" : "\0") + "TunnelReview-" + pipe;
const authenticate = (key, text) => createHmac("sha256", key).update(text).digest("hex");
const valid = (a, b) => /^[a-f0-9]{64}$/.test(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const ticket = z.strictObject({
  id: z.uuid(), session: z.uuid(), tool: toolName, args: z.record(z.string(), z.unknown()), expires: z.number().int(),
});
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const channel = z.strictObject({ pipe: hex, key: hex, policy: hex, publicKey: z.string().max(256) });

// One bounded line per direction. Never route approval requests through the peer's MCP stdin.
async function receive(socket, signal, limit) {
  let line = "";
  socket.setEncoding("utf8");
  while (!line.endsWith("\n")) {
    const chunk = socket.read();
    if (chunk === null) {
      if (socket.readableEnded) throw new Error("Review channel closed");
      await once(socket, "readable", { signal });
      continue;
    }
    line += chunk;
    if (line.length > limit) throw new Error("Review message too large");
  }
  return line.slice(0, -1);
}

export async function requestApproval(config, session, tool, args, active) {
  let socket;
  try {
    const signal = AbortSignal.any([active, AbortSignal.timeout(ttl)]);
    const { pipe, key, policy, publicKey } = channel.parse(JSON.parse(await readFile(marker(config.profilePath), "utf8")));
    const { root, harness, ...original } = config;
    if (policy !== hash(JSON.stringify(original)) ||
        policy !== hash(JSON.stringify(await readPolicy(config.profilePath)))) return false;
    signal.throwIfAborted();
    const expires = Date.now() + ttl;
    const body = JSON.stringify({ id: randomUUID(), session, tool, args, expires });
    const cancel = new AbortController();
    socket = createConnection({ path: endpoint(pipe), signal });
    socket.on("error", () => cancel.abort());
    socket.once("close", () => cancel.abort());
    socket.write(authenticate(key, "ask:" + body) + body + "\n");
    const token = await receive(socket, AbortSignal.any([signal, cancel.signal]), 129);
    return !signal.aborted && Date.now() < expires && /^[a-f0-9]{128}$/.test(token) &&
      verify(null, Buffer.from("allow:" + body), publicKey, Buffer.from(token, "hex"));
  } catch {
    return false;
  } finally {
    socket?.destroy();
  }
}

function display(value) {
  return JSON.stringify(value).replace(/[\x7f-\x9f\p{Cf}\p{Zl}\p{Zp}]/gu,
    c => "\\u{" + c.codePointAt(0).toString(16) + "}");
}

export async function review(file) {
  const profile = await readPolicy(file);
  if (!profile.permissions) throw new Error("Для review нужен профиль agent с permissions.");
  const path = marker(profile.profilePath);
  const lock = "TunnelReviewLock-" + hash(path.toLowerCase());
  return withLocalLock(lock, "Для профиля уже запущен review.", async () => {
    const pipe = randomBytes(32).toString("hex");
    const key = randomBytes(32).toString("hex");
    // The marker can authenticate a request, but only this console can sign a decision.
    const pair = generateKeyPairSync("ed25519");
    const publicKey = pair.publicKey.export({ type: "spki", format: "pem" });
    const policy = hash(JSON.stringify(profile));
    const temp = path + "." + pipe + ".review-session";
    const lines = createInterface({ input: process.stdin });
    const done = new AbortController();
    const stop = () => done.abort();
    let busy = false, published = false;
    async function handle(socket) {
      const cancel = new AbortController();
      socket.on("error", () => cancel.abort());
      socket.once("close", () => cancel.abort());
      const signal = AbortSignal.any([done.signal, cancel.signal, AbortSignal.timeout(ttl)]);
      const line = await receive(socket, signal, 220000);
      const body = line.slice(64);
      if (busy || !valid(authenticate(key, "ask:" + body), line.slice(0, 64))) return;
      const { session, tool, args, expires } = ticket.parse(JSON.parse(body));
      if (expires <= Date.now()) return;
      busy = true;
      try {
        const challenge = "allow " + randomBytes(4).toString("hex");
        const desktop = !profile.vm && tool.startsWith("computer_");
        if (profile.vm) console.log("Одноразовая ВМ, весь гостевой экран. Лимит %d мин.", profile.vm.minutes);
        if (desktop) console.log("После подтверждения вернитесь в исходное окно за 3 секунды. Не меняйте поле ввода.");
        if (tool.startsWith("browser_") && profile.browser) {
          const target = profile.browser.controls?.find(c => c.id === args.id);
          console.log("Браузер %s", display({ origin: new URL(profile.browser.startUrl).origin, target }));
        } else if (tool.startsWith("window_") && profile.window) {
          console.log("Окно %s", display(profile.window.executable));
        } else if (tool === "opencode_send" && profile.opencode) {
          const { workspace, mode, sandbox } = profile.opencode;
          console.log("OpenCode %s", display({ workspace, mode, isolation: sandbox?.type ?? "none" }));
        }
        console.log("Сессия %s | %s | %s", session, tool, display(args));
        console.log("Подтвердить один раз за 30 с вводом %s. Другой ответ отклоняет запрос.", challenge);
        const [answer] = await once(lines, "line", { signal });
        if (desktop && answer === challenge) await delay(3000, undefined, { signal });
        if (answer === challenge && Date.now() < expires &&
            hash(JSON.stringify(await readPolicy(file))) === policy && !signal.aborted) {
          socket.write(sign(null, Buffer.from("allow:" + body), pair.privateKey).toString("hex") + "\n");
        }
      } finally {
        busy = false;
        console.log("Запрос закрыт.");
      }
    }
    const server = createServer(socket => {
      handle(socket).catch(() => {}).finally(() => socket.end());
    });
    server.maxConnections = 8;
    lines.once("close", stop);
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      server.listen(endpoint(pipe));
      await once(server, "listening");
      await writeFile(temp, JSON.stringify({ pipe, key, policy, publicKey }), { flag: "wx", mode: 0o600 });
      await rename(temp, path);
      published = true;
      console.log("Review готов. Ctrl+C завершает проверку.");
      if (!done.signal.aborted) await once(done.signal, "abort");
    } finally {
      stop();
      server.close();
      lines.close();
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      await rm(published ? path : temp, { force: true });
    }
  });
}
