import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { WorkspaceUi } from "../src/agent-workspace-ui.mjs";
import { WorkspaceJournal } from "../src/agent-workspace-journal.mjs";
import { WorkspaceBroker } from "../src/agent-workspace-broker.mjs";

const controller = new AbortController();
const journal = new WorkspaceJournal(":memory:");
const owner = "test", workspace = "test";
const efforts = ["low","medium","high"].map(id => ({ id, name: id }));
const models = {
  codex: [{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol", efforts: [...efforts, { id: "xhigh", name: "xhigh" }, { id: "max", name: "max" }], defaultEffort: "high" }],
  opencode: [{ id: "gemini", name: "Gemini 4 Neon", efforts, defaultEffort: "medium" }],
};
const output = ".local/workspace-preview";
await mkdir(output, { recursive: true });
const broker = new WorkspaceBroker({
  journal, owner, workspace, device: "test", names: ["shell_exec"], signal: controller.signal,
  runtimes: {
    available: () => true,
    catalog: async provider => models[provider],
    quota: async provider => ({ status: "ready", checkedAt: Date.now(), groups: provider === "codex"
      ? [{ label: "Codex", windows: [{ label: "7 дней", remainingPercent: 66, resetAt: Date.now() + 600000 }] }]
      : [
        { label: "Gemini Models", windows: [{ label: "7 дней", remainingPercent: 91.2, resetAt: Date.now() + 600000 },
          { label: "5 часов", remainingPercent: 83, resetAt: Date.now() + 120000 }] },
        { label: "Claude and GPT models", windows: [{ label: "7 дней", remainingPercent: 95 },
          { label: "5 часов", remainingPercent: 73, resetAt: Date.now() + 120000 }] },
      ] }),
    open: async () => ({
      nativeId: "test", close: async () => {},
      review: async ({ input }) => JSON.stringify({ risk: JSON.parse(input).arguments.command === "publish fixture" ? "high" : "low", inScope: true, reason: "Команда опубликует изменения." }),
      async prompt(text, invoke, signal, delta, activity, ask) {
        if (text === "Проверка вопроса") {
          const result = await ask([{ id: "fixture", question: "Выбор проекта", options: [{ label: "Тест" }] }]);
          return result.answers.fixture.answers[0] === "Тест" ? "Ответ получен" : "Нет ответа";
        }
        await invoke("shell_exec", { command: text === "Проверка риска" ? "publish fixture" : "Get-ChildItem -Name", shell: "powershell" });
        const answer = "В корне проекта нашлись три файла.\n\n```text\nREADME.md\npackage.json\nLICENSE\n```";
        delta(answer);
        return answer;
      },
    }),
  },
  call: async () => "README.md\npackage.json\nLICENSE",
  emit: event => ui.receive({ type: "event", event }),
});
const ui = new WorkspaceUi({
  signal: controller.signal, display: { project: "Tunnel Remote", access: "Полный доступ" },
  channel: {
    sendWorkspace({ command, id }) {
      void broker.request(command, id).then(
        result => ui.receive({ type: "response", id, result }),
        error => ui.receive({ type: "response", id, error: error.message }),
      );
      return true;
    },
  },
});

const titles = [
  "Настроить сборку для Windows", "Проверить структуру проекта", "Открыть журнал сеансов",
  "Уточнить настройки доступа", "Добавить поиск по переписке", "Проверить список моделей",
  "Обновить документацию", "Разобрать журнал подключений", "Проверить локальное сопряжение",
  "Исправить переключение вкладок", "Сравнить варианты оформления", "Собрать архив",
  "Проверить работу терминала", "Уточнить параметры запуска", "Обновить зависимости",
  "Настроить тему приложения", "Проверить сборку на Android", "Проверить автопрокрутку",
  "Посмотреть доступные проекты", "Настроить окружение", "Проверить подтверждение операций",
  "Перенести настройки", "Уточнить ограничения профиля", "Обновить каталог моделей",
  "Добавить боковую вкладку", "Разобрать историю сообщений", "Исправить отображение кода",
];
for (const title of titles) {
  const { id } = journal.create(owner, workspace, "codex", models.codex[0].id, "high");
  journal.append(owner, workspace, id, "user", title);
}
const { id } = journal.create(owner, workspace, "codex", models.codex[0].id, "high");
const title = "Уточнить поведение оболочки";
const append = (role, text) => journal.append(owner, workspace, id, role, text);
append("user", title);
append("assistant", "Проверил, какие данные приходят от сервера при открытии чата.\n\n- Модель и движок.\n- Уровень рассуждения.\n- История переписки.\n- Контекст авторизованной сессии.\n\nСписок разговоров загружается через `list`. Для выбранного чата оболочка запрашивает последние сообщения через `history`.\n\nЕсли сообщений больше, сверху появляется кнопка загрузки предыдущих. Положение переписки сохраняется, пока добавляются более ранние сообщения.\n\n## Вывод\nДля просмотра истории достаточно текущего соединения. Повторно подтверждать код сопряжения при переходе между чатами не нужно.\n\nУ каждого чата своя модель. Её название и уровень рассуждения видны в нижней части окна рядом с кнопкой отправки.");
append("user", "А можно открыть второй разговор рядом и сравнить ответы, не переключаясь между чатами?");
append("assistant", "Да. Откройте боковую вкладку в правом верхнем углу окна и выберите **Боковой чат**. В списке появятся разговоры из текущей рабочей области.\n\nМожно также щёлкнуть правой кнопкой по названию в списке недавних и выбрать **Открыть сбоку**. Основная переписка останется на месте.\n\nСправа появятся последние сообщения выбранного чата. Их можно прокручивать независимо от основной переписки.\n\nЧтобы вернуться к одному разговору, закройте правую вкладку. Набранный текст останется в поле ввода.");
let browser;
try {
  const url = await ui.start();
  ui.receive({ type: "ready" });
  const executablePath = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(p => p && existsSync(p));
  browser = await chromium.launch({ executablePath, ignoreDefaultArgs: ["--hide-scrollbars"] });
  const page = await browser.newPage({ viewport: { width: 1920, height: 1032 }, deviceScaleFactor: 1 });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", error => { console.error(error); errors.push(error); });
  page.on("console", msg => { if (msg.type() === "error") console.error(msg.text()); });
  const el = selector => page.locator(selector);
  const click = selector => el(selector).click();
  // Compare CSS coordinates in the 1024 x 550 reference images, allowing for raster rounding.
  async function checkBounds(selector, expected) {
    const box = await el(selector).boundingBox();
    assert.ok(box, selector + " is not visible");
    const { width, height } = page.viewportSize();
    for (const [key, value] of Object.entries(expected)) {
      const actual = box[key] * (key === "x" || key === "width" ? 1024 / width : 550 / height);
      assert.ok(Math.abs(actual - value) <= 2, selector + " " + key + " " + actual + " vs " + value);
    }
  }
  const shot = async name => {
    await page.evaluate(() => document.fonts.ready);
    await page.mouse.move(900, 0);
    await page.screenshot({ path: output + "/" + name + ".png", scale: "css" });
  };
  await page.addInitScript(() => {
    const groups = ["Сервисы", "Документация", "Клиент Windows", "Android", "Терминал", "Локальные тесты",
      "Проекты", "Сборки", "Заметки", "Инструменты", "Архив"].map(title => ({ title, ids: [] }));
    sessionStorage.setItem("workspace.groups", JSON.stringify({ groups, pins: [] }));
  });
  await page.goto(url);
  await page.waitForFunction(() => !document.querySelector("#model-effort-btn").disabled);
  await page.waitForFunction(() => document.querySelector("#quota-btn").textContent === "Лимит 66%");
  await click("#quota-btn");
  await el("#quota-details").getByText("91,2% осталось").waitFor();
  assert.equal(await el("#quota-details").getByText("66% осталось").count(), 1);
  assert.equal(await el("#quota-details progress").count(), 5);
  const quotaLayout = await el("#quota-details").evaluate(details => ({
    cards: [...details.querySelectorAll(".quota-provider")].map(card => card.getBoundingClientRect().toJSON()),
    bars: [...details.querySelectorAll(".quota-group-block")].map(group => group.querySelector("progress").getBoundingClientRect().toJSON()),
  }));
  assert.equal(quotaLayout.cards[0].height, quotaLayout.cards[1].height);
  assert.equal(quotaLayout.bars.length, 3);
  for (const bar of quotaLayout.bars) {
    assert.ok(Math.abs(bar.y - quotaLayout.bars[0].y) <= 1, "Quota bars should start on the same row");
    assert.ok(Math.abs(bar.width - quotaLayout.bars[0].width) <= 1, "Quota bars should have equal widths");
  }
  assert.equal(await el(".settings-panels").evaluate(panel => panel.scrollHeight <= panel.clientHeight + 1), true);
  await shot("account-quotas");
  await page.setViewportSize({ width: 580, height: 750 });
  assert.equal(await el("#quota-details").evaluate(details => details.scrollWidth <= details.clientWidth + 1), true);
  const narrowCards = await el("#quota-details .quota-provider").evaluateAll(cards => cards.map(card => card.getBoundingClientRect().toJSON()));
  assert.ok(narrowCards[1].y >= narrowCards[0].bottom, "Quota cards should stack at narrow widths");
  await page.setViewportSize({ width: 1920, height: 1032 });
  await click("#close-settings");
  await shot("welcome");
  await click("#model-effort-btn");
  assert.equal(await el("#effort-slider [role=radio]").count(), 5);
  assert.equal(await el("#effort-slider [aria-checked=false]").first().evaluate(step => getComputedStyle(step, "::before").width), "7px");
  await click("#effort-slider [role=radio]:last-child");
  assert.equal(await el("#effort-popover-title").textContent(), "Максимальное");
  assert.equal(await el("#effort-label").textContent(), "Максимальное");
  assert.equal(await el("#effort-slider [role=radio]:last-child").getAttribute("title"), "Максимальное");
  await page.keyboard.press("Escape");
  await page.getByText(title, { exact: true }).click();
  await el(".assistant").last().waitFor();
  await shot("chat");
  await checkBounds("#prompt-form", { x: 429, y: 489, width: 393, height: 53 });
  await checkBounds("#chats button:first-child", { x: 4, y: 293, width: 213, height: 16 });
  assert.equal(await el("#timeline").innerText(), "");
  assert.equal((await el("#prompt-form").boundingBox()).width,736);
  assert.equal((await el(".messages").boundingBox()).x,(await el("#prompt-form").boundingBox()).x);
  assert.equal(await el("#access").textContent(), "Запрашивать разрешение");
  await click("#access");
  await click('#access-options [data-mode="full"]');
  await page.waitForFunction(() => document.getElementById("access").textContent === "Полный доступ");
  await click("#access");
  assert.equal(await el('#access-options [aria-checked="true"]').getAttribute("data-mode"), "full");
  await shot("access");
  await el("#access-popover").screenshot({ path: output + "/access-menu.png" });
  await page.keyboard.press("Escape");
  await click("#access");
  await click('#access-options [data-mode="auto"]');
  await el("#prompt").fill("Проверка риска");
  await click("#send");
  await el("#approval .approval-reason").waitFor();
  assert.equal(await el("#approval .approval-reason").textContent(), "Команда опубликует изменения.");
  await shot("risk-review");
  await click("#approval .primary");
  await el("#cancel").waitFor({ state: "hidden" });
  await click("#access");
  await click('#access-options [data-mode="ask"]');
  for (const [id,x,width,height] of [["edit",87,118,149], ["view",124,169,318], ["help",150,143,179], ["file",57,128,149]]) {
    await click("#" + id + "-menu");
    await el(".native").waitFor();
    await checkBounds(".native", {x, y: 17, width, height});
    await shot(id);
    await page.keyboard.press("Escape");
  }
  await click("#summary-toggle");
  await click("#open-settings");
  await checkBounds("#account-popover", {x: 4, y: 396, width: 269, height: 131});
  await shot("account");
  await click("#menu-settings");
  await click("#close-settings");
  await shot("summary");
  await checkBounds("#prompt-form", {x: 375, y: 489, width: 393});
  assert.equal(Math.round((await el("#panel").boundingBox()).width),300);
  await el("#connection").hover();
  await el("#status").waitFor();
  await page.screenshot({path: output + "/status.png",scale:"css"});
  await page.mouse.move(900,0);
  await click("#summary-toggle");
  await click("#toggle-sidebar");
  await shot("collapsed");
  await checkBounds("#prompt-form", {x: 316, y: 489, width: 392});
  await click("#panel-toggle");
  await shot("tab");
  await checkBounds("#panel", {x: 401});
  await checkBounds(".launcher label", {x: 559, y: 170, width: 308, height: 27});
  await checkBounds(".shortcuts", {x: 559, y: 235, width: 308, height: 47});
  await click("#expand-panel");
  await el("#workspace-main").waitFor({state:"hidden"});
  await click("#expand-panel");
  await el(".launcher input").fill("поведение");
  await click(".results button");
  await el("#panel-body .assistant").last().waitFor();
  await click("#tab-home");
  await el(".shortcuts button").last().click();
  await el("#panel-body textarea").fill("Проверка");
  await click("#tab-home");
  await el(".shortcuts button").last().click();
  assert.equal(await el("#panel-body textarea").inputValue(), "Проверка");
  await click("#tab-close");
  await click("#toggle-sidebar");
  await click("#recent-options");
  await page.getByText("Показать разделы").hover();
  await checkBounds(".submenu", { x: 311, y: 338, width: 96, height: 37 });
  await shot("sections");
  await page.keyboard.press("Escape");
  await click("#search");
  await el("#chat-search").fill("поведение");
  assert.equal(await el("#chats button").count(), 1);
  await el("#chats button").click({button:"right"});
  await page.getByText("Закрепить", {exact:true}).click();
  assert.equal(await el("#pinned button").count(), 1);
  await page.keyboard.press("Escape");
  await click("#back");
  await el("#welcome").waitFor();
  await click("#forward");
  await el("#messages .assistant").last().waitFor();
  await click("#new");
  await click("#provider-btn");
  await el("#provider-popover .picker-option").nth(1).click();
  await page.getByText("Gemini 4 Neon", { exact: true }).first().waitFor();
  await click("#model-effort-btn");
  await click(".effort-step:last-child");
  await click("#open-model-list");
  await click("#model-list-items button");
  await el("#prompt").fill("Покажи файлы проекта.");
  await click("#send");
  await el("#approval").waitFor();
  await shot("approval");
  await click("#approval .actions button:last-child");
  await page.waitForFunction(() => document.getElementById("access").textContent === "Полный доступ");
  await el(".code-block").waitFor();
  await click("#summary-toggle");
  await el("#panel-body .done").waitFor();
  await click(".agent-row");
  await el("#panel-body .summary-row.done").filter({hasText: "Get-ChildItem"}).waitFor();
  await shot("tools");
  await click("#access");
  await click("#access-details");
  await click("#revoke");
  await el("#revoke-row").waitFor({ state: "hidden" });
  await el("#access-default").selectOption("auto");
  await page.waitForFunction(() => !document.getElementById("access-default").disabled);
  await click("#close-settings");
  assert.equal(await el("#access").textContent(), "Запрашивать разрешение");
  await el("#prompt").fill("Проверка вопроса");
  await click("#send");
  await el("#approval input").fill("Тест");
  await click("#approval .primary");
  await page.getByText("Ответ получен", { exact: true }).first().waitFor();
  await click("#summary-toggle");
  await page.setViewportSize({ width: 390, height: 740 });
  await el("#sidebar").waitFor({ state: "hidden" });
  await shot("mobile");
  await click("#toggle-sidebar");
  await click("#new");
  assert.equal(await el("#access").textContent(), "Подтверждать за меня");
  await click("#access");
  const menu = await el("#access-popover").boundingBox();
  assert.ok(menu.x >= 0 && menu.x + menu.width <= 390 && menu.y >= 0 && menu.y + menu.height <= 740);
  await click('#access-options [data-mode="full"]');
  await click("#model-effort-btn");
  const rect = await el("#model-popover").boundingBox();
  assert.ok(rect.x >= 0 && rect.x + rect.width <= 390 && rect.y >= 0 && rect.y + rect.height <= 740);
  await page.keyboard.press("Escape");
  await page.setViewportSize({width: 1366, height: 768});
  await el("#sidebar").waitFor();
  await el("#chats button").first().click();
  await el("#messages .assistant").last().waitFor();
  await shot("desktop");
  assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);
  assert.deepEqual(errors, []);
  console.log("Workspace browser check passed");
} finally {
  await browser?.close();
  controller.abort();
  await broker.close();
  journal.close();
}
