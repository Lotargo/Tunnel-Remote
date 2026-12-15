import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

function go(...args) {
  return execFileSync("go", args, {
    cwd: join(root, "native/rtc"), encoding: "utf8", windowsHide: true,
    env: { ...process.env, CGO_ENABLED: "0", GOWORK: "off" },
  }).trim();
}

export function buildRtc(dir) {
  mkdirSync(dir, { recursive: true });
  const name = process.platform === "win32" ? "rtc-peer.exe" : "rtc-peer";
  go("build", "-mod=readonly", "-trimpath", "-buildvcs=false", "-ldflags=-s -w", "-o", join(dir, name), ".");
}

export function rtcNotices() {
  const format = "{{with .Module}}{{if not .Main}}{{.Path}} {{.Version}}|{{.Dir}}{{end}}{{end}}";
  const modules = new Set(go("list", "-mod=readonly", "-deps", "-f", format, ".").split(/\r?\n/).filter(Boolean));
  modules.add(go("env", "GOVERSION") + "|" + go("env", "GOROOT"));
  return [...modules].sort().map(entry => {
    const [name, dir] = entry.split("|");
    return name + "\n\n" + readFileSync(join(dir, "LICENSE"), "utf8");
  });
}

if (import.meta.main) buildRtc(join(root, ".local/runtime"));
