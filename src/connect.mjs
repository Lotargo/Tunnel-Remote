import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { join, parse, resolve } from "node:path";
import { isSea } from "node:sea";
import { withLocalLock } from "./local-lock.mjs";

const windows = process.platform === "win32";
const ssh = windows
  ? join(process.env.SystemRoot || "C:\\Windows", "System32", "OpenSSH", "ssh.exe")
  : "ssh";

function quoteProxyArgument(value) {
  if (/[\0\r\n]/.test(value) || (windows && value.includes('"'))) {
    throw new Error("Проверьте путь к исполняемому файлу Tunnel Remote.");
  }
  const escaped = value.replaceAll("%", "%%");
  return windows ? '"' + escaped + '"' : "'" + escaped.replaceAll("'", "'\\''") + "'";
}

function proxyCommand(address) {
  const launcher = isSea() ? [process.execPath] : [process.execPath, resolve(process.argv[1])];
  return [...launcher, "proxy", address.origin].map(quoteProxyArgument).join(" ");
}

function startSsh({ address, user, identity, knownHosts, batch, transport }, options, command, stdio) {
  const args = [
    "-F", "none",
    "-o", "ProxyCommand=" + proxyCommand(address),
    "-o", "HostKeyAlias=" + address.host,
    "-o", "StrictHostKeyChecking=" + (batch ? "yes" : "ask"),
    "-o", "CheckHostIP=no",
    "-o", "PreferredAuthentications=publickey",
    "-o", "PasswordAuthentication=no",
    "-o", "KbdInteractiveAuthentication=no",
    "-o", "ForwardAgent=no",
    "-o", "ConnectTimeout=20",
    "-l", user,
  ];
  if (batch) args.push("-o", "BatchMode=yes");
  if (identity) args.push("-i", resolve(identity), "-o", "IdentitiesOnly=yes");
  if (knownHosts) {
    const path = resolve(knownHosts);
    if (/["\r\n]/.test(path)) throw new Error("Проверьте путь к файлу known_hosts.");
    const configPath = (windows ? path.replaceAll("\\", "/") : path).replaceAll("%", "%%");
    args.push("-o", 'UserKnownHostsFile="' + configPath + '"');
  }
  // MCP clients often pass a minimal environment. Windows OpenSSH exits 255
  // before opening the proxy if it cannot locate the system-wide data folder.
  const env = { ...process.env, TUNNEL_REMOTE_TRANSPORT: transport.mode };
  if (transport.keyFile) env.TUNNEL_REMOTE_RTC_KEY = resolve(transport.keyFile);
  if (transport.stun) env.TUNNEL_REMOTE_STUN = transport.stun;
  if (transport.lan) env.TUNNEL_REMOTE_RTC_LAN = transport.lan;
  if (transport.endpoint) env.TUNNEL_REMOTE_RTC_SERVER = transport.endpoint;
  if (windows && !env.ProgramData) {
    env.ProgramData = env.ALLUSERSPROFILE || join(parse(ssh).root, "ProgramData");
  }
  return spawn(ssh, [...args, ...options, address.hostname, ...command], {
    env,
    stdio,
    windowsHide: true,
  });
}

async function waitForSsh(child) {
  const stop = () => child.kill();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const [code, signal] = await once(child, "exit");
    return code ?? (signal === "SIGINT" ? 130 : 1);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("Установите компонент OpenSSH Client.");
    throw error;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

const keepAlive = ["-o", "ServerAliveInterval=20", "-o", "ServerAliveCountMax=3"];

export function connectAgent(sshOptions) {
  const child = startSsh({ ...sshOptions, batch: true }, [
    "-T", "-o", "ClearAllForwardings=yes", ...keepAlive,
  ], ["tunnel-remote", "mcp"], "inherit");
  return waitForSsh(child);
}

export function connectSsh({ command, ...sshOptions }) {
  const child = startSsh(sshOptions, ["-o", "ClearAllForwardings=yes"], command, "inherit");
  return waitForSsh(child);
}

export function forwardSsh(sshOptions, localPort, remotePort) {
  const localAddress = "127.0.0.1:" + localPort;
  const busy = "Локальный порт " + localAddress + " уже используется.";
  return withLocalLock("tunnel-remote-forward-" + localPort, busy, async () => {
    const probe = createServer((peer) => peer.destroy());
    probe.listen(localPort, "127.0.0.1");
    try {
      await once(probe, "listening");
    } catch (error) {
      if (error.code === "EADDRINUSE") throw new Error(busy, { cause: error });
      throw error;
    }
    await new Promise((resolve) => probe.close(resolve));

    const child = startSsh(sshOptions, [
      "-N", "-T",
      "-o", "ExitOnForwardFailure=yes",
      ...keepAlive,
      "-L", localAddress + ":127.0.0.1:" + remotePort,
    ], [], "inherit");
    return waitForSsh(child);
  });
}

export function openSshStream(sshOptions, remotePort) {
  return startSsh({ ...sshOptions, batch: true }, [
    "-T",
    ...keepAlive,
    "-W", "127.0.0.1:" + remotePort,
  ], [], ["pipe", "pipe", "inherit"]);
}
