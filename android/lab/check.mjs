// Attended pairing fixture. Refuse to send UI input to any other target.
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { once } from "node:events";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { relayOnce } from "../relay.mjs";
import { connectHarness } from "../harness.mjs";

const dir = resolve(".local/android");
const adb = join(process.env.LOCALAPPDATA, "TunnelRemote/AndroidLab/sdk/platform-tools/adb.exe");
const call = (...args) => execFileSync(adb, ["-P", "5051", "-s", "emulator-5582", ...args],
  { windowsHide: true, timeout: 15000, encoding: "utf8" }).trim();
assert.equal(call("emu", "avd", "name").split(/\r?\n/)[0].trim(), "TunnelLab34");
assert.equal(call("shell", "getprop", "ro.kernel.qemu"), "1");
const assistant = process.argv.includes("--assistant");
const roundtrip = process.argv.includes("--roundtrip");
let challenge;
if (roundtrip) {
  assert.ok(assistant && process.argv.length === 4,"Use only --assistant --roundtrip");
  assert.ok(/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(process.env.CODEX_THREAD_ID || "") &&
    process.env.TR_ROUNDTRIP_THREAD === process.env.CODEX_THREAD_ID,"Explicit target must match this Codex chat");
  const code = call("shell","cat","/proc/sys/kernel/random/uuid").slice(0,8);
  assert.match(code,/^[a-f0-9]{8}$/);
  challenge = {
    code, answer:"Принято " + code,
    draft:"Проверка WebRTC с Android. Код " + code + ". Ответь только словом Принято и этим кодом через пробел.",
  };
}
const pkg = assistant ? "dev.tunnelremote.assistant" : "dev.tunnelremote.lab";
const component = assistant ? "AssistantActivity" : "LabActivity";
const activity = pkg + "/." + component;
// Reset only the test task. Android can revoke the assistant role on force-stop (-S).
const reset = assistant ? ["-f", "0x10008000"] : ["-S"]; // NEW_TASK | CLEAR_TASK
const focus = (voice=false) => assert.ok(call("shell", "dumpsys", "window").split("\n")
  .some(line => line.includes("mCurrentFocus=") && line.includes(voice ? " VoiceInteractionSession}" : pkg + "/")), "Test activity not focused");
async function screen(pattern, attempts = 4, voice=false) {
  for (let i = 0; i < attempts; i++) {
    await sleep(350);
    focus(voice);
    const xml = call("exec-out", "uiautomator", "dump", "/dev/tty");
    if (voice) assert.ok(xml.includes('package="'+pkg+'"') && xml.includes("Tunnel / Assistant"));
    const nodes = [...xml.matchAll(/text="([^"]+)"[^>]*?bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g)];
    if (nodes.some(n => pattern.test(n[1]))) return nodes;
  }
  throw new Error("Missing UI element " + pattern.source);
}
function tap(nodes, pattern, voice=false) {
  const match = nodes.find(n => pattern.test(n[1]));
  assert.ok(match, "Missing button " + pattern.source);
  const [x, y, right, bottom] = match.slice(2).map(Number);
  focus(voice);
  call("shell", "input", "tap", String((x + right) >> 1), String((y + bottom) >> 1));
}

// Exercise the offline menus without granting access to notifications or changing the assistant role.
if (assistant && process.argv.includes("--local")) {
  call("shell", "am", "start", ...reset, "-W", "-n", activity, "-a", "android.intent.action.SEND",
    "-t", "text/plain", "--es", "android.intent.extra.TEXT", "Fixture_25.12.2026_17:20");
  await sleep(6800); // let the transient shared-text hint leave the layout
  const press = async pattern => tap(await screen(pattern), pattern);
  await press(/^Экран$/);
  await press(/^Разобрать текст$/);
  const result = await screen(/^Время и даты/);
  assert.ok(result.some(n => /^Время и даты.*25\.12\.2026  ·  17:20/.test(n[1])));
  tap(result, /^ГОТОВО$/i);
  await press(/^Назад$/);
  await press(/^Приложения$/);
  await press(/^Clock.*com\.android\.deskclock$/);
  const options = await screen(/^Сведения и разрешения$/);
  assert.ok(options.some(n => n[1] === "Запустить"));
  assert.ok(options.some(n => n[1] === "Настройки уведомлений"));
  console.log("Shared text date, time and local application controls verified");
  process.exit(0);
}

