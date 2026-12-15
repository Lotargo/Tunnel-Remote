import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { relative } from "node:path";
import { realpath } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { filterMatches } from "./workspace.mjs";

export async function startOpenCode({ opencode, workspace }, lifetime) {
  lifetime?.throwIfAborted();
  const password = randomBytes(32).toString("base64url");
  const child = spawn(opencode, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: workspace,
    env: { ...process.env, OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: password },
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const closed = new AbortController();
  const close = () => {
    closed.abort();
    if (child.exitCode === null && !child.killed) child.kill();
  };
  child.on("exit", () => closed.abort());
  child.on("error", () => closed.abort());
  process.once("exit", close);
  lifetime?.addEventListener("abort", close, { once: true });
  child.once("close", () => {
    process.off("exit", close);
    lifetime?.removeEventListener("abort", close);
  });
  try {
    const address = await new Promise((resolve, reject) => {
      const lines = createInterface({ input: child.stdout });
      const timer = setTimeout(() => reject(new Error("OpenCode startup timeout")), 20000);
      lines.on("line", (line) => {
        const match = /^server listening on (http:\/\/127\.0\.0\.1:\d+)\/?$/.exec(line.trim());
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      lines.once("close", () => {
        clearTimeout(timer);
        reject(new Error("OpenCode stopped"));
      });
    });
    const anonymous = await fetch(address + "/api/info", {
      redirect: "error", signal: AbortSignal.any([closed.signal, AbortSignal.timeout(5000)]),
    });
    await anonymous.body?.cancel();
    if (anonymous.status !== 401) throw new Error("OpenCode must require authentication");
    const authorization = "Basic " + Buffer.from("opencode:" + password).toString("base64");
    async function request(path, body, signal) {
      const response = await fetch(address + "/api" + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.any([closed.signal, AbortSignal.timeout(15000), ...(signal ? [signal] : [])]),
      });
      if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) {
        await response.body?.cancel();
        throw new Error("OpenCode HTTP " + response.status);
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) throw new Error("OpenCode response too large");
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }
    const { version } = await request("/info");
    if (!/^2\./.test(version)) throw new Error("OpenCode v2 required");
    const location = await request("/location");
    if (relative(workspace, await realpath(location.directory))) throw new Error("Wrong workspace");
    lifetime?.throwIfAborted();
    return { request, close, version, closed: closed.signal };
  } catch {
    close();
    throw new Error("Не удалось запустить OpenCode v2 в выбранном проекте.");
  }
}

function publicMessage({ id, type, payload, content, finish }) {
  if (type === "assistant") {
    const text = (content ?? []).filter(part => part.type === "text").map(part => part.text).join("\n");
    return { id, type, finish, text: text.slice(0, 8000), truncated: text.length > 8000 };
  }
  if (type === "user" && typeof payload?.text === "string") {
    return { id, type, text: payload.text.slice(0, 8000), truncated: payload.text.length > 8000 };
  }
  return { id, type };
}

// The MCP peer never supplies a session ID, a URL, a model or permission overrides.
export function bindSession({ workspace, sessionID, mode }, request) {
  // Session rules come after agent rules in v2. Never grant an action here.
  const permissions = mode && ["external_directory", "shell", "subagent", ...(mode === "plan" ? ["edit"] : [])]
    .map(action => ({ action, resource: "*", effect: "deny" }));
  let id = sessionID;
  let opening;
  async function check(session) {
    if (!/^ses_[a-zA-Z0-9]+$/.test(session?.id) || (id && session.id !== id) ||
        relative(workspace, await realpath(session.location.directory))) {
      throw new Error("Unexpected OpenCode session");
    }
    if (mode && (session.agent !== mode || session.parentID || session.time?.archived ||
        !isDeepStrictEqual(session.permissions, permissions))) {
      throw new Error("Unexpected OpenCode agent or permissions");
    }
    return session;
  }
  async function current(signal) {
    if (!id) throw new Error("Open a session first");
    return check((await request("/session/" + id, undefined, signal)).data);
  }
  async function open(signal) {
    if (id) return { sessionID: (await current(signal)).id };
    const options = mode ? { agent: mode, permissions } : {};
    opening ??= request("/session", { title: "Tunnel Remote", ...options }, signal)
      .then(({ data }) => check(data)).finally(() => { opening = undefined; });
    id = (await opening).id;
    return { sessionID: id };
  }
  async function send(text, signal) {
    const session = (await current(signal)).id;
    const { data } = await request("/session/" + session + "/prompt", { text }, signal);
    return { sessionID: session, messageID: data.id, queued: true };
  }
  async function status(signal) {
    const info = await current(signal);
    const session = info.id;
    const path = "/session/" + session;
    const [messages, permissions] = await Promise.all([
      request(path + "/message?limit=20", undefined, signal),
      request(path + "/permission", undefined, signal),
    ]);
    const busy = (info.time?.busy ?? 0) > (info.time?.idle ?? 0);
    return {
      sessionID: session,
      ...(mode && { agent: mode, phase: permissions.data.length ? "waiting" : busy ? "busy" : "idle",
        outcome: busy ? undefined : info.outcome }),
      pendingPermissions: permissions.data.length,
      messages: messages.data.slice(-20).map(publicMessage),
    };
  }
  async function interrupt(signal) {
    const result = await request("/session/" + (await current(signal)).id + "/interrupt", {}, signal);
    return { interrupted: result.interrupted === true };
  }
  async function changes(signal) {
    const session = (await current(signal)).id;
    const { data } = await request("/session/" + session + "/diff", undefined, signal);
    const summary = { sessionID: session, files: data.length, additions: 0, deletions: 0 };
    for (const change of data) {
      if (!Number.isSafeInteger(change.additions) || !Number.isSafeInteger(change.deletions)) {
        throw new Error("Invalid diff");
      }
      summary.additions += change.additions;
      summary.deletions += change.deletions;
    }
    return summary;
  }
  return { open, send, status, interrupt, changes };
}

export function registerSession(tool, get, managed = false) {
  describeSessionTools((name, description, schema, readOnly, run) =>
    tool(name, description, schema, readOnly, async (args, signal) =>
      run(await get(signal), args, signal)), managed);
}

export function describeSessionTools(tool, managed = true) {
  tool("opencode_open", "Open the host-selected session or create one for this connection.",
    {}, false, (session, _, signal) => session.open(signal));
  tool("opencode_send", "Queue a task after opencode_open. May use paid inference and change files.",
    { text: z.string().trim().min(1).max(32000) }, false, (session, { text }, signal) => session.send(text, signal));
  tool("opencode_status", "Read recent messages and pending permission count after opencode_open.",
    {}, true, (session, _, signal) => session.status(signal));
  tool("opencode_interrupt", "Request interruption of this session's active task.",
    {}, false, (session, _, signal) => session.interrupt(signal));
  if (managed) {
    tool("opencode_changes", "Count files and lines changed during the latest session turn.",
      {}, true, (session, _, signal) => session.changes(signal));
  }
}

// One private OpenCode process per MCP connection. A failed operation is never
// replayed. A lost session backend requires a fresh MCP connection.
export function registerHarness(config, lifetime, tool, fileTool) {
  const { root: workspace, executable: opencode } = config.harness;
  const { mode, sessionID } = config.opencode;
  let starting, backend, session;
  async function get(signal) {
    signal.throwIfAborted();
    lifetime.throwIfAborted();
    starting ??= startOpenCode({ workspace, opencode }, lifetime);
    backend = await starting;
    signal.throwIfAborted();
    backend.closed.throwIfAborted();
    return backend;
  }
  if (mode !== "tools") {
    registerSession(tool, async signal => {
      const { request } = await get(signal);
      session ??= bindSession({ workspace, mode, sessionID }, request);
      return session;
    }, true);
  }
  if (fileTool) {
    fileTool("remote_find", "Find project entries by name using OpenCode, without running a model. Up to 30 matches.",
      { query: z.string().trim().min(1).max(200) }, true, async ({ query }, signal) => {
        const { request } = await get(signal);
        const { location, data } = await request("/fs/find?limit=100&query=" + encodeURIComponent(query), undefined, signal);
        if (relative(workspace, await realpath(location.directory))) throw new Error("Wrong workspace");
        return filterMatches(workspace, data);
      });
  }
  return () => backend && !backend.closed.aborted ? backend.version : null;
}
