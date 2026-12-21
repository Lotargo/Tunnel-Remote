import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const directory = await mkdtemp(join(tmpdir(), "tr-window-check-"));
const children = [];
const liveQuota = process.env.TR_WORKSPACE_WINDOW_TEST_QUOTA === "1";
function panel(name) {
  const child = spawn(process.env.TR_EXE || process.execPath,
    [...(process.env.TR_EXE ? [] : [resolve("src/cli.mjs")]), "panel-engine"], {
      env: { ...process.env, TR_RTC_LOOPBACK_ONLY: "1", TUNNEL_REMOTE_DATA_DIR: join(directory, name),
        ...(name === "agent" && liveQuota ? {} : { HOME: directory, USERPROFILE: directory }) },
      stdio: ["pipe", "pipe", "inherit"], windowsHide: true,
    });
  children.push(child);
  child.stdin.on("error", () => {});
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return {
    send: (action, fields = {}) => child.stdin.write(JSON.stringify({ action, ...fields }) + "\n"),
    next: async state => {
      const { value, done } = await lines.next();
      assert.equal(done, false);
      const message = JSON.parse(value);
      assert.equal(message.state, state);
      return message;
    },
  };
}
try {
  const project = join(directory, "project"); await mkdir(project);
  const host = panel("host"), agent = panel("agent");
  await Promise.all([host.next("ready"), agent.next("ready")]);
  host.send("host", { folder: project, bind: "127.0.0.1", workspace: true });
  await host.next("starting"); const { invite } = await host.next("inviting");
  agent.send("client", { invite, workspace: true }); await agent.next("starting");
  const [a, b] = await Promise.all([host.next("verify"), agent.next("verify")]);
  assert.equal(a.code, b.code);
  agent.send("confirm"); await agent.next("waiting");
  host.send("confirm"); await host.next("waiting");
  const [connected] = await Promise.all([host.next("connected"), agent.next("connected")]);
  const check = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass",
    "-File", resolve("scripts/check-workspace-window.ps1"), "-Dir", process.env.TR_WINDOW_TEST_DIR || ".local"], {
    env: { ...process.env, TUNNEL_REMOTE_DATA_DIR: join(directory, "view"), TR_WORKSPACE_WINDOW_TEST_URL: connected.workspaceUrl },
    stdio: "inherit", windowsHide: true,
  });
  const [code] = await once(check, "exit", { signal: AbortSignal.timeout(150000) }).catch(error => { check.kill(); throw error; });
  assert.equal(code, 0);
} finally {
  for (const child of children) child.stdin.end();
  await Promise.all(children.map(child => child.exitCode === null && !child.signalCode ?
    once(child, "close", { signal: AbortSignal.timeout(8000) }).catch(() => child.kill()) : null));
  await rm(directory, { recursive: true, force: true, maxRetries: 5 });
}
