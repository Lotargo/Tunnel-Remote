import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import packageInfo from "../package.json" with { type: "json" };
import { installerName } from "../src/updates.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = resolve(root, ".local", "dist");
const escape = value => value.replaceAll("$", "$$$$").replaceAll('"', '$\\"');

function compiler() {
  return [process.env.TR_NSIS, join(process.env.LOCALAPPDATA || "", "tauri", "NSIS", "makensis.exe"),
    join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "NSIS", "makensis.exe"),
    join(process.env.ProgramFiles || "C:\\Program Files", "NSIS", "makensis.exe")].find(path => path && existsSync(path)) || "makensis.exe";
}

async function payloadFiles(directory, base = directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await payloadFiles(path, base));
    else if (entry.isFile()) files.push(relative(base, path));
    else throw new Error("Установщик не включает ссылки: " + entry.name);
  }
  return files.sort();
}

export async function buildInstaller(payload, version, outputDirectory) {
  if (process.platform !== "win32" || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Для установщика требуется Windows и стабильная версия.");
  payload = await realpath(payload);
  const files = await payloadFiles(payload);
  if (!files.includes("Tunnel Remote.exe") || !files.includes("tunnel-remote.exe") || !files.some(name => name.startsWith("runtime" + sep))) {
    throw new Error("Распакуйте полный портативный комплект Tunnel Remote.");
  }
  await mkdir(outputDirectory, { recursive: true });
  const output = join(await realpath(outputDirectory), installerName);
  const stage = await mkdtemp(join(await realpath(outputDirectory), ".installer-build-"));
  try {
    const install = ["!macro InstallPayload"], remove = ["!macro RemovePayload"], check = ["!macro CheckPayload failure"];
    const directories = new Set();
    let previous;
    for (const file of files) {
      const directory = dirname(file);
      if (directory !== previous) {
        install.push(`  SetOutPath "$Stage${directory === "." ? "" : "\\" + escape(directory)}"`);
        previous = directory;
      }
      install.push(`  File "${escape(join(payload, file))}"`);
      remove.push(`  Delete "$Backup\\${escape(file)}"`);
      for (let parent = directory; parent !== "."; parent = dirname(parent)) directories.add(parent);
      if (file.toLowerCase().endsWith(".exe")) {
        check.push("  ClearErrors", `  IfFileExists "$INSTDIR\\${escape(file)}" 0 +4`,
          `  FileOpen $R0 "$INSTDIR\\${escape(file)}" a`, "  IfErrors ${failure}", "  FileClose $R0");
      }
    }
    for (const directory of [...directories].sort((a, b) => b.length - a.length)) remove.push(`  RMDir "$Backup\\${escape(directory)}"`);
    const include = join(stage, "payload.nsh");
    await writeFile(include, [...install, "!macroend", ...remove, "!macroend", ...check, "!macroend", ""].join("\n"));
    execFileSync(compiler(), ["/V2", "/INPUTCHARSET", "UTF8", "/DVERSION=" + version,
      "/DOUTPUT=" + output, "/DPAYLOAD_INCLUDE=" + include, join(root, "installer", "windows.nsi")], { stdio: "inherit", windowsHide: true });
    return output;
  } finally {
    const resolved = await realpath(stage);
    if (dirname(resolved) !== await realpath(outputDirectory) || !basename(resolved).startsWith(".installer-build-")) throw new Error("Некорректная временная папка NSIS.");
    await rm(resolved, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const version = packageInfo.version;
  const zip = join(dist, `tunnel-remote-v${version}-win-x64.zip`);
  if (!existsSync(zip)) throw new Error("Сначала соберите портативный архив: npm run package:win");
  const stage = await mkdtemp(join(dist, ".installer-payload-"));
  try {
    execFileSync(join(process.env.SystemRoot, "System32", "tar.exe"), ["-xf", zip, "-C", stage], { windowsHide: true, stdio: "inherit" });
    console.log(await buildInstaller(stage, version, join(dist, "v" + version)));
  } finally {
    const resolved = await realpath(stage);
    if (dirname(resolved) !== await realpath(dist) || !basename(resolved).startsWith(".installer-payload-")) throw new Error("Некорректная временная папка установщика.");
    await rm(resolved, { recursive: true, force: true });
  }
}
