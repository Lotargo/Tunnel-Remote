// Online integration test. Only run on the dedicated Workspace34 emulator.
// No saved pairing, model calls, writes to the selected project or printed codes.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { once } from "node:events";

const pkg = "dev.tunnelremote.workspace";
const adb = join(process.env.LOCALAPPDATA, "TunnelRemote/AndroidLab/sdk/platform-tools/adb.exe");
function run(...args) {
  return execFileSync(adb, ["-P", "5051", "-s", "emulator-5586", ...args], {
    windowsHide: true, encoding: "utf8", timeout: 25000,
  }).trim();
}
const shell = (...args) => run("shell", ...args);
const key = k => shell("input", "keyevent", "KEYCODE_" + k);
assert.equal(run("emu", "avd", "name").split("\n")[0].trim(), "Workspace34");
assert.equal(shell("getprop", "ro.kernel.qemu"), "1");
const previousLock = shell("locksettings", "get-disabled");
const foreground = () => shell("dumpsys", "activity", "services", pkg).includes("isForeground=true");
const awake = () => /PARTIAL_WAKE_LOCK\s+'TunnelWorkspace:session'/.test(shell("dumpsys", "power"));
const engine = () => {
  const pid = shell("pidof", pkg);
  const children = shell("ps", "-A", "-o", "PID,PPID,NAME").trim().split(/\r?\n/)
    .map(line => line.trim().split(/\s+/)).filter(([, parent, name]) => parent === pid && name === "node");
  assert.ok(children.length);
  return [pid, ...children.map(([id]) => id)].sort();
};
async function wait(test, seconds = 45) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; ) {
    if (test()) return;
    await sleep(350);
  }
  throw Error("Timeout: " + test);
}
async function find(label, owner = pkg) {
  let row;
  await wait(() => {
    const xml = run("exec-out", "uiautomator", "dump", "/dev/tty");
    const nodes = xml.matchAll(/text="([^"]*)"[^>]+package="([^"]+)"[^>]+bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g);
    return row = [...nodes].find(m => m[2] === owner && label.test(m[1]));
  }, 24).catch(() => { throw Error("Missing UI " + label); });
  return row;
}
async function tap(label, owner) {
  const [, , , x, y, right, bottom] = await find(label, owner);
  shell("input", "tap", String((+x + +right) >> 1), String((+y + +bottom) >> 1));
  await sleep(700);
}
async function notification(label) {
  shell("cmd", "statusbar", "expand-notifications");
  await sleep(1000);
  await tap(label, "com.android.systemui");
}
async function wake() {
  key("WAKEUP");
  await sleep(1200);
  shell("wm", "dismiss-keyguard");
  await wait(() => shell("dumpsys", "window", "policy").includes("showing=false"), 10);
  await sleep(1200);
}
assert.ok(!foreground(), "Finish any active session before the test");
shell("am", "start", "-n", pkg + "/.Workspace");
await find(/^Создать приглашение$/);
assert.ok(!awake());
assert.match(shell("dumpsys", "package", pkg), /POST_NOTIFICATIONS: granted=true/);
const home = mkdtempSync(join(tmpdir(), "tr-background-"));
const peer = spawn(process.argv[2] ? resolve(process.argv[2]) : process.execPath,
  [...(process.argv[2] ? [] : ["src/cli.mjs"]), "panel-engine"], {
    env: { ...process.env, TUNNEL_REMOTE_DATA_DIR: home, HOME: home, USERPROFILE: home, LOCALAPPDATA: home },
    windowsHide: true, stdio: ["pipe", "pipe", "inherit"],
  });
const exited = once(peer, "exit");
const send = (action, fields) => peer.stdin.write(JSON.stringify({ action, ...fields }) + "\n");
const events = [];
createInterface({ input: peer.stdout }).on("line", line => {
  const msg = JSON.parse(line);
  if (!msg.book) { events.push(msg); console.log("Windows", msg.state, msg.transport || ""); }
});
async function next(state) {
  await wait(() => events.length || peer.exitCode !== null);
  const msg = events.shift();
  assert.equal(msg?.state, state);
  return msg;
}
let sleeping = false;
try {
  await next("ready");
  await tap(/^Создать приглашение$/);
  const invite = (await find(/^(TR2\||\d{6}$)/))[1];
  send("client", { invite, workspace: true });
  await next("starting");
  const verify = await next("verify");
  if ((await find(/^\d{6}$/))[1] !== verify.code) throw Error("Verification mismatch");
  send("confirm");
  await tap(/Коды совпадают/);
  await next("waiting");
  await next("connected");
  await sleep(4000);
  const original = engine();
  function check() {
    assert.equal(peer.exitCode, null);
    assert.deepEqual(events.map(msg => msg.state), []);
    assert.deepEqual(engine(), original);
    assert.ok(foreground(), "Missing foreground service");
    assert.ok(awake(), "Missing wake lock");
  }
  check();
  key("HOME");
  await sleep(6000);
  check();
  console.log("HOME OK");
  if (previousLock === "true") shell("locksettings", "set-disabled", "false");
  sleeping = true;
  key("SLEEP");
  await sleep(3000);
  assert.match(shell("dumpsys", "power"), /mWakefulness=Asleep/);
  assert.ok(shell("dumpsys", "window", "policy").includes("showing=true"), "Missing keyguard");
  await sleep(30000);
  check();
  console.log("Locked OK");
  await wake();
  sleeping = false;
  await notification(/Соединение с ПК активно/);
  await find(/Новый чат/);
  check();
  console.log("30s asleep, locked, restored from notification OK");
  assert.ok(shell("dumpsys", "window").split("\n").some(l => l.includes("mCurrentFocus=") && l.includes(pkg)));
  key("APP_SWITCH");
  await sleep(1800);
  shell("input", "swipe", "360", "800", "360", "80", "180");
  await wait(() => !shell("dumpsys", "activity", "services", pkg + "/.WorkspaceService").includes("AppBindRecord"), 12);
  check();
  await notification(/Соединение с ПК активно/);
  await find(/Новый чат/);
  check();
  console.log("Recreated Activity, same engine and connection OK");
  key("HOME");
  await notification(/^Отключить$/i);
  await next("closed");
  await wait(() => !foreground() && !awake());
  shell("cmd", "statusbar", "collapse");
  shell("am", "start", "-n", pkg + "/.Workspace");
  await find(/^Создать приглашение$/);
  console.log("Notification disconnect, service and wake lock cleanup OK");
} finally {
  console.log("Closing test peer");
  peer.stdin.end();
  if (sleeping) await wake();
  if (previousLock === "true") shell("locksettings", "set-disabled", "true");
  const timer = setTimeout(() => peer.kill(), 6000);
  await exited;
  clearTimeout(timer);
  rmSync(home, { recursive: true, force: true });
}
