import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomInt } from "node:crypto";

const NTFY_BASE = process.env.TR_SHORT_CODE_URL || "https://ntfy.sh";
const BUCKET_MS = 5 * 60 * 1000;
const SALT = "tunnel-remote/short-code/v1";

export function normalizeShortCode(value) {
  return String(value ?? "").replace(/[\s-]+/g, "");
}

export function isShortCode(value) {
  return /^\d{6}$/.test(normalizeShortCode(value));
}

function derive(code, bucket) {
  const b = String(bucket);
  const topic = "tr6-" + createHash("sha256").update(SALT + "|" + code + "|" + b).digest("hex").slice(0, 24);
  const key = Buffer.from(hkdfSync("sha256", code, SALT, b, 32));
  return { topic, key };
}

export function sealInvite(invite, code, bucket) {
  const { key } = derive(code, bucket);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(invite, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString("base64url");
}

export function openInvite(payload, code, bucket) {
  const raw = Buffer.from(payload.trim(), "base64url");
  if (raw.length < 29) return null;
  const { key } = derive(code, bucket);
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  try {
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

export async function publishShortCode(invite, signal, usedCodes) {
  if (usedCodes?.size >= 1000000) throw new Error("Коды приглашений исчерпаны.");
  let code;
  do {
    code = String(randomInt(0, 1000000)).padStart(6, "0");
  } while (usedCodes?.has(code));
  usedCodes?.add(code);
  const bucket = Math.floor(Date.now() / BUCKET_MS);
  const { topic } = derive(code, bucket);
  const body = sealInvite(invite, code, bucket);
  const timeout = AbortSignal.timeout(8000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const res = await fetch(`${NTFY_BASE}/${topic}`, {
    method: "POST",
    body,
    headers: { "Content-Type": "text/plain" },
    signal: combined,
  });
  if (!res.ok) throw new Error("Short code publish failed: HTTP " + res.status);
  return code;
}

export async function resolveShortCode(rawCode, signal) {
  const code = normalizeShortCode(rawCode);
  if (!/^\d{6}$/.test(code)) throw new Error("Введите 6 цифр кода.");
  const nowBucket = Math.floor(Date.now() / BUCKET_MS);
  for (const bucket of [nowBucket, nowBucket - 1]) {
    const { topic } = derive(code, bucket);
    const timeout = AbortSignal.timeout(8000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const res = await fetch(`${NTFY_BASE}/${topic}/json?poll=1&since=all`, { signal: combined });
    if (!res.ok) continue;
    const text = await res.text();
    const lines = text.split("\n").map(l => l.trim()).filter(Boolean).reverse();
    for (const line of lines) {
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg?.event !== "message" || typeof msg.message !== "string") continue;
      const invite = openInvite(msg.message, code, bucket);
      if (!invite) continue;
      const [version, , time] = invite.split("|");
      if ((version === "TR2" || version === "TR1") && /^[0-9a-z]{6,9}$/.test(time ?? "") &&
          parseInt(time, 36) * 1000 > Date.now()) return invite;
    }
  }
  throw new Error("Код не найден или срок его действия истёк.");
}
