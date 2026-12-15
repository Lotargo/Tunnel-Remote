import { createHash, hkdfSync } from "node:crypto";

export const hostPath = "/v1/host";
export const offerPath = "/v1/ssh";
export const invitationHostPath = "/v1/invite-host";
export const invitationPath = "/v1/invite";
export const maxSize = 64 * 1024;
export const idBytes = 16;
export const maxPending = 8;

export function token(key, role) {
  const bytes = hkdfSync("sha256", key, "tunnel-remote/signal/v1", role, 32);
  return Buffer.from(bytes).toString("base64url");
}

export function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function grant(key) {
  return digest(token(key, "host")) + " " + digest(token(key, "operator")) + "\n";
}
