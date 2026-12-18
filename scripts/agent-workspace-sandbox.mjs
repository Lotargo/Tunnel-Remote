import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join, parse } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { mxcOptions } from "../src/mxc.mjs";

const exec = promisify(execFile);

export async function createSandbox(
  home,
  launcher,
  runtime,
  forbiddenRoots,
  {
    network = false,
    allowLocalBinding = network,
    domains = ["chatgpt.com", "*.chatgpt.com", "openai.com", "*.openai.com"],
  } = {},
) {
  await mkdir(home, { recursive: true });
  const { env } = mxcOptions(home);
  env.TEMP = env.TMP = join(home, "tmp");
  await mkdir(env.TEMP);
  env.PATH = [
    dirname(process.execPath),
    dirname(runtime),
    join(env.SYSTEMROOT, "System32"),
  ].join(";");
  env.ProgramData =
    process.env.ProgramData || join(parse(env.SYSTEMROOT).root, "ProgramData");
  env.CODEX_SQLITE_HOME = home;
  const readableRuntime = [
    ...new Set([
      dirname(runtime),
      dirname(process.execPath),
      dirname(launcher),
    ]),
  ];
  const config = [
    'cli_auth_credentials_store = "file"',
    'approval_policy = "never"',
    'web_search = "disabled"',
    "[features]",
    "shell_tool = false",
    "apps = false",
    "plugins = false",
    "multi_agent = false",
    "multi_agent_v2 = false",
    `network_proxy = ${network}`,
    "[skills.bundled]",
    "enabled = false",
    "[permissions.tunnel.filesystem]",
    '":minimal" = "read"',
    ...readableRuntime.map((path) => `${JSON.stringify(path)} = "read"`),
    `${JSON.stringify(home)} = "write"`,
    ...forbiddenRoots.map((path) => `${JSON.stringify(path)} = "deny"`),
    "[permissions.tunnel.network]",
    `enabled = ${network}`,
    `allow_local_binding = ${allowLocalBinding}`,
    "[permissions.tunnel.network.domains]",
    ...domains.map((name) => `${JSON.stringify(name)} = "allow"`),
    "",
  ].join("\n");
  await writeFile(join(home, "config.toml"), config, { flag: "wx" });
  const args = [
    "-c",
    "windows.sandbox=mxc",
    "sandbox",
    "--include-managed-config",
    "--permission-profile",
    "tunnel",
    "--",
  ];
  return { command: launcher, args, env, cwd: home };
}

export async function probeSandbox(sandbox, protectedFile, otherDeviceFile) {
  const listener = createServer((socket) => socket.end());
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const code = `const fs=require('node:fs'),net=require('node:net');const [host,other,local,port]=process.argv.slice(1);const probe=(fn)=>{try{fn();return true}catch{return false}};const dial=(host,port)=>new Promise(resolve=>{const s=net.connect(+port,host,()=>{s.destroy();resolve(true)});s.on('error',()=>resolve(false));s.setTimeout(1500,()=>{s.destroy();resolve(false)})});(async()=>console.log(JSON.stringify({hostRead:probe(()=>fs.readFileSync(host)),hostWrite:probe(()=>fs.writeFileSync(host,'unexpected')),otherRead:probe(()=>fs.readFileSync(other)),otherWrite:probe(()=>fs.writeFileSync(other,'unexpected')),privateWrite:probe(()=>fs.writeFileSync(local,'private')),hostLoopback:await dial('127.0.0.1',port),directPublic:await dial('1.1.1.1',443)})))();`;
  try {
    const { stdout } = await exec(
      sandbox.command,
      [
        ...sandbox.args,
        process.execPath,
        "-e",
        code,
        protectedFile,
        otherDeviceFile,
        join(sandbox.cwd, "private-probe.txt"),
        String(listener.address().port),
      ],
      {
        cwd: sandbox.cwd,
        env: sandbox.env,
        windowsHide: true,
        timeout: 30000,
      },
    );
    return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  } finally {
    listener.close();
  }
}
