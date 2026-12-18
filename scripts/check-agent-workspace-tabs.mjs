import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.TR_EXE ? join(process.env.TR_EXE, "../runtime/playwright-core") : "playwright-core");
const output = ".local/workspace-preview";
await mkdir(output, { recursive: true });
const dir = await mkdtemp(join(tmpdir(), "tr-tabs-"));
await mkdir(join(dir, "AppData", "Local"), { recursive: true });
await mkdir(join(dir, "AppData", "Roaming"), { recursive: true });
const env = { ...process.env, TR_RTC_LOOPBACK_ONLY: "1", HOME: dir, USERPROFILE: dir };
const children = [];
function panel(name) {
  const args = process.env.TR_EXE ? [] : [resolve("src/cli.mjs")];
  const child = spawn(process.env.TR_EXE || process.execPath, [...args, "panel-engine"], {
    env: { ...env, TUNNEL_REMOTE_DATA_DIR: join(dir, name) }, windowsHide: true, stdio: ["pipe", "pipe", "inherit"],
  });
  children.push(child);
  child.stdin.on("error", () => {});
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return {
    send(action, fields = {}) { child.stdin.write(JSON.stringify({ action, ...fields }) + "\n"); },
    async next(state) {
      const timeout = AbortSignal.timeout(45000);
      const line = await Promise.race([lines.next(), once(timeout, "abort").then(() => { throw Error("Timeout " + state); })]);
      assert.ok(!line.done, name + " ended");
      const message = JSON.parse(line.value);
      assert.equal(message.state, state);
      return message;
    },
  };
}