const home = mkdtempSync(join(dir, "run-"));
const env = { ...process.env, TR_RTC_LOOPBACK_ONLY: "1", TUNNEL_REMOTE_DATA_DIR: home };
const discover = assistant && process.argv.includes("--discover");
const currentDevice = assistant && process.argv.includes("--current-device");
const current = assistant && (roundtrip || currentDevice || process.argv.includes("--current"));
const devices = assistant && process.argv.includes("--devices");
const automatic = process.argv.includes("--automatic");
const keepAuto = automatic && process.argv.includes("--keep-auto");
if (automatic) assert.ok(devices && process.argv.includes("--with-controls") && !current);
const queueFixture = assistant && (devices || process.argv.includes("--queue-fixture"));
const embedded = assistant && (current || discover || queueFixture || process.argv.includes("--panel"));
const internet = process.argv.includes("--internet");
if (internet) {
  assert.ok(embedded && !current && !discover && process.env.TR_INTERNET_TEST_DIR,
    "Use --assistant --panel or --queue-fixture with an isolated TR_INTERNET_TEST_DIR");
  env.TUNNEL_REMOTE_DATA_DIR = resolve(process.env.TR_INTERNET_TEST_DIR);
  delete env.TR_RTC_LOOPBACK_ONLY;
}
const marker = join(env.TUNNEL_REMOTE_DATA_DIR, "active.pair-session");
const deviceMarker = join(env.TUNNEL_REMOTE_DATA_DIR, "android.pair-session");
if (current) {
  assert.ok(/^[\da-f-]{36}$/i.test(process.env.CODEX_THREAD_ID || ""),"Run inside the selected Codex chat");
  if (currentDevice) {
    assert.ok(process.argv.length===4 && process.env.TR_DEVICE_THREAD===process.env.CODEX_THREAD_ID,
      "Use only --assistant --current-device with the selected thread");
    delete env.TR_DEVICE_THREAD;
  } else if (!roundtrip) assert.ok(process.env.TR_EXPECT_COMMENT?.length >= 12,"Set TR_EXPECT_COMMENT to a new public progress phrase");
  delete env.TR_EXPECT_COMMENT;
  delete env.TR_ROUNDTRIP_THREAD;
}
if (queueFixture) {
  assert.ok(!current && !discover);
  env.APPDATA = env.USERPROFILE = env.HOME = env.CODEX_HOME = home;
  if (devices) env.TR_LAB_DEVICE_REPLY = join(home,"device-answer.txt");
  else delete env.TR_LAB_DEVICE_REPLY;
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  const bin = join(home,"npm/node_modules/@openai/codex/node_modules/@openai",
    "codex-win32-" + process.arch,"vendor",arch + "-pc-windows-msvc/bin");
  mkdirSync(bin,{recursive:true});
  copyFileSync(process.execPath,join(bin,"codex.exe"));
  copyFileSync(resolve("android/lab/fixture-queue.cjs"),join(home,"app-server"));
} else if (embedded && !discover && !current) {
  // Isolate CLI discovery from the operator's accounts. This disposable Node
  // executable sees only the synthetic ACP script in the lab profile.
  env.APPDATA = env.USERPROFILE = env.HOME = home;
  const bin = join(home,"npm/node_modules/opencode-ai/bin");
  mkdirSync(bin,{recursive:true});
  copyFileSync(process.execPath,join(bin,"opencode.exe"));
  copyFileSync(resolve("android/lab/fixture-acp.cjs"),join(home,"acp"));
}
const panel = spawn(process.env.TR_EXE || process.execPath,
  process.env.TR_EXE ? ["panel-engine"] : ["src/cli.mjs", "panel-engine"], { env, windowsHide: true });
