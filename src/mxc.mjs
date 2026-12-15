import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { isSea } from "node:sea";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { filterMatches, inside } from "./workspace.mjs";
import { describeSessionTools } from "./opencode.mjs";

const matches = z.object({ entries: z.array(z.object({ path: z.string().max(1024) })).max(30) });
const info = z.object({ opencode: z.string().regex(/^2\.\d+\.\d+$/) });

export function mxcOptions(home, source = process.env) {
  // Some MCP hosts pass SystemRoot but omit SystemDrive, required by MXC.
  const systemRoot = source.SystemRoot || source.windir;
  const env = {
    CODEX_HOME: home, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    TEMP: home, TMP: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home,
    XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_DISABLE_MODELS_FETCH: "true", SYSTEMROOT: systemRoot, PATH: source.PATH,
    SYSTEMDRIVE: source.SystemDrive || parse(systemRoot).root.slice(0, 2),
  };
  // :workspace resolves against disposable state, not the user's project.
  const args = ["-c", "windows.sandbox=mxc", "sandbox", "--include-managed-config",
    "--permission-profile", ":workspace", "--"];
  return { cwd: home, env, args };
}

// Codex reads this generated profile only from the private, disposable CODEX_HOME.
// The project is never the launch directory. Only build adds it to writable roots.
export async function workerOptions(home, { harness: { root }, opencode, profilePath }) {
  const options = mxcOptions(home);
  const writable = [];
  if (opencode.mode === "build") writable.push(root);
  if (opencode.sandbox.persist) {
    const key = createHash("sha256").update(JSON.stringify([root, opencode.mode])).digest("hex");
    const data = profilePath + ".mxc-state-" + key.slice(0, 24);
    if (inside(root, data) || inside(data, root)) throw new Error("Overlapping directories");
    await mkdir(data, { mode: 0o700 }).catch(error => {
      if (error.code !== "EEXIST") throw error;
    });
    const stat = await lstat(data);
    if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(data) !== data) {
      throw new Error("Invalid state directory");
    }
    writable.push(data);
    options.env.XDG_DATA_HOME = data;
  }
  const loopback = opencode.sandbox.network === "loopback";
  if (loopback) options.env.TR_MXC_REQUIRE_PROXY = "1";
  if (writable.length || loopback) {
    const config = [
      ...(loopback ? ["[features]", "network_proxy = true"] : []),
      "[permissions.tunnel]", 'extends = ":workspace"', "[permissions.tunnel.workspace_roots]",
      ...writable.map(path => JSON.stringify(path) + " = true"),
      ...(loopback ? ["[permissions.tunnel.network]", "enabled = true", "allow_local_binding = true",
        "[permissions.tunnel.network.domains]", '"127.0.0.1" = "allow"'] : []), "",
    ].join("\n");
    await writeFile(join(home, "config.toml"), config, { flag: "wx" });
    options.args[options.args.indexOf(":workspace")] = "tunnel";
  }
  return options;
}

// Keep the HTTP client and its credentials on the same side of MXC as OpenCode.
// Only explicitly registered, schema-checked calls cross the boundary.
export function registerMxc(config, lifetime, tool, fileTool, unavailable) {
  const { root, executable, codex } = config.harness;
  const { mode, sessionID } = config.opencode;
  const enabledTools = [];
  const worker = { state: "pending", version: null };
  const client = new Client({ name: "tunnel-remote-mxc", version: "1" });
  let starting, home, parent, closing;
  function stop() {
    worker.state = lifetime.aborted ? "revoked" : "unavailable";
    worker.version = null;
    if (!lifetime.aborted) unavailable();
    closing ??= Promise.resolve().then(async () => {
      await client.close().catch(() => {});
      await starting?.catch(() => {});
      if (home && dirname(home) === parent && await realpath(home).catch(() => null) === home) {
        await rm(home, { recursive: true, force: true, maxRetries: 5 });
      }
    }).catch(() => {});
  }
  client.onclose = stop;
  lifetime.addEventListener("abort", stop, { once: true });

  async function start() {
    parent = await realpath(tmpdir());
    home = await mkdtemp(join(parent, "tr-mxc-"));
    lifetime.throwIfAborted();
    const { cwd, env, args } = await workerOptions(home, config);
    const { stdout } = await promisify(execFile)(codex, ["--version"], {
      cwd: home, env, windowsHide: true, timeout: 5000, signal: lifetime, maxBuffer: 4096,
    });
    const version = /^codex-cli 0\.(\d+)\.\d+$/.exec(stdout.trim());
    if (!version || Number(version[1]) < 170) throw new Error("Unsupported Codex CLI");
    const file = join(home, "worker.json");
    await writeFile(file, JSON.stringify({
      access: "agent", files: fileTool ? { workspace: root, mode: "list" } : undefined,
      opencode: { executable, workspace: root, mode, sessionID },
      permissions: { enabledTools, default: "allow" },
    }), { flag: "wx" });
    lifetime.throwIfAborted();
    const launcher = isSea() ? [process.execPath] : [process.execPath, resolve(process.argv[1])];
    await client.connect(new StdioClientTransport({
      command: codex, cwd, env, stderr: "ignore", maxBufferSize: 1024 * 1024,
      args: [...args, ...launcher, "mcp", "--config", file],
    }), { timeout: 15000, signal: lifetime });
  }

  function forward(register, name, description, schema, readOnly) {
    enabledTools.push(name);
    register(name, description, schema, readOnly, async (args, signal) => {
      let result;
      try {
        if (closing) throw new Error("Worker closed");
        starting ??= start();
        await starting;
        signal.throwIfAborted();
        result = await client.callTool({ name, arguments: args }, undefined, { timeout: 38000, signal });
        const status = await client.callTool({ name: "remote_info", arguments: {} }, undefined, { timeout: 5000, signal });
        const { opencode } = info.parse(JSON.parse(status.content[0].text));
        if (closing) throw new Error("Worker closed");
        worker.version = opencode;
        worker.state = "running";
      } catch {
        if (!signal.aborted || !worker.version) stop();
        throw Object.assign(new Error("MXC unavailable"), { code: "ERR_MXC" });
      }
      // An application error (e.g. status before open) is not a lost sandbox.
      if (result.isError) throw new Error("OpenCode operation failed");
      const data = JSON.parse(result.content[0].text);
      return name === "remote_find" ? filterMatches(root, matches.parse(data).entries) : data;
    });
  }
  if (fileTool) forward(fileTool, "remote_find", "Find project entries by name with OpenCode inside MXC. Up to 30 matches.",
    { query: z.string().trim().min(1).max(200) }, true);
  if (mode !== "tools") describeSessionTools((name, ...spec) => {
    if (name !== "opencode_send" || config.opencode.sandbox.network === "loopback") forward(tool, name, ...spec);
  });
  return worker;
}
