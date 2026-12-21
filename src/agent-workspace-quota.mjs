import { execFile } from "node:child_process";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { initialize, startTransport } from "../android/transport.mjs";
import { mxcOptions } from "./mxc.mjs";

const exec = promisify(execFile);
const duration = minutes => minutes === 10080 ? "7 дней" : minutes === 300 ? "5 часов" :
  minutes > 0 ? minutes % 60 === 0 ? `${minutes / 60} ч` : `${minutes} мин` : "Период";
const reset = value => Number.isFinite(value) && value > 0 ? value : null;
const percent = value => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
export const unavailableQuota = () => ({ status: "unavailable", checkedAt: null, groups: [] });

export function codexQuota(data) {
  const entries = Object.entries(data.rateLimitsByLimitId || {});
  if (!entries.length && data.rateLimits) entries.push(["codex", data.rateLimits]);
  return entries.flatMap(([id, limit]) => {
    const windows = [limit?.primary, limit?.secondary].filter(window => percent(window?.usedPercent)).map(window => ({
      label: duration(window.windowDurationMins),
      remainingPercent: 100 - window.usedPercent,
      resetAt: reset(window.resetsAt * 1000),
    }));
    return windows.length ? [{ label: limit.limitName || (id === "codex" ? "Codex" : id), windows }] : [];
  });
}

export function agyQuota(data) {
  return (data.command?.data?.groups || []).flatMap(group => {
    const windows = (group.buckets || []).filter(bucket => typeof bucket.remaining_fraction === "number" && percent(bucket.remaining_fraction * 100)).map(bucket => ({
      label: bucket.window === "weekly" ? "7 дней" : bucket.window === "5h" ? "5 часов" : bucket.name || bucket.window,
      remainingPercent: bucket.remaining_fraction * 100,
      resetAt: reset(Date.parse(bucket.reset_time)),
    }));
    return windows.length ? [{ label: group.name, windows }] : [];
  });
}

async function readCodex(runtime, auth, signal) {
  const home = await mkdtemp(join(tmpdir(), "tr-quota-"));
  let rpc;
  const abort = () => rpc?.close();
  try {
    await copyFile(auth, join(home, "auth.json"));
    await writeFile(join(home, "config.toml"), 'cli_auth_credentials_store = "file"\n');
    signal.throwIfAborted();
    const { env } = mxcOptions(home);
    env.CODEX_SQLITE_HOME = home;
    env.PATH = join(env.SYSTEMROOT, "System32");
    env.ProgramData = process.env.ProgramData;
    env.ComSpec = process.env.ComSpec;
    rpc = startTransport("codex", home, { command: runtime, args: ["app-server"],
      env, gracefulCloseMs: 2000 });
    signal.addEventListener("abort", abort, { once: true });
    await initialize(rpc, "codex", { experimentalApi: true });
    return codexQuota(await rpc.request("account/rateLimits/read", {}, 20000));
  } finally {
    signal.removeEventListener("abort", abort);
    rpc?.close();
    await rpc?.childExited;
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function readAgy(runtime, signal) {
  const home = await mkdtemp(join(tmpdir(), "tr-usage-"));
  try {
    const { env } = mxcOptions(home);
    env.PATH = join(env.SYSTEMROOT, "System32");
    env.AGY_CLI_DISABLE_AUTO_UPDATE = "1";
    const { stdout } = await exec(runtime, ["usage", "--json"], { cwd: home, windowsHide: true,
      timeout: 25000, signal, maxBuffer: 512 * 1024, env });
    return agyQuota(JSON.parse(stdout));
  } finally { await rm(home, { recursive: true, force: true, maxRetries: 5 }); }
}

// Account-level snapshots are shared by all chats. Failures retain the last
// successful reading with its original timestamp and an explicit stale status.
export class AccountQuotas {
  #snapshots = new Map();
  #pending = new Map();
  #attempts = new Map();

  constructor(runtimes) { this.runtimes = runtimes; }

  async read(provider, signal) {
    if (!["codex", "agy"].includes(provider) || !this.runtimes.available(provider)) return unavailableQuota();
    if (this.#pending.has(provider)) return this.#pending.get(provider);
    if (Date.now() - (this.#attempts.get(provider) || 0) < 5000) return this.#snapshots.get(provider) || unavailableQuota();
    const pending = this.#refresh(provider, signal);
    this.#pending.set(provider, pending);
    try { return await pending; }
    finally { this.#pending.delete(provider); this.#attempts.set(provider, Date.now()); }
  }

  async #refresh(provider, signal) {
    let snapshot;
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
      const groups = provider === "codex" ? await readCodex(this.runtimes.codex, this.runtimes.auth, deadline)
        : await readAgy(this.runtimes.agyExe, deadline);
      if (!groups.length) throw new Error("Quota unavailable");
      snapshot = { status: "ready", checkedAt: Date.now(), groups };
    } catch {
      const last = this.#snapshots.get(provider);
      snapshot = last?.checkedAt ? { ...last, status: "stale" } : unavailableQuota();
    }
    this.#snapshots.set(provider, snapshot);
    return snapshot;
  }
}
