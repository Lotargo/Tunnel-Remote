// Offline smoke test of the packaged app, restricted to the dedicated AVD.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const adb = join(process.env.LOCALAPPDATA, "TunnelRemote/AndroidLab/sdk/platform-tools/adb.exe");
function run(...args) {
  return execFileSync(adb, ["-P", "5051", "-s", "emulator-5586", ...args], {
    windowsHide: true, encoding: "utf8", timeout: 15000,
  }).trim();
}
assert.equal(run("emu", "avd", "name").split("\n")[0].trim(), "Workspace34");
assert.equal(run("shell", "getprop", "ro.kernel.qemu"), "1");
assert.equal(run("shell", "pm", "list", "packages", "com.termux"), "");

async function find(label) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const xml = run("exec-out", "uiautomator", "dump", "/dev/tty");
    const nodes = xml.matchAll(/text="([^"]+)"[^>]+package="dev\.tunnelremote\.workspace"[^>]+bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g);
    for (const hit of nodes) if (label.test(hit[1])) return hit;
    await sleep(350);
  }
  throw Error("Workspace screen missing " + label);
}
async function tap(label) {
  const [, , x, y, right, bottom] = await find(label);
  run("shell", "input", "tap", String((+x + +right) >> 1), String((+y + +bottom) >> 1));
  await sleep(500);
}
await find(/Node\.js v24.*Git 2\./);
await tap(/^Консоль$/);
await find(/^hello-android$/);
await tap(/^node --test$/);
await find(/pass 1.*fail 0.*Код выхода 0/);
await tap(/^git status$/);
await find(/## main.*Код выхода 0/);
await tap(/К проекту$/);
await find(/^Создать приглашение$/);
console.log("Workspace34 OK: built-in Node, sample test, Git, no Termux.");
