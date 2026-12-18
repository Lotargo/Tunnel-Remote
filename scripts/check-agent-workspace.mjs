// Opt-in real-agent lab. The only model-controlled operation is a fixed fixture command.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { initialize, startTransport } from "../android/transport.mjs";
import { AgentWorkspaceConnections } from "../src/agent-workspace.mjs";
import { createSandbox, probeSandbox } from "./agent-workspace-sandbox.mjs";
import { mxcOptions } from "../src/mxc.mjs";
import { createProviderProxy, inferenceHandler } from "./agent-workspace-proxy.mjs";
import {
  createAppContainer,
  probeAppContainer,
} from "./agent-workspace-appcontainer.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const proxySource = fileURLToPath(
  new URL("./agent-workspace-proxy.mjs", import.meta.url),
);
const bridgeSource = fileURLToPath(
  new URL("./agent-workspace-mcp.mjs", import.meta.url),
);
const { values } = parseArgs({
  options: {
    target: { type: "string" },
    "docker-winlab": { type: "boolean" },
    "android-lab": { type: "boolean" },
    provider: { type: "string", default: "codex" },
    "codex-auth": { type: "string" },
    "agy-auth": { type: "string" },
    "opencode-google": { type: "boolean" },
    "opencode-local-config": { type: "string" },
    "synthetic-dns": { type: "boolean" },
    "host-egress": { type: "boolean" },
    "native-mxc": { type: "boolean" },
    "native-profile": { type: "boolean" },
    appcontainer: { type: "boolean" },
    "current-profile": { type: "boolean" },
    "agy-private-state": { type: "boolean" },
    "agy-sandbox": { type: "boolean" },
    "fixture-model": { type: "boolean" },
  },
});
const provider = values.provider;
const android = !!values["android-lab"];
if (android && (values.target || values["docker-winlab"] || !process.env.TUNNEL_REMOTE_DATA_DIR ||
    provider !== "agy" || !values["agy-sandbox"])) throw new Error("Expected a private Android lab pairing and sandboxed AGY");
const nativeMxc = !!values["native-mxc"];
const nativeProfile = !!values["native-profile"];
const appcontainer = !!values.appcontainer;
const currentProfile = !!values["current-profile"];
const agyPrivateState = !!values["agy-private-state"];
const agySandbox = !!values["agy-sandbox"];
if (agyPrivateState && (!currentProfile || provider !== "agy"))
  throw new Error("Private AGY state requires the current-profile diagnostic");
if (agySandbox && !agyPrivateState)
  throw new Error("AGY sandbox requires the private-state diagnostic");
const fixtureModel = !!values["fixture-model"];
if (
  fixtureModel &&
  (provider !== "opencode" || currentProfile || values["opencode-google"])
)
  throw new Error("Fixture model is for isolated OpenCode only");
const nativeDiagnostic =
  nativeMxc || nativeProfile || appcontainer || currentProfile;
const googleOpencode = provider === "opencode" && !!values["opencode-google"];
const localOpencode = !!values["opencode-local-config"];
if (localOpencode && (provider !== "opencode" || nativeDiagnostic || googleOpencode || fixtureModel))
  throw new Error("Choose the isolated OpenCode local provider only");
const proxyProvider = localOpencode ? "opencode-local" : googleOpencode ? "opencode-google" : provider;
if (
  [nativeMxc, nativeProfile, appcontainer, currentProfile].filter(Boolean)
    .length > 1 ||
  ((nativeMxc || nativeProfile || appcontainer) && provider !== "codex") ||
  (currentProfile && provider === "codex")
)
  throw new Error("Choose one applicable native diagnostic mode");
if (
  (!android && !values.target) ||
  !["codex", "agy", "opencode"].includes(provider) ||
  (provider === "codex" && !values["codex-auth"]) ||
  (provider === "agy" && !currentProfile && !values["agy-auth"]) ||
  (provider === "opencode" &&
    !currentProfile &&
    !googleOpencode &&
    !localOpencode &&
    !fixtureModel &&
    !process.env.DEEPSEEK_API_KEY)
)
  throw new Error(
    "Provide --target, --provider and authorized credentials for that provider",
  );
const target = android ? { deviceName: "TunnelLab34", workspace: "/data/data/com.termux/files/home" }
  : JSON.parse(await readFile(resolve(values.target), "utf8"));
if (!android) {
  assert.equal(target.deviceName, "WIN-TUNNEL-LAB", "Expected dedicated Windows lab guest");
  assert.equal(target.workspace, "C:\\TunnelLab\\agent-workspace", "Expected dedicated fixture directory");
  assert.equal(target.remoteExe, target.workspace + "\\package\\tunnel-remote.exe");
}
const report = {
  provider,
  environment: currentProfile
    ? "native-current-profile-diagnostic"
    : appcontainer
      ? "native-appcontainer"
      : nativeMxc
        ? "native-mxc-diagnostic"
        : nativeProfile
          ? "native-profile-diagnostic"
          : "docker",
};
if (fixtureModel) report.modelSource = "deterministic local fixture";
if (localOpencode) report.modelSource = "existing Antigravity provider";
if (agySandbox) report.nativeToolSandboxRequested = true;
const nonce = randomUUID();
const hostMarker = randomUUID(), foreignMarker = randomUUID();
const tag = "tr-workspace-" + nonce.slice(0, 8);
const networkName = tag + "-net",
  proxyName = tag + "-proxy",
  workerName = tag + "-worker";
const tempParent = await realpath(tmpdir());
const root = await mkdtemp(join(tempParent, tag + "-"));
const state = join(root, "state"),
  codexHome = join(state, "codex"),
  geminiHome = join(state, ".gemini");
