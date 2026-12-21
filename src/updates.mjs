import { createHash, verify } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import packageInfo from "../package.json" with { type: "json" };
import { updatePublicKey } from "./update-public-key.mjs";

export const installerName = "Tunnel-Remote-Setup-windows-x64.exe";
export const manifestName = "tunnel-remote-update.json";
const releases = "https://github.com/Lotargo/Tunnel-Remote/releases";
const downloadHosts = new Set(["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com", "github-releases.githubusercontent.com"]);
const versionPattern = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/;
export const updateMetadata = z.strictObject({
  product: z.literal("tunnel-remote"), platform: z.literal("windows-x64"),
  version: z.string().regex(versionPattern), size: z.number().int().positive().max(1024 ** 3),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export function newerVersion(candidate, current) {
  if (!versionPattern.test(candidate) || !versionPattern.test(current)) throw new Error("Некорректная версия обновления.");
  const left = candidate.split(".").map(Number), right = current.split(".").map(Number);
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return left[i] > right[i];
  return false;
}

export function verifyManifest(text, publicKey = updatePublicKey) {
  const envelope = z.strictObject({ payload: z.string().min(1).max(8192), signature: z.string().min(1).max(128) }).parse(JSON.parse(text));
  const payload = Buffer.from(envelope.payload, "base64"), signature = Buffer.from(envelope.signature, "base64");
  if (payload.toString("base64") !== envelope.payload || signature.toString("base64") !== envelope.signature ||
      !verify(null, payload, publicKey, signature)) throw new Error("Подпись сведений об обновлении недействительна.");
  return updateMetadata.parse(JSON.parse(payload.toString("utf8")));
}

async function fetchAsset(url, signal, fetcher) {
  let address = new URL(url);
  for (let count = 0; count < 6; count++) {
    if (address.protocol !== "https:" || !downloadHosts.has(address.hostname) || address.username || address.password || address.port) {
      throw new Error("Недопустимый адрес обновления.");
    }
    const response = await fetcher(address, { redirect: "manual", signal });
    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location) break;
    address = new URL(location, address);
  }
  throw new Error("Слишком много перенаправлений при обновлении.");
}

export async function checkUpdate(current, signal, { fetcher = fetch, publicKey = updatePublicKey } = {}) {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
  const response = await fetchAsset(releases + "/latest/download/" + manifestName, requestSignal, fetcher);
  if (response.status === 404) return { status: "unavailable" };
  if (!response.ok || !response.body) throw new Error("Сведения об обновлении недоступны.");
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    if ((length += chunk.length) > 16384) throw new Error("Сведения об обновлении слишком велики.");
    chunks.push(chunk);
  }
  const metadata = verifyManifest(Buffer.concat(chunks).toString("utf8"), publicKey);
  return newerVersion(metadata.version, current) ? { status: "available", metadata } : { status: "current" };
}

export async function downloadUpdate(metadata, signal, { fetcher = fetch, progress = () => {} } = {}) {
  const { version, size, sha256 } = updateMetadata.parse(metadata);
  const directory = await mkdtemp(join(tmpdir(), "tunnel-remote-update-"));
  const path = join(directory, installerName);
  try {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(30 * 60000)]);
    const response = await fetchAsset(releases + "/download/v" + version + "/" + installerName, requestSignal, fetcher);
    if (!response.ok || !response.body) throw new Error("Установщик недоступен.");
    const hash = createHash("sha256");
    let received = 0, percent = -1;
    const meter = new Transform({ transform(chunk, _, done) {
      received += chunk.length;
      if (received > size) return done(new Error("Размер установщика не совпадает с подписанными данными."));
      hash.update(chunk);
      const next = Math.floor(received / size * 100);
      if (percent !== next) { percent = next; progress(percent); }
      done(null, chunk);
    } });
    await pipeline(response.body, meter, createWriteStream(path, { flags: "wx" }), { signal: requestSignal });
    if (received !== size || hash.digest("hex") !== sha256) throw new Error("Контрольная сумма установщика не совпадает с подписанными данными.");
    return { directory, path, version, sha256 };
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

// Only the local panel's stdio can request a download or authorize a launch.
export class Updates {
  constructor(send) { this.send = send; }
  report(status, fields = {}) {
    if (!this.closed) this.send({ state: "update", updateStatus: status, ...fields });
  }
  async check(manual = false) {
    if (this.closed || this.job || this.staged) return;
    const job = this.job = new AbortController();
    this.report("checking", { manual });
    try {
      const { status, metadata } = await checkUpdate(packageInfo.version, job.signal);
      this.available = metadata;
      this.report(status, { updateVersion: metadata?.version, manual });
    } catch { this.report("failed", { manual }); }
    finally { this.job = undefined; }
  }
  async download() {
    if (this.closed || this.job || this.staged || !this.available) return;
    const job = this.job = new AbortController();
    const updateVersion = this.available.version;
    this.report("downloading", { updateVersion, percent: 0 });
    try {
      const staged = await downloadUpdate(this.available, job.signal, { progress: percent => this.report("downloading", { updateVersion, percent }) });
      if (this.closed) await rm(staged.directory, { recursive: true, force: true }).catch(() => {});
      else { this.staged = staged; this.report("ready", { updateVersion }); }
    } catch { this.report("downloadFailed", { updateVersion }); }
    finally { this.job = undefined; }
  }
  install() {
    if (this.closed || !this.staged || this.preserve) return;
    this.preserve = true;
    this.report("install", { updateVersion: this.staged.version, installer: this.staged.path, sha256: this.staged.sha256 });
  }
  async discard() {
    const staged = this.staged;
    this.staged = undefined;
    this.preserve = false;
    if (staged) await rm(staged.directory, { recursive: true, force: true }).catch(() => {});
    this.report("downloadFailed", { updateVersion: this.available?.version });
  }
  close() {
    this.closed = true;
    this.job?.abort();
    if (this.staged && !this.preserve) void rm(this.staged.directory, { recursive: true, force: true }).catch(() => {});
  }
}
