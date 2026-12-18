import { createServer, request as httpRequest } from "node:http";
import { connect, BlockList } from "node:net";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { isSea } from "node:sea";

const blocked = new BlockList();
for (const [prefix, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
])
  blocked.addSubnet(prefix, bits);
// Some host VPNs synthesize DNS answers in the benchmarking range. Permit
// this only for an explicitly enabled lab and the approved provider names.
const benchmarkRange = new BlockList();
benchmarkRange.addSubnet("198.18.0.0", 15);
const domains = {
  codex: ["chatgpt.com", "openai.com"],
  agy: [
    "accounts.google.com",
    "oauth2.googleapis.com",
    "antigravity.google",
    "aicode.googleapis.com",
    "daily-cloudcode-pa.googleapis.com",
    "cloudcode-pa.googleapis.com",
    "businessaicode.googleapis.com",
    "storage.googleapis.com",
    "www.googleapis.com",
    "generativelanguage.googleapis.com",
  ],
  opencode: ["api.deepseek.com", "models.dev", "opencode.ai"],
  "opencode-google": [
    "generativelanguage.googleapis.com",
    "aiplatform.googleapis.com",
    "models.dev",
    "opencode.ai",
  ],
};

// Dedicated inference route. The upstream address and credential are supplied by
// the trusted launcher; the worker can only list models or request a completion.
export function inferenceHandler({ host, port, token, upstreamToken }) {
  if (
    !["127.0.0.1", "host.docker.internal"].includes(host) ||
    !Number.isInteger(port) || port < 1 || port > 65535 ||
    typeof token !== "string" || !token ||
    typeof upstreamToken !== "string" || !upstreamToken
  )
    throw new Error("Invalid private inference relay configuration");
  return async (request, response) => {
    const models = request.method === "GET" && request.url === "/v1/models";
    const completion =
      request.method === "POST" && request.url === "/v1/chat/completions";
    if (!models && !completion) return response.writeHead(403).end();
    if (request.headers.authorization !== "Bearer " + token)
      return response.writeHead(401).end();
    let size = 0;
    const chunks = [];
    try {
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) return response.writeHead(413).end();
        chunks.push(chunk);
      }
      if (models && size) return response.writeHead(400).end();
      const body = Buffer.concat(chunks);
      if (completion) JSON.parse(body.toString("utf8"));
      const upstream = httpRequest(
        {
          host,
          port,
          method: request.method,
          path: request.url,
          headers: {
            Authorization: "Bearer " + upstreamToken,
            ...(completion
              ? { "Content-Type": "application/json", "Content-Length": size }
              : {}),
          },
        },
        (reply) => {
          response.writeHead(reply.statusCode, {
            "Content-Type": reply.headers["content-type"] || "application/json",
          });
          reply.pipe(response);
        },
      );
      upstream.setTimeout(150000, () => upstream.destroy());
      upstream.on("error", () => {
        if (!response.headersSent) response.writeHead(502);
        response.end();
      });
      response.on("close", () => upstream.destroy());
      upstream.end(body);
    } catch {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    }
  };
}
async function upstreamConnect(upstream, hostname) {
  const socket = connect(upstream.port, upstream.host);
  socket.setTimeout(15000, () => socket.destroy(new Error("Upstream timeout")));
  await once(socket, "connect");
  socket.write(
    `CONNECT ${hostname}:443 HTTP/1.1\r\nHost: ${hostname}:443\r\nProxy-Authorization: Bearer ${upstream.token}\r\n\r\n`,
  );
  const reply = await new Promise((resolve, reject) => {
    let bytes = Buffer.alloc(0);
    const cleanup = () => {
      socket.removeListener("data", data);
      socket.removeListener("error", reject);
      socket.removeListener("close", closed);
    };
    const closed = () => {
      cleanup();
      reject(new Error("Upstream closed"));
    };
    const data = (chunk) => {
      bytes = Buffer.concat([bytes, chunk]);
      const end = bytes.indexOf("\r\n\r\n");
      if (end < 0 && bytes.length < 4096) return;
      cleanup();
      socket.pause();
      if (
        end < 0 ||
        !/^HTTP\/1\.[01] 200\b/.test(bytes.subarray(0, end).toString())
      )
        return reject(new Error("Upstream rejected"));
      if (bytes.length > end + 4) socket.unshift(bytes.subarray(end + 4));
      resolve(socket);
    };
    socket.on("data", data).once("error", reject).once("close", closed);
  }).catch((error) => {
    socket.destroy();
    throw error;
  });
  reply.setTimeout(0);
  return reply;
}

