// Runs only inside the private lab container. The Unix socket is local to it.
import { createServer, createConnection } from "node:net";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { chmod, readFile } from "node:fs/promises";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const socketPath =
  process.env.TR_WORKSPACE_SOCKET || "/tmp/tunnel-workspace-mcp.sock";
const token = process.env.TR_WORKSPACE_BRIDGE_SECRET;
const argsSchema = z.strictObject({ operation: z.enum(["write", "read"]) });
const workspace = process.argv[2]?.startsWith("workspace-");
const requestSchema = z.strictObject({ name: z.string().max(64), args: z.record(z.string(), z.unknown()) });

if (["bridge", "workspace-bridge"].includes(process.argv[2])) {
  const pending = new Map();
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    const lines = createInterface({ input: socket });
    lines.once("line", (line) => {
      try {
        if (line.length > (workspace ? 512 * 1024 : 1024)) throw new Error();
        const request = JSON.parse(line);
        if (token && request.token !== token) throw new Error();
        const args = (workspace ? requestSchema : argsSchema).parse(token ? request.args : request);
        const id = randomUUID();
        pending.set(id, socket);
        socket.once("close", () => pending.delete(id));
        process.stdout.write(JSON.stringify({ id, args }) + "\n");
      } catch {
        socket.end(JSON.stringify({ error: "Invalid operation" }) + "\n");
      }
    });
  });
  const input = createInterface({ input: process.stdin });
  input.on("line", (line) => {
    try {
      const response = JSON.parse(line);
      const socket = pending.get(response.id);
      if (socket) {
        pending.delete(response.id);
        socket.end(JSON.stringify(response) + "\n");
      }
    } catch {}
  });
  input.once("close", () => {
    for (const socket of pending.values()) socket.destroy();
    server.close();
  });
  server.listen(socketPath, async () => {
    if (process.platform !== "win32") await chmod(socketPath, 0o600);
    process.stdout.write('{"ready":true}\n');
  });
} else if (process.argv[2] === "workspace-mcp") {
  const tools = JSON.parse(await readFile("/state/tools.json", "utf8"));
  const server = new Server({ name: "tunnel-workspace", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const reply = await new Promise((resolve, reject) => {
      const socket = createConnection(socketPath, () =>
        socket.write(JSON.stringify({ name: params.name, args: params.arguments ?? {} }) + "\n"),
      );
      socket.setTimeout(760000, () => socket.destroy(new Error("Bridge timeout")));
      socket.once("error", reject);
      createInterface({ input: socket }).once("line", line => {
        socket.destroy();
        try { resolve(JSON.parse(line)); } catch { reject(new Error("Invalid response")); }
      });
    }).catch(() => ({ error: "Client unavailable" }));
    if (/^data:image\/(png|jpeg);base64,/.test(reply.output?.imageUrl)) {
      return { content: [{ type: "text", text: reply.output.text || "Screenshot" },
        { type: "image", mimeType: reply.output.imageUrl.split(";")[0].slice(5), data: reply.output.imageUrl.split(",")[1] }] };
    }
    return { isError: !!reply.error, content: [{ type: "text", text: reply.error ?? reply.output }] };
  });
  await server.connect(new StdioServerTransport());
} else if (process.argv[2] === "mcp") {
  const server = new McpServer({
    name: "tunnel-workspace-lab",
    version: "1.0.0",
  });
  server.registerTool(
    "tunnel_remote_probe",
    {
      description:
        "Run or read the controlled fixture command on the attached Windows client via Tunnel Remote.",
      inputSchema: argsSchema,
    },
    async (args) => {
      const reply = await new Promise((resolve, reject) => {
        const socket = createConnection(socketPath, () =>
          socket.write(JSON.stringify(token ? { token, args } : args) + "\n"),
        );
        socket.setTimeout(30000, () =>
          socket.destroy(new Error("Bridge timeout")),
        );
        socket.on("error", reject);
        createInterface({ input: socket }).once("line", (line) => {
          socket.destroy();
          try {
            resolve(JSON.parse(line));
          } catch {
            reject(new Error("Invalid response"));
          }
        });
      }).catch(() => ({ error: "Remote device unavailable" }));
      return {
        isError: !!reply.error,
        content: [{ type: "text", text: reply.error ?? reply.output }],
      };
    },
  );
  await server.connect(new StdioServerTransport());
} else throw new Error("Expected bridge or mcp");