const serverSite = createServer((req,res) => {
  const title = req.url === "/two" ? "Справка" : "Проекты";
  res.writeHead(200, {"Content-Type":"text/html; charset=utf-8","X-Frame-Options":"DENY","Content-Security-Policy":"frame-ancestors 'none'"});
  res.end(`<!doctype html><meta charset="UTF-8"><title>${title}</title><style>
    *{box-sizing:border-box}body{margin:0;background:#f6f7fa;color:#192034;font:16px Segoe UI;min-height:1800px}
    header{background:#15213c;color:white;height:64px;display:flex;align-items:center;gap:24px;padding:0 32px}
    header b{font-size:20px;margin-right:24px}a{color:inherit;text-decoration:none}
    main{padding:24px 32px}h1{font-size:32px;margin:0 0 16px}
    form{display:flex;gap:12px}input,button{border:1px solid #d5dae5;border-radius:8px;font:inherit;padding:10px 14px;height:44px}
    input{width:240px}button{color:white;background:#2c57d2;cursor:pointer}
    section{margin-top:24px;padding:6px 22px;background:white;border:1px solid #dde2eb;border-radius:12px}
    p{display:flex;justify-content:space-between;padding:18px 0;margin:0}p+p{border-top:1px solid #e8ebf2}small{color:#677286}
  </style><header><b>Atelier</b><a href="/">Проекты</a><a href="/two">Справка</a></header>
  <main><h1>${title}</h1><form><input placeholder="Поиск по названию"><button>Найти</button></form>
  <section><p>Дизайн приложения<small>В работе</small></p><p>Прототип редактора<small>Готово</small></p><p>Документация<small>На проверке</small></p></section></main>
  <script>
    const field = document.querySelector("input");
    field.oninput = () => fetch("/input/"+encodeURIComponent(field.value));
    document.querySelector("form").onsubmit=e=>{e.preventDefault();document.title="Результаты";document.querySelector("h1").textContent="Результаты";fetch("/found")};
    window.onscroll=()=>fetch("/scrolled");
    window.onresize=()=>fetch("/width/"+innerWidth);
  </script>`);
});
const seen = [];
serverSite.on("request", req => seen.push(decodeURIComponent(req.url)));
let browser, page;
try {
  serverSite.listen(0, "127.0.0.1");
  await once(serverSite,"listening");
  const url = "http://127.0.0.1:"+serverSite.address().port;
  const host = panel("project"), server = panel("agent");
  await Promise.all([host.next("ready"), server.next("ready")]);
  host.send("host", { full: true, bind: "127.0.0.1", workspace: true });
  await host.next("starting");
  const { invite } = await host.next("inviting");
  server.send("client", { invite, workspace: true });
  await server.next("starting");
  const [a, b] = await Promise.all([host.next("verify"), server.next("verify")]);
  assert.equal(a.code, b.code);
  server.send("confirm"); await server.next("waiting");
  host.send("confirm"); await host.next("waiting");
  const [connection] = await Promise.all([host.next("connected"), server.next("connected")]);
  const executablePath = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(p => p && existsSync(p));
  browser = await chromium.launch({ executablePath });
  page = await browser.newPage({ viewport: { width: 1920, height: 1032 } });
  page.setDefaultTimeout(90000);
  const errors = [];
  page.on("pageerror", e => { console.error(e.message); errors.push(e); });
  await page.goto(connection.workspaceUrl);

  const shot = name => page.screenshot({path:output+"/tabs-"+name+".png"});
  const canvas = page.locator(".web-canvas");
  const address = page.locator(".web-address");
  const click = name => page.locator(".web-panel,#browser-tabs").getByRole("button",{name,exact:true}).first().click();
  const wait = async predicate => {
    for(let i=0;i<200;i++){if(predicate()) return; await page.waitForTimeout(100);}
    throw Error("Site event missing: "+seen.slice(-12).join(", "));
  };
  const rendered = () => page.waitForFunction(()=> {
    const c=document.querySelector(".web-canvas");
    return c && c.width>200 && !c.hidden && c.getContext("2d").getImageData(15,15,1,1).data[2]>35;
  },null,{timeout:35000});
  await page.locator("#browser-toggle:enabled").waitFor();
  await page.locator("#toggle-sidebar").click();
  await page.locator("#panel-toggle").click();
  const input = page.locator(".launcher input");
  await page.evaluate(() => document.fonts.ready);
  const search = await page.locator(".launcher label").boundingBox();
  assert.ok(Math.abs(search.x * 1024 / 1920 - 559) < 2 && Math.abs(search.y * 550 / 1032 - 170) < 2);
  await shot("new");
  await page.locator("#toggle-sidebar").click();
  await input.fill(url);
  await input.press("Enter");
  await rendered();
  console.log("Live page in workspace, launcher geometry matched reference");
  await page.locator(".web-name").filter({hasText:"Проекты"}).waitFor();
  await shot("desktop");
  const point=async(x,y)=> {
    const box=await canvas.boundingBox();
    const [w,h]=await canvas.evaluate(c=>[c.width,c.height]);
    return [box.x+x*box.width/w,box.y+y*box.height/h];
  };
  await page.mouse.click(...await point(89,164));
  await page.keyboard.type("abc");
  await page.keyboard.insertText("тест");
  await wait(()=>seen.includes("/input/abcтест"));
  await page.mouse.click(...await point(309,164));
  await wait(()=>seen.includes("/found"));
  await page.mouse.wheel(0,450);
  await wait(()=>seen.includes("/scrolled"));
  console.log("Keyboard, Cyrillic, mouse and wheel passed");
  const load=async path=>{await address.fill(url+path);await address.press("Enter")};
  const at=path=>page.waitForFunction(u=>document.querySelector(".web-address")?.value===u,url+path);
  await load("/two"); await at("/two");
  await click("Назад"); await at("/");
  await click("Вперёд"); await at("/two");
  const count = seen.filter(s=>s==="/two").length;
  await click("Обновить страницу"); await wait(()=>seen.filter(s=>s==="/two").length>count);
  await click("Новая вкладка");
  await input.fill(url+"/");await input.press("Enter");
  await at("/");
  await page.getByRole("tab",{name:"Справка"}).click();
  await at("/two");await rendered();
  await shot("two");
  await page.locator(".web-tab.selected .icon-btn").click();
  await at("/");
  assert.equal(await page.locator(".web-tab").count(),1);
  await page.locator("#expand-panel").click();
  await page.waitForFunction(()=>document.querySelector(".web-canvas")?.width>1150,null,{timeout:30000});
  await shot("expanded");
  await page.locator("#expand-panel").click();
  await page.waitForFunction(()=>document.querySelector(".web-canvas")?.width<1000,null,{timeout:30000});
  await page.locator("#panel-toggle").click();
  await page.locator("#browser-toggle").click();
  await rendered();await at("/");
  console.log("History, reload, two tabs, resize and reopening passed");
  await address.fill("file:///C:/test");await address.press("Enter");
  await page.locator(".web-warning").waitFor();
  await address.fill(url+"/");await address.press("Enter");
  await page.setViewportSize({width:390,height:844});
  await page.waitForFunction(()=>{
    const canvas = document.querySelector(".web-canvas");
    return canvas && canvas.width <= 400 && canvas.width === canvas.offsetWidth && canvas.height === canvas.offsetHeight;
  },null,{timeout:20000});
  await page.waitForTimeout(500);
  await shot("mobile");
  assert.deepEqual(errors,[]);
  host.send("stop");
  await Promise.all([host.next("closed"),server.next("closed")]);
  console.log("Browser UI passed");
} catch (error) {
  if (page) {
    await page.screenshot({path:output+"/tabs-error.png"}).catch(()=>{});
    console.log("Panel",await page.locator("#panel").innerText({timeout:1500}).catch(()=>""),seen.slice(-8),
      await page.locator(".web-canvas").evaluate(c=>[c.width,c.offsetWidth,c.height,c.offsetHeight],null,{timeout:1000}).catch(()=>[]));
  }
  throw error;
} finally {
  serverSite.close(); serverSite.closeAllConnections();
  await browser?.close();
  for (const child of children) child.stdin.end();
  await Promise.all(children.map(child => child.exitCode === null && !child.signalCode
    ? once(child, "close", { signal: AbortSignal.timeout(5000) }).catch(() => child.kill()) : null));
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
if (process.platform === "win32" && process.env.SSH_CONNECTION) process.exit(0);
