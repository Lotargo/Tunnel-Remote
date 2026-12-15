import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

export const vmProfile = z.strictObject({
  image: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  volume: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,95}$/),
  mode: z.enum(["view", "interact"]).default("view"),
  minutes: z.number().int().min(1).max(60).default(15),
});

// No profile values or MCP input are interpolated into the script. The writable
// disk, firmware variables and virtual TPM all live in the disposable container.
const boot = `set -eu
mkdir -p /vm
cp -r /base/tpm /vm/
cp /base/vars.fd /vm/vars.fd
qemu-img create -q -f qcow2 -F qcow2 -b /base/win.qcow2 /vm/win.qcow2
swtpm socket --tpm2 --tpmstate dir=/vm/tpm --ctrl type=unixio,path=/vm/swtpm.sock --flags not-need-init --daemon
qemu-system-x86_64 -machine q35,smm=on -accel kvm -cpu host -smp 4 -m 5120 -rtc base=utc -display none -vga std \\
  -global driver=cfi.pflash01,property=secure,value=on \\
  -drive if=pflash,unit=0,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.secboot.fd \\
  -drive if=pflash,unit=1,format=raw,file=/vm/vars.fd \\
  -chardev socket,id=chrtpm,path=/vm/swtpm.sock -tpmdev emulator,id=tpm0,chardev=chrtpm -device tpm-tis,tpmdev=tpm0 \\
  -drive if=none,id=os,format=qcow2,cache=writeback,file=/vm/win.qcow2 -device ide-hd,drive=os,bus=ide.0,bootindex=1 \\
  -nic none -usb -device usb-tablet -monitor none -serial none -qmp unix:/vm/qmp.sock,server=on,wait=off >&2 &
pid=$!
while [ ! -S /vm/qmp.sock ]; do kill -0 "$pid"; sleep 0.1; done
echo READY
# EOF on the owner's stdin lease also ends a VM whose MCP process crashed.
exec 3<&0
(read -r unused <&3 || true; kill "$pid" 2>/dev/null || true) &
wait "$pid"`;

const local = ["--host", process.platform === "win32" ? "npipe:////./pipe/docker_engine" : "unix:///var/run/docker.sock"];
const docker = async (args, options = {}) => (await promisify(execFile)("docker", [...local, ...args], {
  windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024, ...options,
})).stdout;

export function launchArgs(settings, lease) {
  const { image, minutes, volume } = vmProfile.parse(settings);
  const name = "tr-vm-" + createHash("sha256").update(volume).digest("hex").slice(0, 16);
  return ["run", "--rm", "-i", "--name", name, "--label", "tunnel-remote.lease=" + lease,
    "--pull", "never", "--network", "none", "--device", "/dev/kvm", "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges", "--pids-limit", "160", "--memory", "7g", "--cpus", "4",
    "--mount", "type=volume,source=" + volume + ",target=/base,readonly,volume-nocopy",
    "--entrypoint", "timeout", image, "-k", "4", String(minutes * 60), "sh", "-c", boot];
}

async function preflight({ image, volume }, signal) {
  const read = async args => (await docker(args, { signal })).trim();
  const disk = JSON.parse(await read(["volume", "inspect", volume]))[0];
  const base = JSON.parse(await read(["image", "inspect", image]))[0];
  if (disk.Name !== volume || disk.Driver !== "local" || Object.keys(disk.Options ?? {}).length ||
      base.Id !== image || base.Os !== "linux" || Object.keys(base.Config.Volumes ?? {}).length ||
      await read(["ps", "--quiet", "--filter", "volume=" + volume])) {
    throw new Error("VM template unavailable");
  }
}

export async function launchVm(settings, signal) {
  const config = vmProfile.parse(settings);
  await preflight(config, signal);
  signal.throwIfAborted();
  const lease = randomUUID();
  const args = launchArgs(config, lease);
  const child = spawn("docker", [...local, ...args], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.on("error", () => {});
  child.stderr.resume();
  let alive = true;
  const closed = new Promise(resolve => {
    const finish = () => { alive = false; resolve(); };
    child.once("error", finish);
    child.once("close", finish);
  });
  const lines = createInterface({ input: child.stdout });
  let id;
  let closing;
  const close = () => closing ??= (async () => {
    child.stdin.end();
    await Promise.race([closed, delay(4000, undefined, { ref: false })]);
    try {
      if (id) {
        const running = async () => (await docker(["ps", "--no-trunc", "--quiet", "--filter", "id=" + id])).trim() === id;
        if (await running()) {
          await docker(["stop", "-t", "4", id]).catch(() => {});
          if (await running()) throw new Error("VM still running");
        }
      }
    } finally { if (alive) child.kill(); }
  })();
  try {
    const startup = AbortSignal.any([signal, AbortSignal.timeout(25000)]);
    const ready = await Promise.race([once(lines, "line", { signal: startup }).then(([line]) => line), closed]);
    if (ready !== "READY") throw new Error("VM boot failed");
    const name = args[args.indexOf("--name") + 1];
    const instance = JSON.parse(await docker(["inspect", "--type", "container", name], { signal: startup }))[0];
    if (instance.Config.Labels["tunnel-remote.lease"] !== lease || instance.Image !== config.image ||
        !instance.State.Running || !/^[a-f0-9]{64}$/.test(instance.Id)) throw new Error("Unknown VM");
    id = instance.Id;
    return {
      alive: () => alive && !closing, close,
      qmp: (run, active) => withMonitor(id, run, active),
      screen: active => docker(["exec", id, "cat", "/vm/frame.png"], {
        encoding: "buffer", signal: active, maxBuffer: 6 * 1024 * 1024,
      }),
    };
  } catch (error) {
    await close();
    throw error;
  } finally { lines.close(); }
}

// One request at a time on the guest's private monitor. Never expose the
// monitor protocol, file paths or Docker arguments to MCP clients.
async function withMonitor(id, run, active) {
  const signal = AbortSignal.any([active, AbortSignal.timeout(20000)]);
  signal.throwIfAborted();
  const peer = spawn("docker", [...local, "exec", "-i", id, "socat", "-", "UNIX-CONNECT:/vm/qmp.sock"],
    { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  peer.stdin.on("error", () => {});
  peer.on("error", () => peer.stdout.destroy());
  const lines = createInterface({ input: peer.stdout });
  const iterator = lines[Symbol.asyncIterator]();
  const stop = () => { peer.kill(); lines.close(); };
  signal.addEventListener("abort", stop, { once: true });
  const receive = async () => {
    const line = await iterator.next();
    if (line.done || line.value.length > 65536) throw new Error("VM monitor unavailable");
    return JSON.parse(line.value);
  };
  async function send(execute, args = {}) {
    signal.throwIfAborted();
    peer.stdin.write(JSON.stringify({ execute, arguments: args }) + "\n");
    for (;;) {
      const result = await receive();
      if (result.event) continue;
      if (!("return" in result)) throw new Error("VM request rejected");
      return result.return;
    }
  }
  try {
    if (!(await receive()).QMP) throw new Error("VM handshake failed");
    await send("qmp_capabilities");
    return await run(send);
  } finally {
    signal.removeEventListener("abort", stop);
    lines.close();
    peer.stdin.end();
    const timer = setTimeout(() => peer.kill(), 1500);
    timer.unref();
    peer.once("close", () => clearTimeout(timer));
  }
}
