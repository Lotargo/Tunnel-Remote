import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";

// Two real panel engines paired on loopback, with disposable Git endpoints.
const output = ".local/workspace-preview";
await mkdir(output, { recursive: true });
const dir = await mkdtemp(join(tmpdir(), "tr-git-ui-"));
const cwd = join(dir, "atelier"), origin = join(dir, "atelier.git");
const env = { ...process.env, TR_RTC_LOOPBACK_ONLY: "1", HOME: dir, USERPROFILE: dir,
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "empty"), GIT_ALLOW_PROTOCOL: "file" };
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]) delete env[key];
const git = (...args) => execFileSync("git", args, { cwd, windowsHide: true, env, encoding: "utf8" }).trim();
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

let browser, page;
try {
  await mkdir(cwd);
  git("init", "--bare", "-q", "-b", "main", origin);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("remote", "add", "origin", origin);
  const source = join(cwd, "theme.js");
  await writeFile(source, 'export const theme = {\n  background: "#ffffff",\n  color: "#222222",\n};\n');
  git("add", "theme.js");
  git("commit", "-qm", "Добавить параметры темы");
  await writeFile(source, 'export const theme = {\n  background: "#10141c",\n  color: "#e5e5e5",\n  accent: "#73b5ec",\n};\n');
  await writeFile(join(cwd, "Заметки.md"), "# Черновик\n");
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
  const button = name => page.locator(".git-workspace").getByRole("button", { name, exact: true });
  const click = name => button(name).click();
  const shot = name => page.screenshot({ path: output + "/git-" + name + ".png" });
  const ready = () => page.locator('.git-workspace[aria-busy="false"]').waitFor();
  await page.locator("#git-toggle").click();
  console.log("Paired and opened Git panel");
  for (const [separator, panel, delta] of [["#left-sash", "#sidebar", -92], ["#right-sash", "#panel", 112]]) {
    const handle = page.locator(separator);
    const width = async () => (await page.locator(panel).boundingBox()).width;
    const before = await width();
    const { x, y, width: w, height: h } = await handle.boundingBox();
    await page.mouse.move(x + w / 2, y + h / 2);
    await page.mouse.down();
    await page.mouse.move(x + w / 2 + delta, y + h / 2, { steps: 8 });
    await page.mouse.up();
    const after = await width();
    assert.ok(Math.abs(before - after - Math.abs(delta)) < 2, separator + " did not resize: " + before + " -> " + after);
    await handle.dblclick();
    assert.equal(await width(), before);
    console.log(separator, before, after, "reset", await width());
  }
  await page.locator(".git-path").fill(cwd);
  await page.locator(".git-path").press("Enter");
  await click("Заметки.md");
  await page.locator(".git-line.add").filter({ hasText: "Черновик" }).waitFor();
  const file = page.locator(".git-entry").filter({ hasText: "theme.js" });
  const stage = () => file.getByRole("button", { name: "Подготовить файл" }).click();
  await stage();
  await click("Убрать из коммита");
  await stage();
  await button("Убрать из коммита").waitFor();
  await click("theme.js");
  await page.locator(".git-line.add").filter({ hasText: "accent" }).waitFor();
  assert.equal(await page.locator(".git-line.remove").count(), 2);
  const title = "Настроить тёмную тему";
  await page.locator(".git-commit textarea").fill(title);
  await shot("changes");
  console.log("Reviewed worktree and index");
  await page.setViewportSize({ width: 390, height: 844 });
  await shot("mobile");
  assert.ok(await button("Создать коммит").evaluate(b => b.getBoundingClientRect().right <= innerWidth));
  await page.setViewportSize({ width: 1920, height: 1032 });
  await click("Создать коммит");
  await page.locator(".git-banner").filter({ hasText: "Создан коммит" }).waitFor();
  assert.equal(git("log", "-1", "--format=%s"), title);
  assert.equal(git("ls-tree", "--name-only", "HEAD"), "theme.js");
  await click("Push");
  await page.locator(".git-outgoing").filter({ hasText: title }).waitFor();
  await shot("push");
  await click("Отмена");
  assert.equal(git("--git-dir=" + origin, "branch", "--list"), "");
  await click("Push"); await button("Отправить").waitFor();
  git("remote", "set-url", "--push", "origin", join(dir, "changed.git"));
  await click("Отправить");
  await page.locator(".git-banner").filter({ hasText: "Подтвердите отправку заново" }).waitFor();
  assert.equal(git("--git-dir=" + origin, "branch", "--list"), "");
  git("remote", "set-url", "--push", "origin", origin);
  await click("Отмена");
  await click("Push"); await click("Отправить");
  await page.locator(".git-banner").filter({ hasText: "отправлены" }).waitFor();
  assert.equal(git("--git-dir=" + origin, "rev-parse", "main"), git("rev-parse", "HEAD"));
  await click("История"); await click(title);
  await page.locator(".git-line.add").filter({ hasText: "accent" }).waitFor();
  await shot("history");
  console.log("Verified commit, rejected changed destination, push and history");
  await click("main");
  await page.getByPlaceholder("Имя новой ветки").fill("codex/test");
  await click("Создать и перейти");
  await button("codex/test").waitFor();
  assert.equal(git("branch", "--show-current"), "codex/test");
  await click("Подготовить все"); await ready();
  await page.locator(".git-commit textarea").fill("Добавить заметки");
  await click("Создать коммит"); await ready();
  await click("codex/test"); await click("main");
  await page.locator(".git-branch").filter({ hasText: "main" }).waitFor();
  git("push", "--quiet", origin, "codex/test:main");
  await click("Fetch"); await ready();
  await click("Pull"); await click("Получить"); await ready();
  assert.equal(git("rev-parse", "HEAD"), git("rev-parse", "codex/test"));
  assert.equal(git("status", "--porcelain"), "");
  assert.deepEqual(errors, []);
  host.send("stop");
  await Promise.all([host.next("closed"), server.next("closed")]);
  console.log("Git browser check passed: paired engines, diff, stage, unstage, commit, cancel, push, history, branch, fetch, pull");
} catch (error) {
  if (page) console.error("Panel:", await page.locator(".git-workspace").textContent({ timeout: 1000 }).catch(() => "unavailable"));
  throw error;
} finally {
  await browser?.close();
  for (const child of children) child.stdin.end();
  await Promise.all(children.map(child => child.exitCode === null && !child.signalCode
    ? once(child, "close", { signal: AbortSignal.timeout(5000) }).catch(() => child.kill()) : null));
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
