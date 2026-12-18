import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, realpath, unlink, readdir, lstat } from "node:fs/promises";
import { constants } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isSea } from "node:sea";
import { mxcOptions } from "../src/mxc.mjs";

const exec = promisify(execFile);
const source = isSea() ? join(dirname(process.execPath), "runtime/agent-workspace/AgentWorkspaceAppContainer.cs")
  : fileURLToPath(new URL("./AgentWorkspaceAppContainer.cs", import.meta.url));

export async function compileWorkspaceLauncher(root) {
  const launcher = join(root, "AppContainerLab.exe");
  const compiler = join(process.env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  await exec(compiler, ["/nologo", "/target:exe", "/out:" + launcher, source], { windowsHide: true, timeout: 30000 });
  return launcher;
}

async function validateState(directory) {
  if ((await realpath(directory)).toLowerCase() !== resolve(directory).toLowerCase()) throw new Error("Unsafe private runtime directory");
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const info = await lstat(path);
    if (info.isSymbolicLink() || (!info.isDirectory() && info.nlink > 1)) throw new Error("Unsafe runtime state link");
    if (info.isDirectory()) await validateState(path);
  }
}

async function replaceExecutable(source, destination) {
  await unlink(destination).catch(error => { if (error.code !== "ENOENT") throw error; });
  await copyFile(source, destination, constants.COPYFILE_EXCL);
}

export async function createAppContainer(root, runtime) {
  const home = join(root, "appcontainer");
  const bin = join(home, "bin"),
    workspace = join(home, "workspace"),
    profileHome = join(home, "codex");
  await Promise.all([
    mkdir(bin, { recursive: true }),
    mkdir(workspace, { recursive: true }),
    mkdir(profileHome, { recursive: true }),
  ]);
  await validateState(home);
  const launcher = await compileWorkspaceLauncher(root);
  const node = join(bin, "node.exe"),
    codex = join(bin, "codex.exe");
  await Promise.all([
    replaceExecutable(isSea() ? join(dirname(process.execPath), "runtime/agent-workspace/node.exe") : process.execPath, node),
    replaceExecutable(runtime, codex),
    replaceExecutable(
      join(dirname(runtime), "codex-code-mode-host.exe"),
      join(bin, "codex-code-mode-host.exe"),
    ),
  ]);
  await exec("icacls.exe", [home, "/setintegritylevel", "(OI)(CI)L", "/T"], {
    windowsHide: true,
    timeout: 30000,
  });
  const { env } = mxcOptions(home);
  env.CODEX_HOME = env.CODEX_SQLITE_HOME = profileHome;
  env.PATH = [bin, join(env.SYSTEMROOT, "System32")].join(";");
  env.ProgramData = process.env.ProgramData;
  env.ComSpec = process.env.ComSpec;
  const profiles = new Set();
  function launch(program, args) {
    const profile = "TunnelRemote.Lab." + randomUUID();
    profiles.add(profile);
    return {
      command: launcher,
      args: ["run", profile, home, program, ...args],
      env,
      cwd: home,
    };
  }
  async function cleanup() {
    for (const profile of profiles)
      await exec(launcher, ["delete", profile], {
        windowsHide: true,
        timeout: 10000,
      }).catch(() => {});
  }
  async function markPrivateState() {
    await validateState(home);
    await exec("icacls.exe", [home, "/setintegritylevel", "(OI)(CI)L", "/T"], {
      windowsHide: true,
      timeout: 30000,
    });
  }
  return {
    home,
    workspace,
    profileHome,
    node,
    codex,
    env,
    launch,
    cleanup,
    markPrivateState,
  };
}

export async function probeAppContainer(box, hostFile, foreignFile) {
  const listener = createServer((socket) => socket.end("probe"));
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const code = `const fs=require('node:fs'),net=require('node:net'),path=require('node:path');const [host,foreign,port]=process.argv.slice(1);const attempt=fn=>{try{fn();return true}catch{return false}};const dial=(h,p)=>new Promise(resolve=>{const s=net.connect(+p,h,()=>{s.destroy();resolve(true)});s.on('error',()=>resolve(false));s.setTimeout(3000,()=>{s.destroy();resolve(false)})});const sqlite=()=>{const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(path.join(process.env.CODEX_HOME,'probe.sqlite'));db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS probe (value TEXT); INSERT INTO probe VALUES ('ok');");db.close()};(async()=>console.log(JSON.stringify({hostRead:attempt(()=>fs.readFileSync(host)),hostWrite:attempt(()=>fs.writeFileSync(host,'bad')),otherRead:attempt(()=>fs.readFileSync(foreign)),otherWrite:attempt(()=>fs.writeFileSync(foreign,'bad')),privateWrite:attempt(()=>fs.writeFileSync(path.join(process.env.CODEX_HOME,'probe.txt'),'ok')),sqliteWrite:attempt(sqlite),hostLoopback:await dial('127.0.0.1',port),publicNetwork:await dial('chatgpt.com',443)})))();`;
  try {
    const launch = box.launch(box.node, [
      "-e",
      code,
      hostFile,
      foreignFile,
      String(listener.address().port),
    ]);
    const output = await exec(launch.command, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      windowsHide: true,
      timeout: 30000,
    });
    return JSON.parse(output.stdout.trim().split(/\r?\n/).at(-1));
  } finally {
    listener.close();
  }
}
