import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const version = "1.0.4402.50";
const hash = "ce932a5fc2e49a050839434eec3d31f8ff0b7cb8e2ffcc79cb541b256f4b1f2b";
const filename = `microsoft.web.webview2.${version}.nupkg`;
const cache = fileURLToPath(new URL("../.local/webview2-sdk/", import.meta.url));
const files = [
  ["lib/net462/Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.Core.dll"],
  ["lib/net462/Microsoft.Web.WebView2.Wpf.dll", "Microsoft.Web.WebView2.Wpf.dll"],
  ["runtimes/win-x64/native/WebView2Loader.dll", "WebView2Loader.dll"],
  ["LICENSE.txt", "runtime/webview2/LICENSE.txt"],
];
export const webview2Libraries = files.slice(0, 3).map(([, name]) => name);

export async function prepareWebView2(dir) {
  await mkdir(cache, { recursive: true });
  const archive = join(cache, filename);
  let bytes = await readFile(archive).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!bytes) {
    const response = await fetch(`https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/${version}/${filename}`, { signal: AbortSignal.timeout(60000) });
    if (!response.ok) throw new Error("WebView2 SDK: " + response.status);
    bytes = Buffer.from(await response.arrayBuffer());
  }
  if (createHash("sha256").update(bytes).digest("hex") !== hash) throw new Error("WebView2 SDK SHA256 mismatch");
  await writeFile(archive, bytes);
  execFileSync(join(process.env.SystemRoot, "System32/tar.exe"), ["-xf", archive, "-C", cache, ...files.map(([source]) => source)], { windowsHide: true });
  await mkdir(join(dir, "runtime/webview2"), { recursive: true });
  await Promise.all(files.map(([source, destination]) => copyFile(join(cache, source), join(dir, destination))));
}
