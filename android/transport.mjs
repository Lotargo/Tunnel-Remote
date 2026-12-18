// Local JSON-RPC. The executable, session and workspace belong to the PC operator.
import { spawn } from "node:child_process";
import { Duplex } from "node:stream";
import WebSocket from "ws";
import { existsSync } from "node:fs";
import { join } from "node:path";

// Other clients on a shared server retain ownership of their outstanding decisions.
export const OBSERVE_ONLY = Symbol("observe");

function executable(name) {
  if (process.platform !== "win32") return name;
  const modules = join(process.env.APPDATA, "npm", "node_modules");
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  const npm = name === "codex" ? join(modules, "@openai/codex/node_modules/@openai",
    "codex-win32-" + process.arch, "vendor", arch + "-pc-windows-msvc/bin/codex.exe")
    : join(modules, "opencode-ai/bin/opencode.exe");
  if (name !== "agy" && existsSync(npm)) return npm;
  return name + ".exe";
}

export function startTransport(provider, cwd = process.cwd(), launch) {
  const codex = provider === "codex" || provider === "codex-live";
  if (!codex && !["opencode","agy"].includes(provider)) throw new Error("Неизвестный агент.");
  const args = codex ? ["app-server"] : ["acp"];
  if (provider === "codex-live") {
    args.push("proxy");
    if (process.env.TR_CODEX_SOCKET) args.push("--sock",process.env.TR_CODEX_SOCKET);
  }
  const child = spawn(launch?.command ?? executable(codex ? "codex" : provider), launch?.args ?? args,
    { cwd, env:launch?.env, windowsHide:true, shell:false, stdio:["pipe","pipe",launch?.stderr ?? "ignore"] });
  if (launch?.onStderr && child.stderr) child.stderr.setEncoding("utf8").on("data", launch.onStderr);
  const pending = new Map();
  const childExited = new Promise(resolve => child.once("close", resolve));
  // "app-server proxy" tunnels the local socket byte-for-byte, including the WS handshake.
  // HTTP uses only the spawned process pipes. No TCP listener and no network fallback.
  const ws = provider === "codex-live" ? new WebSocket("ws://localhost/", {
    createConnection:() => Duplex.from({readable:child.stdout,writable:child.stdin}),
    maxPayload:8 * 1024 * 1024, perMessageDeflate:false, handshakeTimeout:8000,
  }) : null;
  let nextId = 0, closed = false, buffer = "";
  const send = data => {
    if (closed) return;
    const body = JSON.stringify({jsonrpc:"2.0", ...data});
    if (!ws) child.stdin.write(body + "\n");
    else if (ws.readyState === WebSocket.CONNECTING) ws.once("open", () => ws.send(body));
    else if (ws.readyState === WebSocket.OPEN) ws.send(body);
  };
  const rpc = {
    childExited,
    request(method, params, timeout = 30000) {
      return new Promise((resolve, reject) => {
        if (closed) return reject(new Error("Канал агента закрыт."));
        const id = ++nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("Истекло время ожидания " + method));
        }, timeout);
        pending.set(id, {resolve,reject,timer,method});
        send({method,params,id});
      });
    },
    notify(method,params) { send({method,params}); },
    close() {
      if (closed) return;
      closed = true;
      for (const {timer,reject} of pending.values()) {
        clearTimeout(timer);
        reject(new Error("Канал агента закрыт."));
      }
      pending.clear();
      const shutdown = () => {
        child.stdin.end();
        if (!launch?.gracefulCloseMs) return child.kill();
        const timer = setTimeout(() => child.kill(), launch.gracefulCloseMs);
        timer.unref();
        childExited.then(() => clearTimeout(timer));
      };
      if (ws?.readyState === WebSocket.OPEN) {
        ws.once("close",shutdown);
        ws.close();
        setTimeout(() => { ws.terminate(); shutdown(); },1000).unref();
      } else {
        ws?.terminate();
        shutdown();
      }
      rpc.onclose?.();
    },
  };
  function receive({ id, method, params, result, error }) {
    if (method) {
      if (id === undefined) return rpc.event?.(method, params);
      if (!rpc.permission && ws) return;
      Promise.resolve().then(() => rpc.permission?.(method, params)).then(result => {
        if (result === OBSERVE_ONLY) return;
        if (result === undefined) throw new Error();
        send({id,result});
      }).catch(() => send({id,error:{code:-32601,message:"Not available in this client"}}));
    } else if (pending.has(id)) {
      const match = pending.get(id);
      pending.delete(id);
      clearTimeout(match.timer);
      if (error) {
        try { launch?.onRpcError?.(match.method,error); } catch { /* diagnostic callback */ }
        const failure = new Error("Запрос агента отклонён (" + error.code + ").");
        failure.code = error.code;
        match.reject(failure);
      } else match.resolve(result);
    }
  }
  if (ws) {
    ws.on("error",rpc.close).on("close",rpc.close).on("message", data => {
      try { receive(JSON.parse(data.toString())); } catch { rpc.close(); }
    });
  } else child.stdout.setEncoding("utf8").on("data", chunk => {
    try {
      buffer += chunk;
      if (buffer.length > 8 * 1024 * 1024) return rpc.close();
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) if (line.trim()) receive(JSON.parse(line));
    } catch { rpc.close(); }
  });
  for (const stream of [child, child.stdout, child.stdin]) stream.on("error", rpc.close);
  child.once("exit", rpc.close);
  return rpc;
}

export async function initialize(rpc, provider, capabilities = {}) {
  const info = { name:"tunnel_assistant", title:"Tunnel Assistant", version:"0.3.0" };
  if (provider.startsWith("codex")) {
    await rpc.request("initialize", { clientInfo:info, capabilities }, 12000);
    rpc.notify("initialized", {});
    return;
  }
  const reply = await rpc.request("initialize", { protocolVersion:1, clientInfo:info, clientCapabilities:{} }, 12000);
  if (reply.protocolVersion !== 1) throw new Error("Неизвестная версия ACP.");
  return reply.agentCapabilities;
}
