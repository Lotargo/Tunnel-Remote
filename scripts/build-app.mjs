import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareWebView2, webview2Libraries } from "./webview2.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

export async function buildApp(dir, development = false) {
  if (process.platform !== "win32") throw new Error("Для приложения нужна Windows.");
  mkdirSync(dir, { recursive: true });
  await prepareWebView2(dir);
  const name = "Tunnel Remote.exe";
  execFileSync(join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"), [
    "/nologo", "/target:winexe", "/optimize+", "/platform:x64", "/codepage:65001",
    "/r:System.Web.Extensions.dll", "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll", "/r:System.Xaml.dll",
    ...webview2Libraries.slice(0, 2).map(lib => "/r:" + join(dir, lib)),
    ...["WindowsBase", "PresentationCore", "PresentationFramework"].map(lib =>
      "/r:" + join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/WPF", lib + ".dll")),
    "/resource:" + join(root, "native/Panel.xaml") + ",Panel.xaml",
    "/resource:" + join(root, "native/Manager.xaml") + ",Manager.xaml",
    "/resource:" + join(root, "native/Notebook.xaml") + ",Notebook.xaml",
    "/resource:" + join(root, "native/RemoteDesktop.xaml") + ",RemoteDesktop.xaml",
    ...(development ? ["/define:LOCAL_DEV"] : []), "/out:" + join(dir, name),
    join(root, "native/Devices.cs"),
    join(root, "native/App.cs"), join(root, "native/Updates.cs"), join(root, "native/Tray.cs"), join(root, "native/Notebook.cs"), join(root, "native/Transfers.cs"), join(root, "native/Manager.cs"), join(root, "native/RemoteDesktop.cs"), join(root, "native/WorkspaceWindow.cs"),
  ], { stdio: "inherit", windowsHide: true });
  cpSync(join(root, "native/fonts"), join(dir, "runtime/fonts"), { recursive: true });
  return name;
}

if (import.meta.main) await buildApp(join(root, ".local"), true);
