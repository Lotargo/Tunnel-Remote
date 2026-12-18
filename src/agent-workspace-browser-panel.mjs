import { z } from "zod";
import { browserTools } from "./agent-workspace-tools.mjs";

const size = { width: z.int().min(160).max(2560), height: z.int().min(96).max(1600) };
const coords = { x: z.number().min(0).max(1), y: z.number().min(0).max(1) };
const url = browserTools.browser_open.schema.shape.url;
const input = (op, shape = {}) => z.strictObject({
  action: z.literal("browser"), token: z.uuid(), op: z.literal(op), ...shape,
});
const tab = z.uuid();
const commands = z.discriminatedUnion("op", [
  input("watch", size), input("hide"), input("resize", size),
  input("open", { url }), input("navigate", { tab, url }),
  ...["select", "close", "back", "forward", "reload", "stop"].map(op => input(op, { tab })),
  input("pointer", { tab, ...coords, phase: z.enum(["move","down","up"]), count: z.int().min(1).max(3) }),
  input("wheel", { tab, ...coords, dx: z.number().min(-5000).max(5000), dy: z.number().min(-5000).max(5000) }),
  input("key", { tab, key: z.string().min(1).max(64) }),
  input("text", { tab, text: z.string().max(12000) }),
]);

// The child exposes a fixed set of browser actions over private parent IPC.
// No debugging port, script evaluation, cookie export or remote view tool.
export function attachBrowserPanel(ipc, { sessions, ensure, available }) {
  const views = new Map(), queues = new Map();
  let stopped = false;
  function send(view, fields, done = () => {}) {
    if (!ipc.connected || stopped) return done();
    ipc.send({ kind: "browser", view, ...fields }, done);
  }
  function publish(v, fields, done) {
    if (views.get(v.view) === v) send(v.view, { token: v.token, ...fields }, done);
  }
  function release(v) {
    if (!v) return;
    clearTimeout(v.timer);
    v.stream?.detach().catch(() => {});
    v.stream = v.page = undefined;
    views.delete(v.view);
  }
  function changed(state) {
    for (const v of views.values()) if (v.session === state.session) schedule(v);
  }
  function schedule(v) {
    clearTimeout(v.timer);
    v.timer = setTimeout(() => {
      v.refresh = (v.refresh ?? Promise.resolve()).then(() => sync(v)).catch(() => {
        if (views.get(v.view) === v) publish(v, { warning: "Не удалось показать страницу. Обновите вкладку." });
      });
    }, 20);
  }
  async function sync(v) {
    if (views.get(v.view) !== v) return;
    const state = sessions.get(v.session);
    const page = state?.current;
    const entries = [...(state?.tabs ?? [])];
    const tabs = await Promise.all(entries.map(async ([id, p]) => ({
      id, title: (await p.title().catch(() => "")).slice(0, 256), url: p.url().slice(0, 8192), active: p === page,
    })));
    if (views.get(v.view) !== v || page !== state?.current) return;
    const active = tabs.find(t => t.active);
    publish(v, { tabs });
    if (page === v.page && v.stream) return;
    await v.stream?.detach().catch(() => {});
    v.stream = v.page = undefined;
    if (!page || !active || page.isClosed()) return;
    const stream = await state.context.newCDPSession(page);
    if (views.get(v.view) !== v || page !== state.current) return stream.detach().catch(() => {});
    v.stream = stream;
    v.page = page;
    const viewport = page.viewportSize();
    if (viewport.width !== v.width || viewport.height !== v.height) {
      state.revision++;
      await page.setViewportSize({ width: v.width, height: v.height });
    }
    stream.on("Page.screencastFrame", ({ data, sessionId }) => {
      const ack = () => { void stream.send("Page.screencastFrameAck", { sessionId }).catch(() => {}); };
      if (v.stream !== stream || views.get(v.view) !== v || state.current !== page) return ack();
      publish(v, { frame: data, tab: active.id }, ack);
    });
    try {
      await stream.send("Page.startScreencast", { format: "jpeg", quality: 88, everyNthFrame: 1 });
    } catch (error) {
      await stream.detach().catch(() => {});
      if (v.stream === stream) v.stream = undefined;
      throw error;
    }
  }

  async function perform({ view, session, command }) {
    const c = commands.parse(command);
    const v = views.get(view);
    if (c.op === "hide") {
      if (v?.token === c.token) release(v);
      return;
    }
    if (!available) throw Error("missing");
    if (c.op === "watch") {
      release(v);
      const next = { view, session, token: c.token, width: c.width, height: c.height };
      views.set(view, next);
      schedule(next);
      return;
    }
    if (!v || v.session !== session || v.token !== c.token) throw Error("stale");
    if (c.op === "resize") {
      v.width = c.width;
      v.height = c.height;
      const size = v.page?.viewportSize();
      if (size && !v.page.isClosed() && (size.width !== c.width || size.height !== c.height)) {
        const state = sessions.get(session);
        if (state) state.revision++;
        await v.page.setViewportSize({ width: c.width, height: c.height });
      }
      return;
    }
    const state = c.op === "open" ? await ensure(session) : sessions.get(session);
    if (!state || views.get(view) !== v) throw Error("stale");
    const page = c.op === "open" ? await state.context.newPage() : state.tabs.get(c.tab);
    if (!page || page.isClosed() || (c.op !== "select" && c.op !== "close" && page !== state.current)) throw Error("stale");
    if (c.phase !== "move") state.revision++;
    const nav = { waitUntil: "domcontentloaded", timeout: 30000 };
    switch (c.op) {
      case "select":
        await page.bringToFront();
        state.current = page;
        changed(state);
        break;
      case "close":
        await page.close();
        if (!state.tabs.size) await state.context.close();
        break;
      case "open":
      case "navigate": await page.goto(c.url, nav); break;
      case "reload": await page.reload(nav); break;
      case "back": await page.goBack(nav); break;
      case "forward": await page.goForward(nav); break;
      case "stop": await v.stream?.send("Page.stopLoading"); break;
      case "text": await page.keyboard.insertText(c.text); break;
      case "key": await page.keyboard.press(c.key); break;
      case "pointer":
      case "wheel": {
        const { width, height } = page.viewportSize();
        await page.mouse.move(c.x * width, c.y * height);
        if (c.op === "wheel") await page.mouse.wheel(c.dx, c.dy);
        else if (c.phase !== "move") await page.mouse[c.phase]({ clickCount: c.count });
        break;
      }
    }
    if (!["pointer", "wheel", "text", "key"].includes(c.op) || c.phase === "up" || c.key === "Enter") changed(state);
  }
  function onMessage(message) {
    const { view, kind, id } = message;
    if (kind === "detach") {
      release(views.get(view));
      void sessions.get(message.draft)?.context.close().catch(() => {});
      return;
    }
    if (kind === "adopt") {
      const state = sessions.get(message.draft);
      if (state && !sessions.has(message.session)) {
        sessions.delete(message.draft);
        state.session = message.session;
        sessions.set(state.session, state);
      }
      return;
    }
    if (kind !== "browser" || !message.command) return;
    const execute = async () => {
      try {
        await perform(message);
        send(view, { id, result: true });
      } catch (error) {
        const text = error.message === "missing" ? "Установите Edge или Chrome на ПК с проектом."
          : error.message === "stale" ? "Страница изменилась. Выберите вкладку заново."
          : error instanceof z.ZodError ? "Проверьте адрес или параметры действия."
          : "Не удалось выполнить действие. Проверьте адрес и подключение.";
        send(view, { id, error: text });
      }
    };
    if (message.command.op === "stop") return void execute();
    const next = (queues.get(view) ?? Promise.resolve()).then(execute);
    queues.set(view, next);
    void next.finally(() => { if (queues.get(view) === next) queues.delete(view); });
  }
  ipc.on("message", onMessage);
  return { changed, close() {
    stopped = true;
    ipc.off("message", onMessage);
    for (const v of views.values()) release(v);
  } };
}
