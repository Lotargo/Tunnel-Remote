import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import { z } from "zod";
import { WorkspaceJournal } from "./agent-workspace-journal.mjs";
import { WorkspaceBroker, workspaceError } from "./agent-workspace-broker.mjs";
import { WorkspaceRuntimes } from "./agent-workspace-runtimes.mjs";
import { workspaceTools } from "./agent-workspace-tools.mjs";

export const workspaceDirectory = () => resolve(process.env.TUNNEL_REMOTE_DATA_DIR || join(homedir(), ".tunnel-remote"), "agent-workspace");
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const proofData = (binding, workspace) => Buffer.from(`Tunnel Remote Workspace v1\n${binding}\n${workspace}`);

export async function workspaceHello(binding, workspace) {
  const directory = workspaceDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, "device-key.pem");
  try {
    const { privateKey } = generateKeyPairSync("ed25519");
    await writeFile(file, privateKey.export({ type: "pkcs8", format: "pem" }), { flag: "wx", mode: 0o600 });
  } catch (error) { if (error.code !== "EEXIST") throw error; }
  const privateKey = createPrivateKey(await readFile(file));
  const publicKey = createPublicKey(privateKey).export({ type: "spki", format: "der" });
  return { type: "hello", workspace, key: publicKey.toString("base64url"), signature: sign(null, proofData(binding, workspace), privateKey).toString("base64url") };
}

export function verifyWorkspaceHello(input, binding) {
  const hello = z.strictObject({ type: z.literal("hello"), workspace: hex,
    key: z.string().regex(/^[A-Za-z0-9_-]+$/).max(100), signature: z.string().regex(/^[A-Za-z0-9_-]+$/).max(100) }).parse(input);
  const raw = Buffer.from(hello.key, "base64url");
  const key = createPublicKey({ key: raw, type: "spki", format: "der" });
  if (key.asymmetricKeyType !== "ed25519" || !verify(null, proofData(binding, hello.workspace), key, Buffer.from(hello.signature, "base64url"))) throw new Error("Invalid workspace identity");
  return { owner: createHash("sha256").update(raw).digest("hex"), workspace: hello.workspace };
}

export function workspaceOutput(operation, result) {
  if (result.isError) throw new Error("TOOL_DENIED");
  const text = result.content.filter(item => item.type === "text").map(item => item.text).join("\n").slice(0, 262144);
  if (!["computer_screenshot", "browser_screenshot", "client_view_image"].includes(operation)) return text;
  const image = result.content.find(item => item.type === "image" && ["image/png", "image/jpeg"].includes(item.mimeType));
  if (!image || typeof image.data !== "string" || image.data.length > 7 * 1024 * 1024 ||
      !image.data.startsWith(image.mimeType === "image/png" ? "iVBORw0KGgo" : "/9j/") || !/^[a-zA-Z0-9+/]+={0,2}$/.test(image.data)) throw new Error("TOOL_DENIED");
  return { text, imageUrl: "data:" + image.mimeType + ";base64," + image.data };
}

function mcpTransport(channel, signal) {
  const buffer = new ReadBuffer({ maxBufferSize: 8 * 1024 * 1024 });
  const transport = {
    async start() {
      channel.stdout.on("data", data => {
        try { buffer.append(data); for (let message; (message = buffer.readMessage()) !== null;) transport.onmessage?.(message); }
        catch (error) { transport.onerror?.(error); void transport.close(); }
      });
      channel.stdout.once("end", () => transport.onclose?.());
      signal.addEventListener("abort", () => transport.onclose?.(), { once: true });
    },
    async send(message) {
      signal.throwIfAborted();
      await new Promise((resolve, reject) => channel.stdin.write(serializeMessage(message), error => error ? reject(error) : resolve()));
    },
    async close() { transport.onclose?.(); },
  };
  return transport;
}

const request = z.strictObject({ type: z.literal("request"), id: z.uuid(), command: z.unknown() });
const diagnostic = error => {
  if (process.env.TR_WORKSPACE_DIAGNOSTICS === "1") console.error("Workspace diagnostic:", String(error?.message ?? error)
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]").replace(/\b[A-Za-z0-9_-]{48,}\b/g, "[redacted]").slice(0, 500));
};

export class WorkspaceLinkServer {
  constructor({ channel, binding, signal, fail, runtimes }) {
    Object.assign(this, { channel, binding, signal, fail, runtimes });
    this.client = new Client({ name: "tunnel-workspace", version: "1" });
    signal.addEventListener("abort", () => { void this.close(); }, { once: true });
  }
  send(message) { if (!this.signal.aborted) this.channel.sendWorkspace(message); }
  async receive(input) {
    if (this.signal.aborted) return;
    if (!this.broker) {
      if (this.starting) return this.fail();
      this.starting = true;
      try {
        const { owner, workspace } = verifyWorkspaceHello(input, this.binding);
        await this.client.connect(mcpTransport(this.channel, this.signal), { timeout: 30000 });
        const { tools } = await this.client.listTools();
        const full = tools.some(tool => tool.name === "fs_drives") && tools.some(tool => tool.name === "shell_exec");
        const names = tools.map(tool => tool.name).filter(name => Object.hasOwn(workspaceTools, name) &&
          (full || ["remote_info", "remote_list", "remote_read"].includes(name)));
        const directory = workspaceDirectory();
        await mkdir(directory, { recursive: true, mode: 0o700 });
        this.signal.throwIfAborted();
        this.journal = new WorkspaceJournal(join(directory, "journal.sqlite"));
        this.runtimes ??= new WorkspaceRuntimes(directory);
        this.broker = new WorkspaceBroker({ journal: this.journal, runtimes: this.runtimes,
          owner, device: owner, workspace, names, signal: this.signal, emit: event => this.send({ type: "event", event }),
          call: async ({ operation, args, sessionId }, signal) => {
            if (!names.includes(operation)) throw new Error("TOOL_DENIED");
            const input = operation.startsWith("browser_") ? { ...args, session: sessionId } : args;
            const timeout = operation === "shell_exec" ? args.timeoutMs + 10000 : 130000;
            const result = await this.client.callTool({ name: operation, arguments: input }, undefined, { timeout, signal });
            return workspaceOutput(operation, result);
          },
        });
        this.send({ type: "ready", tools: names });
      } catch (error) { diagnostic(error); this.fail(); }
      return;
    }
    const parsed = request.safeParse(input);
    if (!parsed.success) return this.fail();
    const { id, command } = parsed.data;
    try { this.send({ type: "response", id, result: await this.broker.request(command, id) }); }
    catch (error) { diagnostic(error); this.send({ type: "response", id, error: workspaceError(error) }); }
  }
  async close() {
    await this.broker?.close();
    await this.runtimes?.close?.().catch(() => {});
    await this.client.close().catch(() => {});
    this.journal?.close();
    this.journal = undefined;
  }
}
