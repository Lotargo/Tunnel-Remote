import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

export function buildWindow(dir, demo = false) {
  if (process.platform !== "win32") throw new Error("Для UI Automation нужна Windows.");
  const framework = join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319");
  const source = demo ? "test/WindowDemo.cs" : "native/WindowHost.cs";
  const name = demo ? "window-demo.exe" : "window-host.exe";
  mkdirSync(dir, { recursive: true });
  const wpf = ["WindowsBase", "UIAutomationClient", "UIAutomationTypes"];
  if (demo) wpf.push("PresentationCore", "PresentationFramework");
  execFileSync(join(framework, "csc.exe"), [
    "/nologo", "/optimize+", "/platform:x64", "/codepage:65001", "/r:System.Web.Extensions.dll",
    ...(demo ? ["/r:System.Xaml.dll"] : ["/r:System.Windows.Forms.dll", "/r:System.Drawing.dll"]),
    ...wpf.map(lib => "/r:" + join(framework, "WPF", lib + ".dll")),
    "/out:" + join(dir, name), join(root, source),
    ...(demo ? [] : [join(root, "native/ComputerHost.cs"), join(root, "native/FullDesktopHost.cs")]),
  ], { stdio: "inherit", windowsHide: true });
}

if (import.meta.main) {
  const dir = join(root, ".local/runtime");
  buildWindow(dir);
  if (process.argv.includes("--demo")) buildWindow(dir, true);
}