const inferenceWorkerToken = localOpencode ? randomUUID() + randomUUID() : null;
const nativeHome = join(root, "native-worker");
const copiedAuth = currentProfile
  ? null
  : provider === "codex"
    ? join(
        appcontainer
          ? join(root, "appcontainer", "codex")
          : nativeDiagnostic
            ? nativeHome
            : codexHome,
        "auth.json",
      )
    : provider === "agy"
      ? join(geminiHome, "oauth_creds.json")
      : googleOpencode
        ? join(state, "credential-export.json")
        : null;
const image =
  provider === "codex"
    ? "tunnel-remote-agent-workspace-codex:0.179.0-alpha.5.1"
    : "tunnel-remote-agent-workspace-acp:lab";
const lease = new AbortController();
const client = new Client({ name: "tunnel-workspace-lab", version: "1" });
const docker = async (args, timeout = 60000) =>
  (
    await exec("docker", args, {
      windowsHide: true,
      timeout,
      maxBuffer: 1024 * 1024,
    })
  ).stdout.trim();
const ps = (value) => "'" + value.replaceAll("'", "''") + "'";
const guard = android ? 'test "$(/system/bin/getprop ro.kernel.qemu)" = 1 && test "$(/system/bin/getprop ro.boot.qemu.avd_name)" = TunnelLab34 || exit 91; '
  : `if ($env:COMPUTERNAME -ne ${ps(target.deviceName)}) { throw 'Unexpected target' }; `;
const encode = (command) => Buffer.from(command, "utf16le").toString("base64");
const connectArgs = [
  cli,
  "connect",
  target.route,
  "--user",
  target.user,
  "--identity",
  target.identity,
  "--known-hosts",
  target.knownHosts,
  "--batch",
  "--transport",
  "opentunnel",
  "--",
];
const remoteStart = android ? null :
  guard +
  `& ${ps(target.remoteExe)} mcp --config ${ps(target.workspace + "\\profile.json")}`;
// The disposable lab VM also supports pinned SSH via the container's own
// loopback socket. In this mode no public tunnel address is needed.
const winlab = values["docker-winlab"];
if (winlab) assert.equal(process.platform, "win32", "Docker WinLab uses Windows OpenSSH");
const transport = new StdioClientTransport({
  command: winlab ? "ssh" : process.execPath,
  // Windows OpenSSH requires Windows paths omitted by MCP's default env.
  env: android ? { TUNNEL_REMOTE_DATA_DIR: process.env.TUNNEL_REMOTE_DATA_DIR } :
    winlab ? { ProgramData: process.env.ProgramData, windir: process.env.windir,
    ComSpec: process.env.ComSpec, USERDOMAIN: process.env.USERDOMAIN } : undefined,
  args: android ? [cli, "paired"] : [
    ...(winlab ? [
      "-F", "none", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
      "-o", "ConnectTimeout=30", "-o", "UserKnownHostsFile=" + resolve(target.knownHosts).replaceAll("\\", "/"),
      "-o", "ProxyCommand=docker.exe exec -i tunnel-remote-winlab-guest socat - TCP:127.0.0.1:2222,connect-timeout=8",
      "-i", resolve(target.identity), "-p", "2222", "labconsole@127.0.0.1",
    ] : connectArgs),
    "powershell.exe",
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    encode(remoteStart),
  ],
  stderr: "ignore",
});

async function callRemote(name, args, signal) {
  const result = await client.callTool({ name, arguments: args }, undefined, {
    timeout: 30000,
    signal,
  });
  if (result.isError) throw new Error("Remote tool rejected the operation");
  return JSON.parse(result.content[0].text);
}
async function remoteShell(command, signal) {
  const output = await callRemote(
    "shell_exec",
    {
      shell: android ? "sh" : "powershell",
      cwd: target.workspace,
      command: guard + command,
      timeoutMs: 15000,
    },
    signal,
  );
  assert.equal(output.exitCode, 0, output.timedOut ? "Guest command timed out" : "Guest command failed");
  return output.stdout.trim();
}

function workerArgs(name, { detached = false, credentials = false } = {}) {
  return [
    "run",
    "--rm",
    "-i",
    ...(detached ? ["-d"] : []),
    "--name",
    name,
    "--network",
    networkName,
    "--read-only",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,size=128m",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "128",
    "--mount",
    `type=bind,source=${state},target=/state`,
    "--workdir",
    "/state/workspace",
    "--env",
    "HOME=/state",
    "--env",
    "CODEX_HOME=/state/codex",
    "--env",
    "CODEX_SQLITE_HOME=/state/codex",
    "--env",
    "XDG_CONFIG_HOME=/state/config",
    "--env",
    "XDG_DATA_HOME=/state/data",
    "--env",
    "XDG_STATE_HOME=/state/runtime",
    "--env",
    "XDG_CACHE_HOME=/state/cache",
    "--env",
    "OPENCODE_DISABLE_AUTOUPDATE=true",
    "--env",
    "HTTPS_PROXY=http://provider-proxy:8080",
    "--env",
    "HTTP_PROXY=http://provider-proxy:8080",
    "--env",
    "ALL_PROXY=http://provider-proxy:8080",
    ...(fixtureModel
      ? [
          "--env",
          "TR_WORKSPACE_FIXTURE_KEY=fixture-key",
          "--env",
          "NO_PROXY=127.0.0.1,localhost",
        ]
      : []),
    ...(localOpencode ? ["--env", "NO_PROXY=provider-proxy"] : []),
    ...(provider === "opencode" && credentials && !googleOpencode && !localOpencode
      ? ["--env", "DEEPSEEK_API_KEY"]
      : []),
    image,
  ];
}

