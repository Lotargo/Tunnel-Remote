import { open, readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { extensionTools } from "./agent-workspace-tools.mjs";

const serversSchema = z.record(z.string().regex(/^[\w.-]{1,128}$/), z.strictObject({
  command: z.string().refine(isAbsolute),
  args: z.array(z.string()).optional(),
  cwd: z.string().refine(isAbsolute).optional(),
  env: z.record(z.string(), z.string()).optional(),
}));

async function listSkills(home) {
  const skills = [];
  for (const dir of [".agents", ".codex"]) {
    const root = join(home, dir, "skills");
    for (const item of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!item.isDirectory() || item.name.startsWith(".")) continue;
      const path = join(root, item.name, "SKILL.md");
      if ((await stat(path).catch(() => null))?.isFile()) skills.push({ name: item.name, path });
    }
  }
  return skills;
}

async function viewImage({ path }) {
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 5 * 1024 * 1024) throw new Error("Image too large");
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== info.size || (buffer.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" &&
        buffer.subarray(0, 3).toString("hex") !== "ffd8ff")) throw new Error("Expected PNG or JPEG");
    return buffer;
  } finally { await file.close(); }
}

// Configured only by the working PC. No executable, environment or address
// can be supplied in the model's calls. Don't import the agent owner's config.
export async function registerWorkspaceExtensions(tool, home = homedir(),
  directory = process.env.TUNNEL_REMOTE_DATA_DIR || join(home, ".tunnel-remote")) {
  const register = (name, run) => {
    const spec = extensionTools[name];
    tool(name, spec.description, spec.schema.shape, !spec.mutation, run);
  };
  register("client_skills", () => listSkills(home));
  register("client_view_image", viewImage);
  const file = join(directory, "agent-workspace", "mcp-servers.json");
  const raw = await readFile(file, "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!raw) return;
  const servers = new Map(Object.entries(serversSchema.parse(JSON.parse(raw.replace(/^\uFEFF/, "")))));
  const clients = new Map(), starting = new Map();
  let stopped = false;
  async function connect(server, signal) {
    signal.throwIfAborted();
    if (stopped || !servers.has(server)) throw new Error("Unknown client server");
    if (starting.has(server)) await starting.get(server);
    signal.throwIfAborted();
    if (stopped) throw new Error("Disconnected");
    if (!clients.has(server)) {
      const client = new Client({ name: "tunnel-workspace-client", version: "1" });
      clients.set(server, client);
      client.onclose = () => { if (clients.get(server) === client) clients.delete(server); };
      try {
        const pending = client.connect(new StdioClientTransport({ ...servers.get(server), stderr: "ignore" }), { signal, timeout: 30000 });
        starting.set(server, pending);
        await pending;
        signal.throwIfAborted();
        if (stopped) throw new Error("Disconnected");
      } catch (error) {
        clients.delete(server);
        await client.close().catch(() => {});
        throw error;
      } finally { starting.delete(server); }
    }
    return clients.get(server);
  }
  register("client_mcp_list", async ({ server }, signal) => {
    if (!server) return [...servers.keys()];
    const client = await connect(server, signal);
    const result = await client.listTools({}, { signal, timeout: 30000 });
    return result.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  });
  register("client_mcp_call", async ({ server, tool: name, json }, signal) => {
    const args = z.record(z.string(), z.unknown()).parse(JSON.parse(json));
    const client = await connect(server, signal);
    const response = await client.callTool({ name, arguments: args }, undefined, { signal, timeout: 120000 });
    return { isError: !!response.isError, text: response.content.filter(item => item.type === "text")
      .map(item => item.text).join("\n").slice(0, 131072) };
  });
  return async () => {
    stopped = true;
    await Promise.allSettled([...clients.values()].map(client => client.close()));
    clients.clear();
  };
}
