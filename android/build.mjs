// Local Android builds using the isolated SDK and a separate signing key per package.
import { buildSync } from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdirSync, existsSync, copyFileSync, writeFileSync, mkdtempSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const target = process.argv[2] || "lab";
if (!["lab", "assistant", "lists"].includes(target)) throw new Error("Expected lab, assistant or lists");
const src = fileURLToPath(new URL(target + "/", import.meta.url));
const out = join(src, "../../.local/android");
mkdirSync(out, { recursive: true });
const build = mkdtempSync(join(out, target + "-"));
const apk = {lab:"TunnelLab.apk", assistant:"TunnelAssistant.apk", lists:"TunnelLists.apk"}[target];
const lab = join(process.env.LOCALAPPDATA, "TunnelRemote/AndroidLab");
const tools = join(lab, "sdk/build-tools/android-14");
const platform = join(lab, "sdk/platforms/android-34/android.jar");
const java = join(lab, "jdk/bin");
const key = join(lab, target + ".p12");
const password = join(lab, target + ".pass");
const run = (exe, ...args) => execFileSync(exe, args, { cwd: build, stdio: "inherit", windowsHide: true });
const jar = (name, ...args) => run(join(java, "java.exe"), "-Xmx320m", "-XX:ActiveProcessorCount=2",
  "-cp", join(tools, "lib", name + ".jar"),
  name === "d8" ? "com.android.tools.r8.D8" : "com.android.apksigner.ApkSignerTool", ...args);

try {
  mkdirSync(join(build, "assets"), { recursive: true });
  for (const name of ["TunnelSans-Regular.ttf", "TunnelSans-SemiBold.ttf", "TunnelMono-SemiBold.ttf",
    "inter-license.txt", "mono-license.txt"]) {
    copyFileSync(join(src, "../../native/fonts", name), join(build, "assets", name));
  }
  copyFileSync(join(src, "../shared/channel.js"), join(build, "assets/channel.js"));
  if(target==="assistant")buildSync({entryPoints:[join(src,"manager-entry.mjs")],bundle:true,
    outfile:join(build,"assets/manager.js"),format:"iife",platform:"browser",target:"chrome100"});
  const files = readdirSync(src);
  for (const name of files.filter(n => /\.(js|css|html)$/.test(n))) {
    copyFileSync(join(src, name), join(build, "assets", name));
  }
  run(join(java, "javac.exe"), "-J-Xmx200m", "-encoding", "UTF-8", "--release", "11",
    "-classpath", platform, "-d", ".", join(src, "../shared/Invitation.java"),
    ...files.filter(n => n.endsWith(".java")).map(n => join(src, n)));
  const classes = readdirSync(build, { recursive: true }).filter(n => n.endsWith(".class"));
  jar("d8", "--min-api", target === "lab" ? "34" : "29", "--lib", platform, "--output", ".", ...classes);
  const aapt = join(tools, "aapt2.exe");
  const resources = [];
  if (existsSync(join(src, "res"))) {
    run(aapt, "compile", "--dir", join(src, "res"), "-o", "res.zip");
    resources.push("res.zip");
  }
  run(aapt, "link", "-I", platform, "--manifest", join(src, "AndroidManifest.xml"),
    "-A", "assets", "-o", "unsigned.apk", ...resources);
  run(join(tools, "aapt.exe"), "add", "unsigned.apk", "classes.dex");
  run(join(tools, "zipalign.exe"), "-f", "4", "unsigned.apk", "aligned.apk");
  if (!existsSync(key)) {
    if (!existsSync(password)) writeFileSync(password, randomBytes(32).toString("hex"), { flag: "wx" });
    run(join(java, "keytool.exe"), "-genkeypair", "-keystore", key, "-storepass:file", password,
      "-alias", target, "-keyalg", "RSA", "-keysize", "2048", "-validity", "3650", "-dname", "CN=Tunnel Remote " + target);
  }
  jar("apksigner", "sign", "--ks", key, "--ks-pass", "file:" + password, "--out", apk, "aligned.apk");
  jar("apksigner", "verify", "--verbose", apk);
  copyFileSync(join(build, apk), join(out, apk));
  console.log(join(out, apk));
} finally {
  rmSync(build, { recursive: true, force: true, maxRetries: 3 });
}
