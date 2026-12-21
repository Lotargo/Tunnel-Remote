import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import packageInfo from "../package.json" with { type: "json" };
import { loadViewerAssets } from "../src/viewer-assets.mjs";
import { buildWindow } from "./build-window.mjs";
import { buildApp } from "./build-app.mjs";
import { webview2Libraries } from "./webview2.mjs";
import { buildRtc, rtcNotices } from "./build-rtc.mjs";
import { buildSignal } from "./build-signal.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const outputDirectory = resolve(root, ".local/dist");
const executableName = packageInfo.name + ".exe";
const archiveName = packageInfo.name + "-v" + packageInfo.version + "-win-x64.zip";
const noticesName = "THIRD-PARTY-NOTICES.txt";

async function fetchLicense(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error("Не удалось получить лицензию " + url + ". HTTP " + response.status);
  return response.text();
}

if (process.platform !== "win32" || process.arch !== "x64" || Number(process.versions.node.split(".")[0]) < 26) {
  throw new Error("Для сборки пакета нужны Windows x64 и Node.js 26 или новее.");
}

await mkdir(outputDirectory, { recursive: true });
const stage = await mkdtemp(join(outputDirectory, ".remote-build-"));
try {
  const bundledApp = join(stage, "app.mjs");
  const { metafile } = await build({
    metafile: true,
    absWorkingDir: root,
    entryPoints: ["src/cli.mjs"],
    outfile: bundledApp,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node26",
    external: ["esbuild"],
    banner: {
      js: 'import { createRequire as createBundleRequire } from "node:module"; const require = createBundleRequire(import.meta.url);',
    },
  });

  const { html, script } = await loadViewerAssets();
  const desktopHtml = join(stage, "desktop.html");
  const desktopScript = join(stage, "viewer.js");
  await Promise.all([writeFile(desktopHtml, html), writeFile(desktopScript, script)]);
  const workspaceAssets = [
    "agent-workspace.html", "agent-workspace-ui.js", "agent-workspace-shell.js", "agent-workspace-git.js", "agent-workspace-browser.js", "agent-workspace-ui.css",
    "fonts/TunnelSans-Regular.ttf", "fonts/TunnelSans-SemiBold.ttf",
  ];
  await mkdir(join(stage, "fonts"), { recursive: true });
  for (const name of workspaceAssets) {
    await copyFile(join(root, name.startsWith("fonts/") ? "native" : "src", name), join(stage, name));
  }
  const executable = join(stage, executableName);
  const configuration = join(stage, "sea.json");
  await writeFile(configuration, JSON.stringify({
    // Node SEA embeds the main entry name in the executable. Keep it independent of the build machine.
    main: basename(bundledApp),
    mainFormat: "module",
    output: executableName,
    disableExperimentalSEAWarning: true,
    assets: { "desktop.html": basename(desktopHtml), "viewer.js": basename(desktopScript),
      ...Object.fromEntries(workspaceAssets.map(name => [name, name])) },
  }));
  execFileSync(process.execPath, ["--build-sea", basename(configuration)], { cwd: stage, stdio: "inherit" });
  execFileSync(executable, ["--version"], { stdio: "inherit" });

  const [nodeLicense, tunnelLicense, effectLicense, vncLicense, wsLicense] = await Promise.all([
    fetchLicense("https://raw.githubusercontent.com/nodejs/node/" + process.version + "/LICENSE"),
    fetchLicense("https://raw.githubusercontent.com/anomalyco/opentunnel/v" + packageInfo.dependencies["@opentunnel/client"] + "/LICENSE"),
    readFile(join(root, "node_modules/effect/LICENSE"), "utf8"),
    readFile(join(root, "node_modules/@novnc/novnc/LICENSE.txt"), "utf8"),
    readFile(join(root, "node_modules/ws/LICENSE"), "utf8"),
  ]);
  const bundled = new Set(Object.keys(metafile.inputs)
    .map((path) => path.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1])
    .filter((name) => name && !["effect", "ws", "@opentunnel/client", "@opentunnel/protocol"].includes(name)));
  const extraNotices = await Promise.all([...bundled].sort().map(async (name) => {
    const dir = join(root, "node_modules", name);
    const { version } = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    return name + " " + version + "\n\n" + await readFile(join(dir, "LICENSE"), "utf8");
  }));
  await writeFile(join(stage, noticesName), [
    "Node.js " + process.version + "\n\n" + nodeLicense,
    "@opentunnel/client and @opentunnel/protocol\n\n" + tunnelLicense,
    "Effect\n\n" + effectLicense,
    "noVNC " + packageInfo.dependencies["@novnc/novnc"] +
      "\nSource: https://github.com/novnc/noVNC/tree/v" + packageInfo.dependencies["@novnc/novnc"] +
      "\n\n" + vncLicense,
    "ws " + packageInfo.dependencies.ws + "\n\n" + wsLicense,
    "playwright-core " + packageInfo.dependencies["playwright-core"] +
      "\nSee runtime/playwright-core/LICENSE, NOTICE and ThirdPartyNotices.txt.",
    "Tunnel Sans (Inter) and Tunnel Mono (JetBrains Mono)\nSee runtime/fonts/inter-license.txt and mono-license.txt.",
    "Microsoft Edge WebView2 SDK\nSee runtime/webview2/LICENSE.txt.",
    ...extraNotices,
    ...rtcNotices(),
  ].join("\n\n"));
  const documents = ["README.md", "mcp.agent.example.json", "mcp.mxc.example.json", "mcp.workstation.example.json",
    "mcp.computer.example.json", "mcp.vm.example.json", "Dockerfile.vm", "docs/agent-workspace-shell.md",
    "docs/agent-workspace-architecture.md", "docs/agent-workspace-lab.md", "docs/devices.md"];
  documents.push("LICENSE", "docs/remote-desktop.md", "docs/mcp.md", "docs/file-manager.md",
    "docs/ssh-and-self-hosted.md", "docs/building.md",
    "android/workspace/README.md", "android/workspace/runtime-lock.json",
    "android/assistant/README.md", "android/lab/README.md", "android/lists/ListsActivity.java",
    "docs/assets/tunnel-remote.svg", "docs/assets/windows-sessions.png", "docs/assets/windows-host.png",
    "docs/assets/windows-client.png", "docs/assets/windows-connected.png", "docs/assets/windows-notebook.png", "docs/assets/windows-relay.png",
    "docs/assets/windows-agent-grant.png", "docs/assets/windows-agent-access.png",
    "docs/assets/windows-agent-notebook.png", "docs/assets/windows-agent-revoked.png",
    "docs/assets/android-home.png", "docs/assets/android-internet.png", "docs/assets/android-chat.png",
    "docs/assets/windows-tray.png", "docs/assets/windows-files.png", "docs/assets/windows-manager.png", "docs/assets/windows-manager-access.png",
    "docs/assets/windows-manager-light.png", "docs/assets/android-manager.png",
    "docs/assets/windows-phone-internet.png",
    "docs/assets/workspace-overview.png", "docs/assets/workspace-providers.png", "docs/assets/workspace-model.png",
    "docs/assets/workspace-access.png", "docs/assets/workspace-approval.png",
    "docs/assets/workspace-browser.png", "docs/assets/workspace-history.png",
    "docs/assets/android-workspace.png", "docs/assets/android-files.png", "docs/assets/android-editor.png",
    "docs/assets/android-approval.png", "docs/assets/android-result.png", "docs/assets/android-tests.png");
  for (const name of documents) {
    await mkdir(dirname(join(stage, name)), { recursive: true });
    await copyFile(join(root, name), join(stage, name));
  }
  documents.push(await buildApp(stage), ...webview2Libraries);
  await buildSignal(stage);
  documents.push("signal-server.cjs");
  await cp(join(root, "node_modules/playwright-core"), join(stage, "runtime/playwright-core"), { recursive: true });
  const workspaceRuntime = join(stage, "runtime/agent-workspace");
  await mkdir(workspaceRuntime, { recursive: true });
  for (const name of ["AgentWorkspaceAppContainer.cs", "agent-workspace-proxy.mjs", "agent-workspace-mcp.mjs", "agent-workspace-acp.Dockerfile", "agent-workspace-fixture-model.mjs"])
    await copyFile(join(root, "scripts", name), join(workspaceRuntime, name));
  await copyFile(process.execPath, join(workspaceRuntime, "node.exe"));
  buildWindow(join(stage, "runtime"));
  buildRtc(join(stage, "runtime"));

  const stagedArchive = join(stage, archiveName);
  const systemTar = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  execFileSync(systemTar, ["-a", "-cf", stagedArchive, "-C", stage, executableName, ...documents, noticesName, "runtime"], {
    stdio: "inherit",
  });
  const archive = join(outputDirectory, archiveName);
  await rename(stagedArchive, archive);
  const hash = createHash("sha256").update(await readFile(archive)).digest("hex");
  console.log(archive);
  console.log("SHA256 " + hash);
} finally {
  const stagePath = await realpath(stage);
  if (dirname(stagePath) !== await realpath(outputDirectory) || !basename(stagePath).startsWith(".remote-build-")) {
    throw new Error("Не удалось подтвердить путь к временному каталогу сборки.");
  }
  await rm(stagePath, { recursive: true, force: true });
}