export function createProviderProxy({
  provider = "codex",
  syntheticDns = false,
  token,
  upstream,
  inference,
  log = () => {},
} = {}) {
  const allowed = (host) =>
    (domains[provider] ?? []).some(
      (domain) => host === domain || host.endsWith("." + domain),
    );
  const server = createServer(
    inference ? inferenceHandler(inference) : (_, response) => response.writeHead(403).end(),
  );
  server.on("connect", async (request, socket, head) => {
    socket.on("error", () => socket.destroy());
    let tunnel;
    const reject = () => {
      if (!socket.destroyed)
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    };
    try {
      const match = /^([a-z0-9.-]+):443$/i.exec(request.url);
      if (token && request.headers["proxy-authorization"] !== "Bearer " + token)
        return reject();
      if (!match || !allowed(match[1].toLowerCase())) {
        if (match) log("denied " + match[1]);
        return reject();
      }
      let address;
      if (!upstream) {
        ({ address } = await lookup(match[1], { family: 4 }));
        if (
          blocked.check(address) ||
          (!syntheticDns && benchmarkRange.check(address))
        ) {
          log("denied " + match[1]);
          return reject();
        }
      }
      if (socket.destroyed) return;
      tunnel = upstream
        ? await upstreamConnect(upstream, match[1])
        : connect(443, address);
      if (socket.destroyed) {
        tunnel.destroy();
        return;
      }
      if (!upstream) {
        tunnel.setTimeout(30000, () => tunnel.destroy());
        await once(tunnel, "connect");
      }
      tunnel.setTimeout(0);
      tunnel.once("error", () => {
        log("failed " + match[1]);
        socket.destroy();
      });
      tunnel.once("close", () => socket.destroy());
      socket.once("close", () => tunnel.destroy());
      log("allowed " + match[1]);
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) tunnel.write(head);
      tunnel.pipe(socket).pipe(tunnel);
    } catch {
      tunnel?.destroy();
      reject();
    }
  });
  return server;
}
// The proxy module is also bundled into the Windows application. In that case
// import.meta.main belongs to the bundled app, not this standalone script.
if (!isSea() && import.meta.main) {
  const upstream = process.env.TR_WORKSPACE_UPSTREAM_PORT
    ? {
        host: "host.docker.internal",
        port: Number(process.env.TR_WORKSPACE_UPSTREAM_PORT),
        token: process.env.TR_WORKSPACE_UPSTREAM_TOKEN,
      }
    : undefined;
  createProviderProxy({
    provider: process.env.TR_WORKSPACE_PROVIDER,
    syntheticDns: process.env.TR_WORKSPACE_ALLOW_SYNTHETIC_DNS === "1",
    upstream,
    inference: process.env.TR_WORKSPACE_INFERENCE_PORT
      ? {
          host: "host.docker.internal",
          port: Number(process.env.TR_WORKSPACE_INFERENCE_PORT),
          token: process.env.TR_WORKSPACE_INFERENCE_WORKER_TOKEN,
          upstreamToken: process.env.TR_WORKSPACE_INFERENCE_RELAY_TOKEN,
        }
      : undefined,
    log: console.log,
  }).listen(8080, "0.0.0.0");
}