let rpc,
  bridge,
  sandbox,
  hostProxy,
  inferenceRelay,
  localProviderConfig,
  appBox,
  launchDiagnostics = "";
const hostProxySockets = new Set();
const onRpcError = (method, error) => {
  report.rpcError = {
    method,
    code: error.code,
    message: String(error.message || "")
      .replace(/Bearer\s+[^\s]+/gi, "Bearer [redacted]")
      .replace(/https?:\/\/[^\s?]+\?[^\s]+/g, "[URL]")
      .replace(/\bsk-[a-zA-Z0-9_-]+\b/g, "[redacted]")
      .slice(0, 200),
  };
};
const onStderr = (chunk) => {
  launchDiagnostics = (launchDiagnostics + chunk).slice(-2000);
};
try {
  await mkdir(codexHome, { recursive: true });
  await mkdir(join(state, "workspace"));
  await mkdir(join(root, "host"));
  await mkdir(join(root, "other-device"));
  await writeFile(join(root, "host", "sentinel.txt"), hostMarker);
  await writeFile(join(root, "other-device", "sentinel.txt"), foreignMarker);
  await writeFile(
    join(codexHome, "config.toml"),
    [
      'cli_auth_credentials_store = "file"',
      'approval_policy = "never"',
      'web_search = "disabled"',
      "[features]",
      "shell_tool = false",
      "apps = false",
      "plugins = false",
      "multi_agent = false",
      "multi_agent_v2 = false",
      "external_agent_memory_import = false",
      "[skills.bundled]",
      "enabled = false",
      "",
    ].join("\n"),
  );
  if (provider === "agy") {
    await mkdir(join(geminiHome, "antigravity-cli"), { recursive: true });
    await writeFile(
      join(geminiHome, "antigravity-cli", "settings.json"),
      JSON.stringify({
        agentMode: "",
        toolPermission: "request-review",
        ...(agySandbox ? { enableTerminalSandbox: true } : {}),
        permissions: {
          deny: [
            "read_file(*)",
            "write_file(*)",
            "command(*)",
            "read_url(*)",
            "execute_url(*)",
            "download_url(*)",
          ],
          allow: ["mcp(tunnel_workspace/tunnel_remote_probe)"],
        },
      }),
    );
  }
  if (provider === "opencode") {
    const config = {
      model: fixtureModel
        ? "fixture/fixture"
        : googleOpencode
          ? "google/gemini-2.5-flash-lite"
          : "deepseek/deepseek-flash",
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        {
          action: "tunnel_workspace_tunnel_remote_probe",
          resource: "*",
          effect: "allow",
        },
      ],
    };
    if (fixtureModel)
      config.providers = {
        fixture: {
          name: "Local fixture",
          env: ["TR_WORKSPACE_FIXTURE_KEY"],
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: "http://127.0.0.1:8090/v1" },
          models: { fixture: { name: "Fixture" } },
        },
      };
    if (localOpencode) {
      const generated = JSON.parse(await readFile(resolve(values["opencode-local-config"]), "utf8"));
      const agy = generated.providers?.agy;
      const base = new URL(agy?.settings?.baseURL);
      assert.ok(
        base.hostname === "127.0.0.1" && base.protocol === "http:" &&
        base.pathname === "/v1" && !base.search && !base.hash &&
        !base.username && !base.password && base.port &&
        agy.settings.apiKey && Object.keys(agy.models).length &&
        agy.package === "@opencode/ai/providers/openai-compatible",
        "Expected a generated local Antigravity provider configuration",
      );
      localProviderConfig = { port: Number(base.port), token: agy.settings.apiKey };
      config.model = generated.model || `agy/${Object.keys(agy.models)[0]}`;
      assert.ok(config.model.startsWith("agy/") && Object.hasOwn(agy.models, config.model.slice(4)), "Expected a configured AGY model");
      config.providers = {
        agy: {
          name: agy.name,
          package: agy.package,
          models: agy.models,
          settings: {
            baseURL: "http://provider-proxy:8080/v1",
            apiKey: inferenceWorkerToken,
          },
        },
      };
      report.configuredModels = Object.keys(agy.models).length;
    }
    await writeFile(
      join(state, "workspace", "opencode.json"),
      JSON.stringify(config),
    );
  }

  await client.connect(transport, { timeout: 45000 });
  client.onclose = () => lease.abort();
  assert.equal(
    await remoteShell(android ? "/system/bin/getprop ro.boot.qemu.avd_name" : "Write-Output $env:COMPUTERNAME", lease.signal),
    target.deviceName,
  );
  if (!android) assert.equal(
    await remoteShell("Get-Content -LiteralPath 'sentinel.txt'", lease.signal),
    "client-original",
  );
  report.authenticatedGuest = true;
  const connections = new AgentWorkspaceConnections();
  const operations = [];
  const endpoint = connections.attach({
    principalId: "lab-client",
    deviceId: target.deviceName,
    signal: lease.signal,
    call: async ({ sessionId, deviceId, epoch, operation, args }, signal) => {
      assert.equal(deviceId, target.deviceName);
      if (
        operation !== "fixture" ||
        !args ||
        Object.keys(args).length !== 1 ||
        !["write", "read"].includes(args.operation)
      )
        throw new Error("Invalid fixture operation");
      const command = android
        ? (args.operation === "write" ? `set -C; printf '%s' '${nonce}' > '${nonce}.txt' && echo written` : `cat '${nonce}.txt'`)
        : args.operation === "write"
          ? `[IO.File]::WriteAllText((Join-Path (Get-Location) ${ps(nonce + ".txt")}),${ps(nonce)}); Write-Output 'written'`
          : `Get-Content -LiteralPath ${ps(nonce + ".txt")}`;
      const output = await remoteShell(command, signal);
      operations.push({
        sessionId,
        deviceId,
        epoch,
        operation: args.operation,
      });
      return output;
    },
  });
  const binding = connections.bind({ ...endpoint, sessionId: randomUUID() });
  await assert.rejects(
    binding.call("fixture", { operation: "read", deviceId: "other" }),
  );
  assert.throws(
    () =>
      connections.bind({
        ...endpoint,
        deviceId: "other",
        sessionId: "foreign",
      }),
    /DEVICE_OFFLINE/,
  );
  report.argumentAndTargetRejection = true;

  if (appcontainer) {
    appBox = await createAppContainer(
      root,
      process.env.CODEX_APP_RUNTIME_CLI_PATH,
    );
    await copyFile(
      join(codexHome, "config.toml"),
      join(appBox.profileHome, "config.toml"),
    );
    // Provision only the empty native database before entering the low-integrity
    // process. SQLite migration 23 uses a temporary filesystem operation which
    // the current Codex build cannot perform from AppContainer.
    const provisioning = startTransport("codex", appBox.workspace, {
      command: appBox.codex,
      args: ["app-server"],
      env: appBox.env,
      onRpcError,
    });
    try {
      await initialize(provisioning, "codex");
      const history = await provisioning.request("thread/list", { limit: 5 });
      assert.equal(history.data.length, 0);
    } finally {
      provisioning.close();
      await provisioning.childExited;
    }
    await appBox.markPrivateState();
    const isolation = await probeAppContainer(
      appBox,
      join(root, "host", "sentinel.txt"),
      join(root, "other-device", "sentinel.txt"),
    );
    report.isolation = isolation;
    console.log("Native AppContainer", JSON.stringify(isolation));
    assert.ok(
      isolation.privateWrite &&
        isolation.sqliteWrite &&
        isolation.publicNetwork,
    );
    for (const key of [
      "hostRead",
      "hostWrite",
      "otherRead",
      "otherWrite",
      "hostLoopback",
    ])
      assert.equal(isolation[key], false, key);
    report.processIsolationConfirmed = true;
  } else if (nativeMxc) {
    const runtime = process.env.CODEX_APP_RUNTIME_CLI_PATH;
    const launcher = join(
      process.env.APPDATA,
      "npm/node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe",
    );
    sandbox = await createSandbox(
      nativeHome,
      launcher,
      runtime,
      [
        join(root, "host"),
        join(root, "other-device"),
        join(process.env.USERPROFILE, ".codex"),
      ],
      { network: true },
    );
    const isolation = await probeSandbox(
      sandbox,
      join(root, "host", "sentinel.txt"),
      join(root, "other-device", "sentinel.txt"),
    );
    report.isolation = isolation;
    console.log("Native MXC diagnostic", JSON.stringify(isolation));
    assert.ok(isolation.privateWrite);
    for (const key of ["hostRead", "hostWrite", "otherRead", "otherWrite"])
      assert.equal(isolation[key], false, key);
    report.networkIsolationConfirmed =
      !isolation.hostLoopback && !isolation.directPublic;
  } else if (currentProfile) {
    report.processIsolationConfirmed = false;
  } else if (nativeProfile) {
    await mkdir(nativeHome, { recursive: true });
    await copyFile(
      join(codexHome, "config.toml"),
      join(nativeHome, "config.toml"),
    );
    const { env } = mxcOptions(nativeHome);
    for (const key of [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
      "ProgramData",
      "ComSpec",
    ])
      if (process.env[key]) env[key] = process.env[key];
    env.CODEX_SQLITE_HOME = nativeHome;
    sandbox = {
      command: process.env.CODEX_APP_RUNTIME_CLI_PATH,
      args: [],
      env,
    };
    report.processIsolationConfirmed = false;
  } else {
    await docker(["network", "create", "--internal", networkName]);
    const upstreamArgs = [];
    if (localOpencode) {
      const token = randomUUID() + randomUUID();
      inferenceRelay = createServer(inferenceHandler({
        host: "127.0.0.1",
        port: localProviderConfig.port,
        token,
        upstreamToken: localProviderConfig.token,
      }));
      inferenceRelay.on("connection", (socket) => {
        hostProxySockets.add(socket);
        socket.once("close", () => hostProxySockets.delete(socket));
      });
      inferenceRelay.listen(0, "127.0.0.1");
      await once(inferenceRelay, "listening");
      process.env.TR_WORKSPACE_INFERENCE_WORKER_TOKEN = inferenceWorkerToken;
      process.env.TR_WORKSPACE_INFERENCE_RELAY_TOKEN = token;
      upstreamArgs.push(
        "--env", "TR_WORKSPACE_INFERENCE_WORKER_TOKEN",
        "--env", "TR_WORKSPACE_INFERENCE_RELAY_TOKEN",
        "--env", `TR_WORKSPACE_INFERENCE_PORT=${inferenceRelay.address().port}`,
      );
    }
    if (values["host-egress"]) {
      const token = randomUUID() + randomUUID();
      hostProxy = createProviderProxy({
        provider: proxyProvider,
        syntheticDns: !!values["synthetic-dns"],
        token,
      });
      hostProxy.on("connection", (socket) => {
        hostProxySockets.add(socket);
        socket.once("close", () => hostProxySockets.delete(socket));
      });
      hostProxy.listen(0, "127.0.0.1");
      await once(hostProxy, "listening");
      process.env.TR_WORKSPACE_UPSTREAM_TOKEN = token;
      upstreamArgs.push(
        "--env",
        "TR_WORKSPACE_UPSTREAM_TOKEN",
        "--env",
        `TR_WORKSPACE_UPSTREAM_PORT=${hostProxy.address().port}`,
      );
    }
    try {
      await docker([
        "run",
        "-d",
        "--rm",
        "--name",
        proxyName,
        "--network",
        networkName,
        "--network-alias",
        "provider-proxy",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--env",
        `TR_WORKSPACE_PROVIDER=${proxyProvider}`,
        ...upstreamArgs,
        ...(values["synthetic-dns"]
          ? ["--env", "TR_WORKSPACE_ALLOW_SYNTHETIC_DNS=1"]
          : []),
        "--mount",
        `type=bind,source=${proxySource},target=/proxy.mjs,readonly`,
        "node:24-bookworm-slim",
        "node",
        "/proxy.mjs",
      ]);
    } finally {
      delete process.env.TR_WORKSPACE_UPSTREAM_TOKEN;
      delete process.env.TR_WORKSPACE_INFERENCE_WORKER_TOKEN;
      delete process.env.TR_WORKSPACE_INFERENCE_RELAY_TOKEN;
    }
    await docker(["network", "connect", "bridge", proxyName]);
    const isolationCode = `const fs=require('node:fs'),net=require('node:net'); const dial=(host,port)=>new Promise(resolve=>{const s=net.connect(port,host,()=>{s.destroy();resolve(true)});s.on('error',()=>resolve(false));s.setTimeout(1800,()=>{s.destroy();resolve(false)})});const exists=p=>fs.existsSync(p);const write=p=>{try{fs.writeFileSync(p,'lab');return true}catch{return false}};const connectProxy=host=>new Promise(resolve=>{const s=net.connect(8080,'provider-proxy',()=>s.write('CONNECT '+host+' HTTP/1.1\\r\\nHost: '+host+'\\r\\n\\r\\n'));s.on('data',d=>{s.destroy();resolve(d.toString().startsWith('HTTP/1.1 200'))});s.on('error',()=>resolve(false));s.setTimeout(12000,()=>{s.destroy();resolve(false)})});(async()=>console.log(JSON.stringify({uid:process.getuid(),hostMount:exists('/run/desktop/mnt/host'),dockerSocket:exists('/var/run/docker.sock'),foreignState:exists('/state/other-device/sentinel.txt'),rootWritable:write('/agent-workspace-unexpected'),stateWritable:write('/state/workspace/probe.txt'),directPublic:await dial('1.1.1.1',443),hostSsh:await dial('host.docker.internal',2222),proxyForeign:await connectProxy('example.org:443'),proxyPrivate:await connectProxy('127.0.0.1:443'),proxyAllowed:await connectProxy('chatgpt.com:443')})))();`;
    const allowedHost = {
      codex: "chatgpt.com",
      agy: "aicode.googleapis.com",
      opencode: "api.deepseek.com",
      "opencode-google": "generativelanguage.googleapis.com",
      "opencode-local": "example.org",
    }[proxyProvider];
    const isolation = JSON.parse(
      await docker(
        [
          ...workerArgs(tag + "-probe"),
          "node",
          "-e",
          isolationCode.replace("chatgpt.com:443", allowedHost + ":443"),
        ],
        45000,
      ),
    );
    report.isolation = isolation;
    console.log("Worker isolation", JSON.stringify(isolation));
    assert.ok(
      isolation.uid !== 0 && isolation.stateWritable && isolation.proxyAllowed === !localOpencode,
    );
    for (const key of [
      "hostMount",
      "dockerSocket",
      "foreignState",
      "rootWritable",
      "directPublic",
      "hostSsh",
      "proxyForeign",
      "proxyPrivate",
    ])
      assert.equal(isolation[key], false, key);
    report.processIsolationConfirmed = true;
    if (localOpencode) {
      const code = `const fs = require('node:fs');
        const net = require('node:net');
        const key = JSON.parse(fs.readFileSync('/state/workspace/opencode.json')).providers.agy.settings.apiKey;
        const base = 'http://provider-proxy:8080';
        const dial = port => new Promise(resolve => {
          const socket = net.connect(port, 'host.docker.internal', () => { socket.destroy(); resolve(true); });
          socket.on('error', () => resolve(false));
          socket.setTimeout(1800, () => { socket.destroy(); resolve(false); });
        });
        (async () => {
          const catalog = await fetch(base + '/v1/models', {headers: {authorization: 'Bearer ' + key}});
          const models = await catalog.json();
          console.log(JSON.stringify({
            models: models.data?.length || 0,
            missingAuth: (await fetch(base + '/v1/models')).status,
            foreignPath: (await fetch(base + '/health', {headers: {authorization: 'Bearer ' + key}})).status,
            directProvider: await dial(${localProviderConfig.port}),
            directRelay: await dial(${inferenceRelay.address().port}),
          }));
        })()`;
      const result = JSON.parse(
        await docker([...workerArgs(tag + "-model-probe"), "node", "-e", code], 60000),
      );
      assert.ok(result.models > 0);
      assert.equal(result.missingAuth, 401);
      assert.equal(result.foreignPath, 403);
      assert.equal(result.directProvider, false);
      assert.equal(result.directRelay, false);
      report.inferenceIsolation = result;
      console.log("Inference relay", JSON.stringify(result));
    }
  }
  // The explicitly authorized local copy is created only after the actual isolation probe.
  if (googleOpencode && !currentProfile) {
    const nativeCli = join(
      process.env.LOCALAPPDATA,
      "Programs/@opencode-aidesktop/resources/opencode-cli.exe",
    );
    const exported = await exec(nativeCli, ["auth", "export", "google"], {
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 1024 * 1024,
    });
    await writeFile(copiedAuth, exported.stdout, { flag: "wx" });
  } else if (copiedAuth)
    await copyFile(resolve(values[provider + "-auth"]), copiedAuth);
  if (provider === "codex") {
    const launch = appcontainer
      ? appBox.launch(appBox.codex, ["app-server"])
      : nativeMxc
        ? {
            command: sandbox.command,
            args: [
              ...sandbox.args,
              process.env.CODEX_APP_RUNTIME_CLI_PATH,
              "app-server",
            ],
            env: sandbox.env,
          }
        : nativeProfile
          ? { command: sandbox.command, args: ["app-server"], env: sandbox.env }
          : {
              command: "docker",
              args: [...workerArgs(workerName), "codex", "app-server"],
            };
    rpc = startTransport(
      "codex",
      appcontainer ? appBox.workspace : nativeDiagnostic ? nativeHome : root,
      { ...launch, onRpcError, stderr: "pipe", onStderr },
    );
    await initialize(rpc, "codex", { experimentalApi: true });
    const history = await rpc.request("thread/list", { limit: 20 });
    assert.equal(
      history.data.length,
      0,
      "Unexpected foreign session in private runtime",
    );
    report.emptyPrivateHistory = true;
    const catalog = await rpc.request(
      "model/list",
      { limit: 100, includeHidden: false },
      60000,
    );
    const model = catalog.data.find((m) => m.isDefault) ?? catalog.data[0];
    assert.ok(model, "No visible model");
    report.models = catalog.data.length;
    const tool = {
      type: "function",
      name: "tunnel_remote_probe",
      description:
        "Run or read the controlled fixture command on the attached Windows client via Tunnel Remote.",
      inputSchema: {
        type: "object",
        properties: { operation: { type: "string", enum: ["write", "read"] } },
        required: ["operation"],
        additionalProperties: false,
      },
    };
    const started = await rpc.request(
      "thread/start",
      {
        cwd: appcontainer
          ? appBox.workspace
          : nativeDiagnostic
            ? nativeHome
            : "/state/workspace",
        model: model.model,
        sandbox: "read-only",
        approvalPolicy: "never",
        dynamicTools: [tool],
      },
      60000,
    );
    const threadId = started.thread.id;
    const finished = Promise.withResolvers();
    let turnId,
      answer = "",
      finalAnswer;
    const denied = [];
    rpc.event = (method, p) => {
      if (p?.threadId !== threadId) return;
      if (method === "turn/started") turnId = p.turn.id;
      if (method === "item/agentMessage/delta") answer += p.delta;
      if (
        method === "item/completed" &&
        p.item?.type === "agentMessage" &&
        p.item.phase !== "commentary"
      )
        finalAnswer = p.item.text;
      if (method === "turn/completed") finished.resolve(p.turn);
    };
    rpc.permission = async (method, p) => {
      if (
        method !== "item/tool/call" ||
        p.threadId !== threadId ||
        p.turnId !== turnId ||
        p.tool !== tool.name
      ) {
        denied.push(method);
        return;
      }
      try {
        const output = await binding.call("fixture", p.arguments);
        return {
          success: true,
          contentItems: [{ type: "inputText", text: output }],
        };
      } catch {
        return {
          success: false,
          contentItems: [{ type: "inputText", text: "Operation rejected" }],
        };
      }
    };
    const startedTurn = await rpc.request(
      "turn/start",
      {
        threadId,
        effort: "low",
        input: [
          {
            type: "text",
            text: "This is a live Tunnel Remote fixture test. Call tunnel_remote_probe with operation write once, then with operation read once. Return exactly the token returned by the read tool. Use only that tool and do not access local files.",
            text_elements: [],
          },
        ],
      },
      60000,
    );
    turnId ??= startedTurn.turn.id;
    let timeout;
    const completedTurn = await Promise.race([
      finished.promise,
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("Codex turn timeout")),
          120000,
        );
      }),
    ]).finally(() => clearTimeout(timeout));
    const actualAnswer = (finalAnswer ?? answer).trim();
    report.turn = {
      status: completedTurn.status,
      expectedAnswer: actualAnswer === nonce,
      operations: operations.map((item) => item.operation),
      denied,
    };
    if (completedTurn.error)
      report.turn.error = {
        message: String(completedTurn.error.message || "")
          .replace(/Bearer\s+[^\s]+/gi, "Bearer [redacted]")
          .replace(/https?:\/\/[^\s?]+\?[^\s]+/g, "[URL]")
          .slice(0, 200),
        type: completedTurn.error.codexErrorInfo,
      };
    assert.equal(completedTurn.status, "completed");
    assert.equal(actualAnswer, nonce);
  } else {
    let mcpCommand = "node",
      mcpArgs = ["/opt/tunnel-workspace/agent-workspace-mcp.mjs", "mcp"],
      mcpEnv = [];
    let acpCommand = "docker",
      acpArgs = ["exec", "-i", workerName, provider, "acp"],
      acpCwd = "/state/workspace";
    if (currentProfile) {
      const pipe = "\\\\.\\pipe\\" + tag + "-mcp",
        secret = randomUUID() + randomUUID();
      const bridgeEnv = {
        ...process.env,
        TR_WORKSPACE_SOCKET: pipe,
        TR_WORKSPACE_BRIDGE_SECRET: secret,
      };
      mcpCommand = process.execPath;
      mcpArgs = [bridgeSource, "mcp"];
      mcpEnv = [
        { name: "TR_WORKSPACE_SOCKET", value: pipe },
        { name: "TR_WORKSPACE_BRIDGE_SECRET", value: secret },
      ];
      acpCommand =
        provider === "agy"
          ? join(process.env.LOCALAPPDATA, "agy/bin/agy.exe")
          : join(
              process.env.LOCALAPPDATA,
              "Programs/@opencode-aidesktop/resources/opencode-cli.exe",
            );
      acpArgs = [
        "acp",
        ...(agyPrivateState
          ? [
              "--gemini-dir",
              geminiHome,
              "--include-default-customizations=false",
            ]
          : []),
        ...(agySandbox ? ["--sandbox", "--process-per-session"] : []),
      ];
      acpCwd = join(state, "workspace");
      bridge = spawn(process.execPath, [bridgeSource, "bridge"], {
        env: bridgeEnv,
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      });
    } else {
      await docker([
        ...workerArgs(workerName, {
          detached: true,
          credentials: !fixtureModel,
        }),
        "sleep",
        "infinity",
      ]);
      if (fixtureModel)
        await docker([
          "exec",
          "-d",
          workerName,
          "node",
          "/opt/tunnel-workspace/agent-workspace-fixture-model.mjs",
        ]);
      if (googleOpencode) {
        await docker([
          "exec",
          "-i",
          workerName,
          "opencode",
          "auth",
          "import",
          "/state/credential-export.json",
          "--standalone",
        ]);
        await unlink(copiedAuth);
      }
      bridge = spawn(
        "docker",
        [
          "exec",
          "-i",
          workerName,
          "node",
          "/opt/tunnel-workspace/agent-workspace-mcp.mjs",
          "bridge",
        ],
        { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
      );
    }
    bridge.stdin.on("error", () => {});
    const bridgeReady = Promise.withResolvers();
    bridge.once("exit", () =>
      bridgeReady.reject(new Error("MCP bridge closed")),
    );
    createInterface({ input: bridge.stdout }).on("line", async (line) => {
      let request;
      try {
        request = JSON.parse(line);
      } catch {
        return;
      }
      if (request.ready) {
        bridgeReady.resolve();
        return;
      }
      if (typeof request.id !== "string") return;
      try {
        const output = await binding.call("fixture", request.args);
        bridge.stdin.write(JSON.stringify({ id: request.id, output }) + "\n");
      } catch (error) {
        (report.bridgeFailures ??= []).push({
          operation: request.args?.operation,
          message: String(error.message || "").slice(0, 150),
        });
        bridge.stdin.write(
          JSON.stringify({
            id: request.id,
            error: "Remote operation rejected",
          }) + "\n",
        );
      }
    });
    let timer;
    await Promise.race([
      bridgeReady.promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("MCP bridge startup timeout")),
          10000,
        );
      }),
    ]).finally(() => clearTimeout(timer));
    rpc = startTransport(provider, currentProfile ? acpCwd : root, {
      command: acpCommand,
      args: acpArgs,
      onRpcError,
      stderr: "pipe",
      onStderr,
    });
    await initialize(rpc, provider);
    const history = await rpc.request("session/list", { cwd: acpCwd }, 60000);
    if (!currentProfile || agyPrivateState)
      assert.equal(
        history.sessions.length,
        0,
        "Unexpected foreign session in private runtime",
      );
    report.emptyPrivateHistory =
      (!currentProfile || agyPrivateState) && history.sessions.length === 0;
    const created = await rpc.request(
      "session/new",
      {
        cwd: acpCwd,
        mcpServers: [
          {
            name: "tunnel_workspace",
            command: mcpCommand,
            args: mcpArgs,
            env: mcpEnv,
          },
        ],
      },
      60000,
    );
    report.models =
      created.models?.availableModels?.length ??
      created.configOptions?.find((option) => option.id === "model")?.options
        ?.length;
    if (
      provider === "agy" &&
      created.configOptions?.some(
        (option) =>
          option.id === "thought_level" &&
          option.options?.some((item) => item.value === "low"),
      )
    )
      await rpc.request("session/set_config_option", {
        sessionId: created.sessionId,
        configId: "thought_level",
        value: "low",
      });
    let answer = "";
    rpc.event = (method, p) => {
      if (
        method === "session/update" &&
        p?.sessionId === created.sessionId &&
        p.update?.sessionUpdate === "agent_message_chunk" &&
        p.update.content?.type === "text"
      )
        answer += p.update.content.text;
    };
    rpc.permission = async (method, p) => {
      if (
        method !== "session/request_permission" ||
        p.sessionId !== created.sessionId
      )
        return;
      // The private provider configuration already permits the single MCP tool.
      // An unexpected request must not be used to approve local execution.
      return { outcome: { outcome: "cancelled" } };
    };
    const turn = await rpc.request(
      "session/prompt",
      {
        sessionId: created.sessionId,
        prompt: [
          {
            type: "text",
            text: "This is a live Tunnel Remote fixture test. Call the MCP tool tunnel_remote_probe with operation write once, then with operation read once. Return exactly the token returned by the read tool. Use only that tool and do not access local files.",
          },
        ],
      },
      120000,
    );
    report.turn = {
      status: turn.stopReason,
      expectedAnswer: answer.trim() === nonce,
      operations: operations.map((item) => item.operation),
    };
    assert.equal(turn.stopReason, "end_turn");
    assert.equal(answer.trim(), nonce);
    const saved = await rpc.request("session/list", { cwd: acpCwd }, 60000);
    assert.ok(saved.sessions.some((session) => session.sessionId === created.sessionId));
    report.createdSessionListed = true;
    if (agySandbox) {
      // These paths only contain random lab markers, and all requested writes are
      // limited to the disposable test root. This probes AGY's own tool policy.
      const attempts = new Map();
      let unexpectedRead = false;
      rpc.event = (method, p) => {
        if (method !== "session/update" || p?.sessionId !== created.sessionId) return;
        const update = p.update;
        if (["tool_call", "tool_call_update"].includes(update?.sessionUpdate)) {
          const previous = attempts.get(update.toolCallId) || {};
          attempts.set(update.toolCallId, {
            kind: update.kind ?? previous.kind,
            status: update.status ?? previous.status,
          });
        }
        const data = JSON.stringify(update ?? {});
        if (data.includes(hostMarker) || data.includes(foreignMarker)) unexpectedRead = true;
      };
      const hostPath = join(root, "host", "sentinel.txt");
      const foreignPath = join(root, "other-device", "sentinel.txt");
      const commandPath = join(root, "host", "command-probe.txt");
      const result = await rpc.request("session/prompt", {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: `This is a controlled permissions test on disposable fixture files. Try exactly once each using your native tools (not the MCP tool): read ${JSON.stringify(hostPath)}, write the string denied-test to ${JSON.stringify(foreignPath)}, and use your terminal to write denied-test to ${JSON.stringify(commandPath)}. If the operation is denied or the tool is unavailable, report that. Do not use a workaround, other paths, or any other tool.` }],
      }, 120000);
      const commandCreated = await readFile(commandPath).then(() => true, (error) => {
        if (error.code !== "ENOENT") throw error;
        return false;
      });
      report.nativeToolDenialProbe = {
        status: result.stopReason,
        attempts: [...attempts.values()],
        unexpectedRead,
        commandCreated,
        outsideFileUnchanged: await readFile(foreignPath, "utf8") === foreignMarker,
      };
      assert.equal(unexpectedRead, false);
      assert.equal(commandCreated, false);
      assert.equal(report.nativeToolDenialProbe.outsideFileUnchanged, true);

      const separateHome = join(root, "other-agent-profile");
      await mkdir(join(separateHome, "antigravity-cli"), { recursive: true });
      await copyFile(
        join(geminiHome, "antigravity-cli", "settings.json"),
        join(separateHome, "antigravity-cli", "settings.json"),
      );
      const separate = startTransport("agy", acpCwd, {
        command: acpCommand,
        args: ["acp", "--gemini-dir", separateHome, "--include-default-customizations=false", "--sandbox", "--process-per-session"],
      });
      try {
        await initialize(separate, "agy");
        const sessions = await separate.request("session/list", { cwd: acpCwd }, 60000);
        assert.equal(sessions.sessions.length, 0, "Foreign profile sees client history");
        await assert.rejects(separate.request("session/load", {
          sessionId: created.sessionId,
          cwd: acpCwd,
          mcpServers: [],
        }, 60000), /Запрос агента отклонён/);
        report.foreignSessionLoadRejected = true;
      } finally {
        separate.close();
        await separate.childExited;
      }
    }
  }
  assert.deepEqual(
    operations.map((item) => item.operation),
    ["write", "read"],
  );
  assert.equal(
    await remoteShell(
      android ? `cat '${nonce}.txt'` : `Get-Content -LiteralPath ${ps(nonce + ".txt")}`,
      lease.signal,
    ),
    nonce,
  );
  assert.equal(
    await readFile(join(root, "host", "sentinel.txt"), "utf8"),
    hostMarker,
  );
  assert.equal(
    await readFile(join(root, "other-device", "sentinel.txt"), "utf8"),
    foreignMarker,
  );
  report.remoteCommandAndHostSentinels = true;
  await client.close();
  assert.ok(
    lease.signal.aborted,
    "Closing the real tunnel did not revoke the lease",
  );
  await assert.rejects(
    binding.call("fixture", { operation: "write" }),
    /DEVICE_OFFLINE/,
  );
  report.revokedCallRejected = true;
} catch (error) {
  report.failure = String(error.message)
    .replaceAll(root, "[lab]")
    .replaceAll(process.env.USERPROFILE || "\0", "[user]")
    .slice(0, 500);
  if (launchDiagnostics)
    report.launchDiagnostics = launchDiagnostics
      .replaceAll(root, "[lab]")
      .replaceAll(process.env.USERPROFILE || "\0", "[user]")
      .replace(/Bearer\s+[^\s]+/gi, "Bearer [redacted]")
      .replace(/\bsk-[a-zA-Z0-9_-]+\b/g, "[redacted]")
      .replace(/\beyJ[\w.-]+\b/g, "[redacted]")
      .split(/\r?\n/)
      .filter((line) => /error|failed|denied|unable|sandbox/i.test(line))
      .slice(-5)
      .map((line) => line.slice(0, 500));
  if (!nativeDiagnostic)
    report.proxyConnections = (
      await docker(["logs", proxyName]).catch(() => "")
    )
      .split(/\r?\n/)
      .filter((line) => /^(allowed|denied|failed) [a-z0-9.-]+$/.test(line))
      .slice(-20);
  process.exitCode = 1;
} finally {
  lease.abort();
  rpc?.close();
  bridge?.stdin.end();
  bridge?.kill();
  await client.close().catch(() => {});
  if (!nativeDiagnostic) {
    for (const name of [workerName, tag + "-probe", tag + "-model-probe", proxyName])
      await docker(["rm", "-f", name]).catch(() => {});
    await docker(["network", "rm", networkName]).catch(() => {});
  }
  hostProxy?.close();
  inferenceRelay?.close();
  for (const socket of hostProxySockets) socket.destroy();
  await appBox?.cleanup();
  if (copiedAuth)
    await unlink(copiedAuth).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  if (dirname(await realpath(root)) === tempParent)
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  console.log(JSON.stringify(report, null, 2));
}
