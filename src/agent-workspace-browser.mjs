import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { browserSnapshot, loadChromium } from "./browser.mjs";
import { browserTools } from "./agent-workspace-tools.mjs";
import { attachBrowserPanel } from "./agent-workspace-browser-panel.mjs";

function executable() {
  const bases = [process.env.PROGRAMFILES, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean);
  return [process.env.CHROME_PATH, ...bases.flatMap(base => [
    join(base, "Microsoft/Edge/Application/msedge.exe"), join(base, "Google/Chrome/Application/chrome.exe"),
  ])].find(path => path && existsSync(path));
}

// Only loaded by the workspace MCP child on the computer that offered full access.
// A tab id has meaning only within the context selected by the broker.
export function registerWorkspaceBrowser(tool, { executablePath = executable(), headless = false, panel } = {}) {
  if (!executablePath && !panel) return;
  const sessions = new Map();
  const starting = new Map();
  let launching, stopped = false;
  const display = panel && attachBrowserPanel(panel, { sessions, ensure, available: !!executablePath });

  function ensure(session) {
    if (sessions.has(session)) return sessions.get(session);
    if (!starting.has(session)) starting.set(session, create(session).finally(() => starting.delete(session)));
    return starting.get(session);
  }

  async function create(session) {
    launching ??= loadChromium().launch({ executablePath, headless, chromiumSandbox: true,
      handleSIGINT: false, handleSIGTERM: false, timeout: 15000 }).then(browser => {
      browser.once("disconnected", () => { launching = undefined; sessions.clear(); });
      return browser;
    }).catch(error => { launching = undefined; throw error; });
    const browser = await launching;
    if (stopped) throw new Error("Disconnected");
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: false });
    context.setDefaultTimeout(5000);
    const state = { session, context, tabs: new Map(), revision: 0 };
    sessions.set(session, state);
    context.on("page", page => {
      const id = randomUUID();
      state.tabs.set(id, page);
      state.current = page;
      state.revision++;
      display?.changed(state);
      page.on("framenavigated", frame => {
        if (frame === page.mainFrame()) { state.revision++; display?.changed(state); }
      });
      page.on("domcontentloaded", () => display?.changed(state));
      page.on("load", () => display?.changed(state));
      page.once("close", () => {
        state.tabs.delete(id);
        if (state.current === page) state.current = [...state.tabs.values()].at(-1);
        state.revision++;
        display?.changed(state);
      });
    });
    context.once("close", () => {
      if (sessions.get(state.session) === state) sessions.delete(state.session);
      display?.changed(state);
    });
    return state;
  }

  async function run(name, { session, ...args }, signal) {
    signal.throwIfAborted();
    if (stopped) throw new Error("Disconnected");
    let state = sessions.get(session);
    if (!state && name === "browser_tabs") return [];
    if (!state && name === "browser_open") state = await ensure(session);
    if (!state) throw new Error("Open a tab first");
    const cancel = () => { sessions.delete(session); void state.context.close().catch(() => {}); };
    if (signal.aborted || stopped) { cancel(); throw new Error("Disconnected"); }
    signal.addEventListener("abort", cancel, { once: true });
    try {
      if (name === "browser_tabs") return Promise.all([...state.tabs].map(async ([tab, page]) =>
        ({ tab, active: state.current === page, url: page.url(), title: await page.title() })));
      let page = state.current;
      if (name === "browser_open") page = await state.context.newPage();
      if (name === "browser_select") page = state.tabs.get(args.tab);
      if (!page || page.isClosed()) throw new Error("Tab unavailable");
      if (args.revision !== undefined && args.revision !== state.revision) throw new Error("Stale snapshot");
      const revision = ++state.revision;
      switch (name) {
        case "browser_open":
        case "browser_navigate":
          await page.goto(args.url, { waitUntil: "domcontentloaded", timeout: 30000 }); break;
        case "browser_select": await page.bringToFront(); state.current = page; display?.changed(state); break;
        case "browser_close":
          await page.close();
          if (!state.tabs.size) await state.context.close();
          return { closed: true };
        case "browser_click": await page.getByRef(args.ref).click(); return { clicked: true };
        case "browser_fill": await page.getByRef(args.ref).fill(args.text); return { filled: true };
        case "browser_press": await page.keyboard.press(args.key); return { pressed: true };
        case "browser_scroll": await page.mouse.wheel(0, args.pixels); return { scrolled: true };
        case "browser_screenshot": return await page.screenshot({ type: "png" });
      }
      const tree = await browserSnapshot(page);
      if (page !== state.current || (name === "browser_snapshot" && revision !== state.revision)) throw new Error("Page changed");
      return { revision: state.revision, url: page.url(), tree: tree.slice(0, 64000), truncated: tree.length > 64000 };
    } finally { signal.removeEventListener("abort", cancel); }
  }
  if (executablePath) for (const [name, def] of Object.entries(browserTools)) {
    tool(name, def.description, { ...def.schema.shape, session: z.uuid() }, !def.mutation, (args, signal) => run(name, args, signal));
  }
  return async () => {
    stopped = true;
    display?.close();
    const browser = await launching;
    await browser?.close();
    sessions.clear();
  };
}