const closed = once(panel, "close");
const lines = createInterface({ input: panel.stdout })[Symbol.asyncIterator]();
const send = (action, fields = {}) => panel.stdin.write(JSON.stringify({ action, ...fields }) + "\n");
const next = async state => {
  let timeout;
  const result = await Promise.race([lines.next(), new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error("Timed out waiting for " + state)), state === "inviting" ? 300000 : 50000);
  })]).finally(() => clearTimeout(timeout));
  assert.ok(!result.done);
  const msg = JSON.parse(result.value);
  if(state==="closed" && msg.state==="managerEvent" && process.argv.includes("--manager"))return next(state);
  console.log("Windows:", msg.state);
  assert.equal(msg.state, state);
  return msg;
};
const client = new Client({ name: "android-lab", version: "1" });
let forward;
async function checkCurrentDevice(adapter) {
  const command = [...adapter.args.slice(0,-1),"phone","battery"];
  const read = spawn(adapter.command,command,{env,windowsHide:true,stdio:["ignore","pipe","pipe"]});
  const exit = once(read,"close");
  let result = "";
  read.stdout.setEncoding("utf8").on("data",chunk=>{result+=chunk;});
  try {
    const accept = /^Передать один раз$/i;
    const nodes = await screen(accept);
    const charge = nodes.map(n=>n[1].match(/Заряд батареи \d+ %/)?.[0]).find(Boolean);
    assert.ok(charge,"Approve only the lab battery level");
    tap(nodes,accept);
    assert.equal((await exit)[0],0);
    assert.deepEqual(JSON.parse(result),{status:"approved",text:charge});
    console.log("Matching current Desktop session and Android battery:",charge);
  } finally { if (read.exitCode === null) read.kill(); }
}
async function checkDevices(mcp) {
  const phone = new Client({name:"android-devices-lab",version:"1"});
  const toolEnv = {...env,...mcp.env};
  for (const key of ["CODEX_THREAD_ID","OPENCODE_SESSION_ID","TR_PHONE_SESSION"]) delete toolEnv[key];
  await phone.connect(new StdioClientTransport({...mcp,env:toolEnv}));
  const ask = async (action,value) => {
    const r = await phone.callTool({name:"android_request",arguments:{action,value}},undefined,{timeout:100000});
    assert.ok(!r.isError,"Phone command failed");
    const data = JSON.parse(r.content[0].text);
    console.log("Device result:",action,data.status);
    return data;
  };
  const press = async pattern => tap(await screen(pattern),pattern);
  const allow = /^Передать один раз$/i;
  try {
    assert.deepEqual((await phone.listTools()).tools.map(t=>t.name),["android_request"]);
    if (process.argv.includes("--with-controls")) {
      const target = "dev.tunnelremote.lists";
      const focused = () => call("shell","dumpsys","window").split("\n").some(l=>l.includes("mCurrentFocus=") && l.includes(target+"/"));
      const send = async (action,suffix="",confirm=/^Выполнить один раз$/)=>{
        const answer = ask(action,target+suffix);
        if (automatic) return answer;
        const nodes = await screen(confirm,5,true);
        assert.ok(nodes.some(n=>n[1].includes(target)));
        tap(nodes,confirm,true);
        return answer;
      };
      assert.match(call("shell","settings","get","secure","voice_interaction_service"),/^dev\.tunnelremote\.assistant\//);
      if (automatic) {
        const apps = (await ask("apps")).text;
        assert.match(apps,/^Tunnel Lists\ndev\.tunnelremote\.lists$/);
        assert.match((await ask("battery")).text,/Заряд батареи/);
        const other = ask("open","com.android.deskclock");
        await press(/^Отклонить$/i);
        assert.deepEqual(await other,{status:"denied"});
      }
      const start = ask("controls",target);
      if (!automatic) await press(/^Открыть панель$/i);
      await sleep(1700);
      assert.ok(focused(),"Test list not focused");
      call("shell","input","keyevent","KEYCODE_ASSIST");
      await sleep(1300);
      const list = /^Передать команды$/;
      if (!automatic) {
        const commands = await screen(list,4,true);
        assert.ok(commands.some(n=>n[1].includes(target) && n[1].includes("tap.help")));
        tap(commands,list,true);
      }
      assert.match((await start).text,/type.item/);
      assert.deepEqual(await ask("tap","com.android.deskclock/help"),{status:"unavailable"});
      assert.deepEqual(await ask("tap",target+"/missing"),{status:"unavailable"});
      if (!automatic) assert.deepEqual(await send("type","/item Denied",/^Отклонить$/),{status:"denied"});
      assert.equal((await send("tap","/help")).status,"approved");
      assert.deepEqual(await ask("tap",target+"/help"),{status:"unavailable"});
      assert.match((await send("controls","",list)).text,/scroll.down/);
      assert.equal((await send("scroll","/down")).status,"approved");
      assert.equal((await send("scroll","/up")).status,"approved");
      assert.equal((await send("back")).status,"approved");
      const note = "Проверить сборку " + Date.now().toString().slice(-6);
      assert.equal((await send("type","/item "+note)).status,"approved");
      assert.equal((await send("tap","/add")).status,"approved");
      if (automatic) {
        console.log("Automatic app session completed without approval taps");
      }
      if (automatic && !keepAuto) {
        const stop = /^Включить подтверждения/;
        tap(await screen(stop,4,true),stop,true);
        await sleep(500);
        const manual = ask("type",target+"/item Denied");
        const decline=/^Отклонить$/;
        tap(await screen(decline,4,true),decline,true);
        assert.deepEqual(await manual,{status:"denied"});
        console.log("Revoke in panel restored per-action approval");
      }
      const exit = /^Вернуться в Tunnel/;
      tap(await screen(exit,4,true),exit,true);
      await sleep(1300);
      await screen(/^Отключить ПК$/);
      assert.deepEqual(await ask("tap",target+"/help"),{status:"denied"});
      const open = ask("open",target);
      if (!keepAuto) await press(/^Открыть один раз$/i);
      assert.equal((await open).status,"approved");
      await sleep(1200);
      assert.ok(focused());
      const xml = call("exec-out","uiautomator","dump","/dev/tty");
      assert.ok(xml.includes(note) && !xml.includes('text="Denied"'),"Expected saved item in Tunnel Lists");
      assert.ok(focused());
      if (process.argv.includes("--save-list")) {
        const png = execFileSync(adb,["-P","5051","-s","emulator-5582","exec-out","screencap","-p"],
          {windowsHide:true,timeout:15000,maxBuffer:8 * 1024 * 1024});
        assert.ok(focused());
        writeFileSync(join(dir,"tunnel-lists.png"),png);
      }
      call("shell","input","keyevent","BACK");
      await sleep(1000);
      await screen(/^Отключить ПК$/);
      console.log("Direct Actions: isolation, rejection, controls, scroll, back, type, tap and saved list verified");
    }
    if (process.argv.includes("--with-screen")) {
      const read = ask("screen");
      await press(/^Выбрать окно$/i);
      await sleep(1200);
      call("shell","am","start","-W","-a","android.intent.action.SHOW_ALARMS");
      await sleep(1300);
      assert.ok(call("shell","dumpsys","window").split("\n").some(l=>l.includes("mCurrentFocus=") && l.includes("com.android.deskclock/")));
      assert.match(call("shell","settings","get","secure","voice_interaction_service"),/^dev\.tunnelremote\.assistant\//);
      call("shell","input","keyevent","KEYCODE_ASSIST");
      await sleep(1400);
      const voicePress = async pattern=>tap(await screen(pattern,4,true),pattern,true);
      await voicePress(/^Разобрать экран$/);
      await voicePress(/^Проверить в Tunnel$/);
      await sleep(1400);
      const review = await screen(allow);
      assert.ok(review.some(n=>n[1].includes("Alarm")));
      tap(review,allow);
      assert.match((await read).text,/Alarm/);
      console.log("System assistant, selected screen, preview and retained connection verified");
    }
    if (keepAuto) {
      const read = ask("screen");
      await press(/^Отклонить$/i);
      assert.deepEqual(await read,{status:"denied"});
      const charge=(await ask("battery")).text;
      assert.match(charge,/Заряд батареи/);
      console.log("Screen manual review and automatic grant until disconnect verified");
      return charge;
    }
    const first = ask("battery");
    await press(/^Отклонить$/i);
    assert.deepEqual(await first,{status:"denied"});
    console.log("Decline verified");
    const second = ask("battery");
    await press(allow);
    const battery = (await second).text;
    assert.match(battery,/^Заряд батареи \d+ %$/);
    console.log("One-time battery confirmation verified");
    const apps = ask("apps","com.android.deskclock");
    await press(allow);
    assert.match((await apps).text,/com\.android\.deskclock/);
    console.log("Filtered launchers verified");
    if (process.argv.includes("--with-notification")) {
      call("shell","cmd","notification","post","-t","TunnelLabNote","tunnel-test","AndroidSample");
      await sleep(600);
      const notice = ask("notifications");
      await press(/TunnelLabNote.*AndroidSample/);
      await press(/^Проверить$/i);
      await press(allow);
      const value = (await notice).text;
      assert.match(value,/TunnelLabNote\nAndroidSample$/);
      assert.ok(!value.includes("\n\n"));
      console.log("Selected notification and final preview verified");
    }
    const open = ask("open","com.android.deskclock");
    await press(/^Открыть один раз$/i);
    assert.equal((await open).status,"approved");
    await sleep(1300);
    assert.ok(call("shell","dumpsys","window").split("\n").some(l=>l.includes("mCurrentFocus=") && l.includes("com.android.deskclock/")));
    call("shell","input","keyevent","BACK");
    await sleep(1300);
    await screen(/^Отключить ПК$/);
    console.log("Approved launcher and retained connection verified");
    return battery;
  } finally { await phone.close(); }
}
async function checkRoundtrip({draft,answer,code}) {
  const before = await screen(/^На ПК$/);
  assert.ok(before.some(n=>n[1] === draft) && !before.some(n=>n[1] === answer),"Unexpected initial Android view");
  const started = Date.now();
  console.log("Android challenge:",code);
  tap(before,/^На ПК$/);
  // No further input until a distinct final answer appears on the same connection.
  const deadline = started + 8 * 60000;
  let queued = false;
  while (Date.now() < deadline) {
    const view = await screen(/^Отключить ПК$/);
    if (!queued && view.some(n=>n[1].startsWith("В очереди Codex"))) {
      queued = true;
      console.log("Android queue receipt:",code);
    }
    if (!view.some(n=>n[1] === answer)) {
      if (view.some(n=>n[1] === "Озвучить")) throw new Error("Android returned an unexpected answer");
      continue;
    }
    assert.ok(view.some(n=>n[1] === "Codex") && view.some(n=>n[1] === draft));
    assert.ok(!view.some(n=>n[1] === "Отменить запрос"));
    console.log("Android exact reply:",code,"elapsed ms:",Date.now()-started);
    tap(view,/^Отключить ПК$/);
    await next("closed");
    const disconnected = await screen(/^Подключить ПК$/);
    assert.ok(disconnected.some(n=>n[1] === answer) && !existsSync(marker));
    focus();
    const png = execFileSync(adb,["-P","5051","-s","emulator-5582","exec-out","screencap","-p"],
      {windowsHide:true,timeout:15000,maxBuffer:8 * 1024 * 1024});
    assert.equal(png.subarray(0,8).toString("hex"),"89504e470d0a1a0a");
    writeFileSync(join(dir,"roundtrip-"+code+".png"),png,{flag:"wx"});
    console.log("Android roundtrip passed:",code);
    return;
  }
  throw new Error("No matching Android reply in eight minutes");
}
async function localPair() {
  const create = /^Создать приглашение/;
  tap(await screen(create), create);
  const nodes = await screen(/^TR1\|/);
  const invitation = nodes.find(n => n[1].startsWith("TR1|"))[1];
  const port = invitation.match(/\|127\.0\.0\.1:(\d+)\|$/)?.[1];
  assert.ok(port);
  forward = "tcp:" + call("forward", "tcp:0", "tcp:" + port);
  const invite = invitation.replace(":" + port + "|", ":" + forward.slice(4) + "|");
  send("client", { invite, phone:embedded });
  await next("starting");
  const { code } = await next("verify");
  call("forward", "--remove", forward);
  forward = null;
  return code;
}
async function internetPair() {
  send("phoneInvite");
  await next("starting");
  const {invite} = await next("inviting");
  assert.ok(/^TRP1\|[a-z0-9]+\|phone\.[a-z0-9-]+\.opentunnel\.xyz\|[\w-]{43}\|[\w-]{43}$/.test(invite));
  const join = /^Подключиться через интернет$/;
  await screen(join);
  const field = call("exec-out", "uiautomator", "dump", "/dev/tty")
    .match(/resource-id="pcInvite"[^>]+bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
  assert.ok(field);
  focus();
  const [left,top,right,bottom] = field.slice(1).map(Number);
  call("shell","input","tap",String((left+right)>>1),String((top+bottom)>>1));
  await sleep(600);
  focus();
  execFileSync(adb, ["-P","5051","-s","emulator-5582","shell","-T"], {
    input: "input text '" + invite + "'\n", timeout: 20000, windowsHide: true,
  });
  tap(await screen(join),join);
  const {code, transport} = await next("verify");
  console.log("Phone route:", transport);
  assert.match(transport, /^(direct|relay)$/);
  if (process.env.TR_EXPECT_ROUTE) assert.equal(transport, process.env.TR_EXPECT_ROUTE);
  return code;
}
async function check() {
  const adapter = (await next("ready")).mcp;
  const draft = roundtrip ? "'" + challenge.draft + "'" : "TunnelFixture";
  const share = assistant ? ["-a", "android.intent.action.SEND", "-t", "text/plain", "--es", "android.intent.extra.TEXT", draft] : [];
  call("shell", "am", "start", ...reset, "-W", "-n", activity, ...share);
  if (assistant) tap(await screen(/^Подключить ПК$/), /^Подключить ПК$/);
  const code = internet ? await internetPair() : await localPair();
  const verify = await screen(/^\d{3} \d{3}$/);
  assert.ok(verify.some(n => n[1] === code.slice(0, 3) + " " + code.slice(3)), "Fingerprint mismatch");
  send("confirm");
  await next("waiting");
  assert.ok(!existsSync(marker), "Access before Android approval");
  if (process.argv.includes("--reject")) {
    tap(verify, /^Отклонить$/);
    await next("closed");
    assert.ok(!existsSync(marker), "Adapter published after rejection");
    return;
  }
  if (devices || currentDevice) {
    tap(verify,/Запросы к устройству/);
    const choose = /^Без подтверждений$/;
    const options = await screen(choose);
    assert.ok(!options.some(n=>n[1].includes("dev.tunnelremote.lists")));
    if (automatic) {
      tap(options,choose);
      const target = /^Tunnel Lists.*dev\.tunnelremote\.lists$/;
      for (let i=0;i<8;i++) {
        const choices = await screen(/^Без подтверждений до отключения ПК$/i);
        if (choices.some(n=>target.test(n[1]))) { tap(choices,target); break; }
        focus();
        call("shell","input","swipe","360","970","360","520","350");
      }
      const selected = await screen(/^Вернуть подтверждения$/);
      assert.ok(selected.some(n=>n[1].includes("dev.tunnelremote.lists")));
    }
  }
  const accept = assistant ? /^Разрешить обмен$/ : /^Разрешить доступ$/;
  tap(devices || currentDevice ? await screen(accept) : verify,accept);
  if (embedded) {
    const ready = await next("phoneReady");
    if(process.argv.includes("--manager")){
      assert.ok(ready.manager && !current && !devices && process.argv.includes("--panel"));
      const {checkManager}=await import("./manager.mjs");
      return checkManager({home,call,send,next,screen,tap});
    }
    if(process.argv.includes("--files")){
      assert.ok(ready.transfers && !current && !devices && process.argv.includes("--panel"));
      const {checkFiles}=await import("./transfer.mjs");
      return checkFiles({home,call,send,next,screen,tap});
    }
    assert.ok(!existsSync(marker),"Embedded bridge must not publish paired access");
    if (queueFixture) {
      send("sessions",{provider:"codex",revision:1});
      const {rows} = await next("sessions");
      assert.equal(rows.length,1);
      assert.equal(rows[0].title,"Lab queue");
      send("queue",{token:rows[0].token,expectedThreadId:"f4f82321-6dc4-45f1-b174-7910c1627733"});
      await next("bridgeStarting");
      const active = await next("bridgeActive");
      assert.equal(active.device,devices);
      tap(await screen(/^На ПК$/),/^На ПК$/);
      let expected = "Queue fixture delivered";
      if (devices) {
        await screen(/^Codex принял сообщение/);
        const battery = await checkDevices(active.mcp);
        writeFileSync(env.TR_LAB_DEVICE_REPLY,battery,{flag:"wx"});
        expected += " · " + battery;
      }
      const result = await screen({test:v=>v===expected,source:"queue reply"});
      tap(result,/^Отключить ПК$/);
      await next("closed");
      for (let i=0;i<30 && existsSync(deviceMarker);i++) await sleep(100);
      assert.ok(!existsSync(deviceMarker),"Device channel remained available");
      console.log("Integrated queue: selected session, send, matched response and disconnect passed");
      return;
    }
    if (current) {
      const expectedThreadId = process.env.CODEX_THREAD_ID;
      send("sessions",{provider:"codex",revision:1});
      const {rows} = await next("sessions");
      const matches = rows.filter(row=>row.shortId === expectedThreadId.slice(-8));
      assert.equal(matches.length,1,"Need one matching Codex chat");
      assert.equal(matches[0].mode,"saved");
      send(roundtrip || currentDevice ? "queue" : "observe",{token:matches[0].token,expectedThreadId});
      await next("bridgeStarting");
      const active = await next("bridgeActive");
      if (currentDevice) {
        assert.ok(active.device && active.mcp.args.at(-1)==="phone-mcp");
        await checkCurrentDevice(adapter);
        tap(await screen(/^Отключить ПК$/),/^Отключить ПК$/);
        await next("closed");
        return;
      }
      if (roundtrip) return checkRoundtrip(challenge);
      const watch = /^Смотреть текущую задачу Codex$/;
      tap(await screen(watch),watch);
      const initial = await screen(/^Только просмотр/);
      const expected = process.env.TR_EXPECT_COMMENT;
      assert.ok(!initial.some(n=>n[1].includes(expected)),"Use a new commentary phrase");
      console.log("Watching selected Desktop turn. Waiting for new public commentary on Android.");
      const view = await screen({test:value=>value.includes(expected),source:"new commentary"},40);
      console.log("New commentary from exact Desktop chat matched in Android UI");
      tap(view,/^Закончить просмотр$/);
      const stopped = await screen(/^Просмотр завершён\. Задача продолжается на ПК\.$/);
      assert.ok(stopped.some(n=>n[1] === "TunnelFixture"),"Draft lost while watching");
      tap(stopped,/^Отключить ПК$/);
      await next("closed");
      assert.ok(!existsSync(marker));
      console.log("Read-only follow, cancel and disconnect verified");
      return;
    }
    if (discover) {
      let revision = 0;
      for (const provider of ["codex","opencode","agy"]) {
        send("sessions",{provider,revision:++revision});
        const page = await next("sessions");
        assert.equal(page.revision,revision);
        assert.ok(!page.info.startsWith("Не удалось"),provider);
        console.log(provider,page.rows.length,"catalog entries");
      }
      send("stop");
      await next("closed");
      return;
    }
    send("sessions",{provider:"opencode",revision:1,folder:home});
    const {rows,info} = await next("sessions");
    assert.equal(rows.length,1,info);
    assert.equal(rows[0].title,"Fixture session");
    send("bridge",{token:rows[0].token});
    await next("bridgeStarting");
    await next("bridgeActive");
    tap(await screen(/^На ПК$/),/^На ПК$/);
    const request = await next("approval");
    assert.match(request.details,/demo-action/);
    send("decision",{token:request.token,allow:false});
    await next("resolved");
    const result = await screen(/^Fixture declined on Windows$/);
    tap(result,/^Отключить ПК$/);
    await next("closed");
    console.log("Integrated panel: listing, session selection, approval, response and disconnect passed");
    return;
  }
  await next("connected");
  await client.connect(new StdioClientTransport({ ...adapter, env }), { timeout: 10000 });
  await next("streaming");
  const names = (await client.listTools()).tools.map(t => t.name).sort();
  if (assistant) return checkAssistant(names);
  assert.deepEqual(names, ["android_lab_press", "android_lab_state", "android_lab_view"]);
  const tool = async (name, args = {}) => (await client.callTool({ name, arguments: args }, undefined, { timeout: 8000 })).content[0];
  const image = async name => {
    const item = await tool("android_lab_view");
    assert.equal(item.mimeType, "image/png");
    const data = Buffer.from(item.data, "base64");
    assert.equal(data.readUInt32BE(0), 0x89504e47);
    writeFileSync(join(dir, name + ".png"), data);
    return data;
  };
  await assert.rejects(tool("android_lab_press", { x: 1 }));
  assert.equal(JSON.parse((await tool("android_lab_state")).text).taps, 0);
  const before = await image("before");
  assert.equal(JSON.parse((await tool("android_lab_press")).text).taps, 1);
  await sleep(500);
  const after = await image("after");
  assert.ok(!after.equals(before), "Image did not change");
  const result = await screen(/^Нажатий: 1$/);
  console.log("Android independently confirmed 0 -> 1. PNG bytes:", before.length, after.length);
  if (process.argv.includes("--background")) {
    focus();
    call("shell", "input", "keyevent", "KEYCODE_HOME");
  } else tap(result, /^Отключить$/);
  await next("closed");
  for (let i = 0; i < 50 && existsSync(marker); i++) await sleep(100);
  assert.ok(!existsSync(marker), "Adapter still published after stop");
}

async function checkAssistant(names) {
  assert.deepEqual(names, ["assistant_answer", "assistant_file", "assistant_next", "assistant_progress"]);
  const tool = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args },
    undefined, { timeout: 8000 })).content[0].text);
  assert.equal(await tool("assistant_next"), null, "Shared draft leaked before Send");
  await assert.rejects(tool("android_lab_press"));
  if (process.argv.includes("--watch")) {
    await tool("assistant_next",{provider:"codex-live"});
    tap(await screen(/^Смотреть текущую задачу Codex$/),/^Смотреть текущую задачу Codex$/);
    await sleep(600);
    const watch = await tool("assistant_next");
    assert.ok(watch.watch && watch.text === "");
    const threadId = "fixture";
    const rpc = {
      notify() {},
      async request(method) {
        switch (method) {
          case "initialize": return {};
          case "thread/resume":
          case "thread/read": return {thread:{id:threadId,status:{type:"active"}}};
          case "thread/turns/list": return {data:[{id:"current",status:"inProgress",items:[
            {type:"commandExecution",status:"inProgress",command:"private"},
          ]}]};
          default: throw new Error("Unexpected call in observer");
        }
      },
    };
    const generate = await connectHarness(rpc,"codex-live",threadId);
    const relay = relayOnce(client,generate,AbortSignal.timeout(45000),"codex-live");
    await sleep(700);
    const view = await screen(/^◉ Команда на ПК$/);
    assert.ok(!view.some(n => n[1].includes("private")));
    tap(view,/^Закончить просмотр$/);
    assert.equal(await relay,false);
    const stopped = await screen(/^Просмотр завершён\. Задача продолжается на ПК\.$/);
    assert.ok(stopped.some(n => n[1] === "TunnelFixture"), "Draft lost while watching");
    await assert.rejects(tool("assistant_answer",{id:watch.id,text:"late"}));
    tap(stopped,/^Отключить ПК$/);
    await next("closed");
    console.log("Codex observation over WebRTC, stop and draft preservation verified");
    return;
  }
  tap(await screen(/^На ПК$/), /^На ПК$/);
  await sleep(600);
  const { id, text } = await tool("assistant_next");
  assert.equal(text, "TunnelFixture");
  const progress = (seq,kind,text) => tool("assistant_progress",{ id,seq,kind,text });
  await assert.rejects(progress(2,"running","out of order"));
  await assert.rejects(progress(1,"reasoning","private"));
  await tool("assistant_next",{provider:"codex"});
  await progress(1,"status","Запрос получен на ПК");
  await progress(2,"note","Проверяю проект");
  await progress(3,"running","Сборка проекта");
  await assert.rejects(progress(3,"running","duplicate"));
  await progress(4,"done","Сборка проекта");
  await progress(5,"preview","Готовлю");
  await progress(6,"preview","Готовлю ответ");
  const current = await screen(/^Готовлю ответ$/);
  assert.ok(current.some(n => n[1] === "✓ Сборка проекта"));
  assert.ok(!current.some(n => n[1] === "Готовлю"));
  console.log("Live status, tool result and streamed preview verified");
  const file = { id, type:"txt", index:0, data:Buffer.from("Verified").toString("base64"), last:true };
  await assert.rejects(tool("assistant_file",{...file,index:1}));
  await assert.rejects(tool("assistant_file",{...file,type:"png"}));
  await tool("assistant_file",file);
  await assert.rejects(tool("assistant_file",file));
  await assert.rejects(tool("assistant_answer", { id: "stale", text: "Wrong ID" }));
  await assert.rejects(tool("assistant_answer", { id, text: "Wrong tool", suggestion: "shell" }));
  for (const suggestion of ["Покажи уведомления", "Разбери экран", "Приложения"]) {
    await assert.rejects(tool("assistant_answer", { id, text: "Not a local gesture", suggestion }));
  }
  const reply = { id, text: "Ответ получен на Android", suggestion: "Заряд батареи" };
  assert.deepEqual(await tool("assistant_answer", reply), { delivered: true });
  await assert.rejects(tool("assistant_answer", reply));
  await assert.rejects(progress(7,"note","too late"));
  assert.equal(await tool("assistant_next"), null);
  const nodes = await screen(/^Ответ получен на Android$/);
  assert.ok(nodes.some(n => n[1] === "Сохранить TXT"));
  assert.ok(!nodes.some(n => /^Заряд батареи \d/.test(n[1])));
  tap(nodes, /^Заряд батареи$/);
  const done = await screen(/^Заряд батареи \d/);
  console.log("Explicit message, rejection, reply, replay protection and confirmed local action verified");
  tap(done, /^Отключить ПК$/);
  await next("closed");
  for (let i = 0; i < 50 && existsSync(marker); i++) await sleep(100);
  assert.ok(!existsSync(marker));
}

try {
  await check();
} finally {
  if (forward) call("forward", "--remove", forward);
  panel.stdin.end();
  await client.close();
  const timer = setTimeout(() => panel.kill(), 4000);
  await closed.finally(() => clearTimeout(timer));
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
