import { createInterface } from "node:readline";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { PairSession } from "../../src/pairing.mjs";
import { Devices } from "../../src/devices.mjs";
import { runMcp } from "../../src/mcp.mjs";
import { edit } from "./editor.mjs";
import { localControls } from "./local-controls.mjs";

if (process.argv[2] === "mcp" && process.argv[3] === "--config") {
  await runMcp(process.argv[4], process.argv[6]);
} else {
  start();
}

function start() {
  const send = event => process.stdout.write(JSON.stringify(event) + "\n");
  const projects = realpathSync(process.cwd());
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const valid = name => typeof name === "string" && /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,62}$/u.test(name);
  const list = () => readdirSync(projects, { withFileTypes: true })
    .filter(item => item.isDirectory() && valid(item.name)).map(item => item.name).sort();
  const version = git("--version");
  let session, command;
  const preset = full => ({ action:"host", internet:true, workspace:true, project:process.cwd(),
    ...(full === true ? {full:true} : {folder:process.cwd()}) });
  function host(options,link) {
    if (options.action!=="host" || command || session) throw Error();
    const pair = session = new PairSession(message => {
      if (pair.closed) session = null;
      send({ ...message, pairing: !pair.closed });
    },devices,link);
    pair.localControls = localControls(process.cwd(), options.full === true, pair.controller.signal);
    void pair.start(options).catch(() => pair.stop("failed"));
  }
  const devices=new Devices({send,start:host,busy:()=>!!session || !!command,mobile:true});
  function select(name, create = false, demo = false) {
    if (!valid(name)) throw Error();
    const dir = join(projects, name);
    if (create) mkdirSync(dir);
    if (realpathSync(dir) !== dir) throw Error();
    process.chdir(dir);
    if (create) {
      git("init", "-b", "main");
      if (demo) {
        writeFileSync("sum.mjs", "export const sum = (a, b) => a + b;\n", { flag: "wx" });
        writeFileSync("sum.test.mjs", 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "./sum.mjs";\ntest("sum", () => assert.equal(sum(2, 3), 5));\n', { flag: "wx" });
        git("add", "sum.mjs", "sum.test.mjs");
        git("-c", "user.name=Tunnel Workspace", "-c", "user.email=demo@localhost", "commit", "-m", "Add sum example");
      }
    }
    send({ state: "ready", name, projects: list(), node: process.version, git: version });
  }
  const names = list();
  select(names.includes(process.argv[2]) ? process.argv[2] : names[0] || "hello-android", !names.length, !names.length);

  const input = createInterface({ input: process.stdin });
  input.on("line", line => {
    try {
      const request = JSON.parse(line);
      const { action, name, text, full } = request;
      if (action === "devices") return void devices.ready.then(() => {
        // A recreated launcher needs a fresh snapshot, without replaying one-time passwords.
        if (request.command?.op === "open" && devices.data) return devices.show();
        return devices.command(request.command, preset(full));
      });
      if (action === "stop") { devices.stop(); return session?.stop(); }
      if (action === "confirm") return void session?.confirm(false,request.remember===true).catch(() => session?.stop("failed"));
      if (session || command) return;
      if (["list", "read", "save"].includes(action)) {
        try { send(edit(process.cwd(), request)); }
        catch { send({ state: "fileError", action }); }
        return;
      }
      if (action === "open" || action === "create") return select(name, action === "create");
      if (action === "shell" && typeof text === "string" && text.length <= 8192) {
        command = execFile("/system/bin/sh", ["-c", text], { timeout: 60000, maxBuffer: 65536 },
          (err, stdout, stderr) => {
            command = null;
            send({ state: "output", text: stdout + stderr, exit: err?.code ?? (err ? 1 : 0) });
          });
        command.stdin.end();
      }
      if (action === "host" && !devices.link) { devices.retry=null; host(preset(full)); }
    } catch { send({ state: "invalid" }); }
  });
  input.on("close", () => {
    devices.close();
    command?.kill();
    session?.stop();
  });
}
