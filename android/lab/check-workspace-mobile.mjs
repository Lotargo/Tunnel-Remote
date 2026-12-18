import assert from "node:assert/strict";
import { readFileSync, mkdirSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright-core";
import { buildSync } from "esbuild";
import { WorkspaceUi } from "../../src/agent-workspace-ui.mjs";

const controller = new AbortController();
const output = ".local/android/mobile";
mkdirSync(output, { recursive:true });
const model = { id:"astra", name:"GPT-6.3 Astra", efforts:["low","medium","high","xhigh"].map(id=>({id,name:id})), defaultEffort:"high" };
const providers = [
  {id:"codex",name:"Codex",available:true},
  {id:"opencode",name:"OpenCode",available:true},
  {id:"agy",name:"Antigravity",available:true},
];
const chats = ["Обновить оформление чата","Проверить сборку приложения","Улучшить редактор проекта","Добавить поиск по переписке","Настроить окружение","Сравнить варианты оформления"].map(title=>({id:randomUUID(),title,model:model.id,provider:"codex",effort:"high"}));
const labels = {};
const ui = new WorkspaceUi({
  signal: controller.signal, full:true, display:{project:"tunnel-remote",access:"Полный доступ"},
  localControls: ({op,id,value}) => {
    if (op === "labels") return labels;
    if (op === "label") return labels[id] = value;
    if (op === "list") return {items:[{name:"sum.mjs"}]};
    throw Error(op);
  },
  channel:{ sendWorkspace({id,command}) {
    const result = {
      list:chats, accessDefault:{mode:"ask",available:true}, providers, models:[model],
      history:[
        {seq:1,role:"user",body:"Проверь, как работает приложение на телефоне."},
        {seq:2,role:"assistant",body:"Проверила сборку на Android. Встроенный Node.js запустил тест проекта, Git показал новый файл.\n\nПосле перезапуска приложения правки сохранились."},
        {seq:3,role:"user",body:"А можно открыть проект прямо из чата?"},
        {seq:4,role:"assistant",body:"Да. Нажми на три точки вверху и выбери **Файлы**. Там можно посмотреть содержимое папки проекта и открыть текстовый файл."},
      ]
    }[command.action];
    queueMicrotask(()=>ui.receive({type:"response",id,result}));
    return true;
  }}
});
let browser;
try {
  const url = await ui.start();
  ui.receive({type:"ready"});
  const executablePath = [process.env.CHROME_PATH, "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe","C:/Program Files/Google/Chrome/Application/chrome.exe"].find(p=>p && existsSync(p));
  browser = await chromium.launch({executablePath});
  const page = await browser.newPage({viewport:{width:390,height:797},hasTouch:true,isMobile:true});
  page.setDefaultTimeout(3500);
  const errors = [];
  page.on("pageerror", e=>{ console.error(e); errors.push(e); });
  page.on("console", e=>{if(e.type()==="error") console.error(e.text());});
  const css = ["src/agent-workspace-ui.css","android/workspace/mobile.css"].map(f=>readFileSync(f,"utf8")).join("\n");
  const js = buildSync({entryPoints:["android/workspace/mobile.mjs"],bundle:true,external:["./workspace-shell.js"],format:"esm",write:false,target:"chrome100"}).outputFiles[0].text;
  await page.route("**/workspace.css",route=>route.fulfill({contentType:"text/css",body:css}));
  await page.route("**/workspace.js",route=>route.fulfill({contentType:"text/javascript",body:js}));
  const snap = async name => {
    await page.waitForTimeout(140);
    await page.screenshot({path:output+"/"+name+".png"});
    assert.equal(await page.evaluate(()=>document.body.scrollWidth),await page.evaluate(()=>innerWidth));
  };
  const tap = selector=>page.locator(selector).first().tap();
  const back = ()=>page.evaluate(()=>window.mobileBack());
  await page.goto(url);
  await page.waitForFunction(()=>document.querySelector("#model-label").textContent.includes("Astra"));
  await snap("welcome");
  assert.equal(await page.title(),"Tunnel Workspace");
  const labelsFor = selector => page.locator(selector).evaluateAll(rows => rows.map(row => row.getAttribute("aria-label")));
  const navItems = ["Главная","Больше"];
  assert.deepEqual(await labelsFor(".m-nav button"),navItems);
  await tap(".m-nav [aria-label=Больше]");
  await tap(".m-sheet [aria-label='Управление агентом']");
  await tap(".m-sheet [aria-label='Выбрать движок']");
  await page.waitForSelector("#provider-popover:not([hidden])");
  const choices = page.locator("#provider-popover .picker-option");
  assert.equal(await choices.count(),3);
  await choices.nth(2).tap();
  await page.waitForFunction(()=>document.querySelector(".m-caption small").textContent.startsWith("Antigravity"));
  await tap(".m-nav [aria-label=Больше]");
  await tap(".m-sheet [aria-label='Управление агентом']");
  await tap(".m-sheet [aria-label='Выбрать движок']");
  await choices.nth(1).tap();
  await page.waitForFunction(()=>document.querySelector(".m-caption small").textContent.startsWith("OpenCode"));
  await tap(".m-head .m-icon"); await snap("drawer");
  assert.deepEqual(await labelsFor(".m-scroll > .m-row"),navItems);
  await tap(".m-chat"); await page.waitForSelector(".message.assistant"); await snap("chat");
  assert.match(await page.textContent(".m-caption small"),/^Codex/);
  await tap(".m-pill button:last-child"); await snap("thread");
  await tap(".m-thread [aria-label=Закрепить]"); await page.waitForFunction(()=>!document.querySelector("dialog[open]"));
  await tap(".m-nav button:last-child"); await tap(".m-sheet [aria-label=Настройки]"); await snap("settings");
  const before = await page.isChecked("#pref-auto-scroll");
  await tap(".m-settings [role=switch]");
  assert.equal(await page.isChecked("#pref-auto-scroll"), !before);
  await tap(".m-sheet [aria-label=Основные]"); await snap("general"); await back();
  await tap("#prompt-form>.m-icon"); await snap("attach");
  await tap(".m-attach [aria-label='Режим доступа']"); await snap("access");
  await back(); await tap(".m-head .m-icon"); await page.getByText("Закреплено",{exact:true}).waitFor();
  await tap(".m-blue"); await tap(".m-pill button:first-child"); await snap("model"); await back();
  await page.setViewportSize({width:360,height:390});
  await page.fill("#prompt","Проверить правки в проекте");
  await snap("typing");
  await page.setViewportSize({width:390,height:797});
  await page.setInputFiles("input[type=file]",{name:"test.txt",mimeType:"text/plain",buffer:Buffer.from("sample")});
  await page.waitForSelector(".m-file button");
  await tap(".m-head .m-icon"); await tap(".m-chat");
  assert.equal(await page.locator(".m-file").count(),0);
  assert.equal(await page.inputValue("#prompt"),"");
  await tap(".m-head .m-icon"); await tap(".m-blue");
  assert.equal(await page.inputValue("#prompt"),"Проверить правки в проекте");
  assert.equal(errors.length,0);
  console.log("Mobile screens OK");
} finally {
  await browser?.close();
  controller.abort();
}
