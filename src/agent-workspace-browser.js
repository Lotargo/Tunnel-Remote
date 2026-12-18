export function addressUrl(value) {
  const raw = value.trim();
  if (!raw || /[\u0000-\u001f]/.test(raw)) return;
  try {
    const qualified = /^https?:\/\//i.test(raw);
    const local = /^(localhost|127(?:\.\d+){3}|\[::1\])(:\d+)?(\/|$)/i.test(raw);
    if (!qualified && !local && !/^[^/\s:]+\.[^/\s:]+(:\d+)?(\/|$)/.test(raw)) return;
    const url = new URL(qualified ? raw : (local ? "http://" : "https://") + raw);
    if (!url.username && !url.password && url.href.length <= 8192) return url.href;
  } catch { /* Continue with the chat search. */ }
}

export function createBrowserPanel({ request, button, icon, node, content, strip, launcher, currentChat, close }) {
  let view;
  function unmount() {
    if (!view) return;
    const old = view;
    view = undefined;
    old.destroy();
    strip.replaceChildren();
  }
  function mount(initial) {
    unmount();
    const token = crypto.randomUUID(), chat = currentChat();
    const box = node("div","web-panel"), toolbar = node("div","web-toolbar");
    const location = node("label","web-location"), address = node("input","web-address");
    address.placeholder = "Введите URL-адрес";
    address.type = "url";
    address.spellcheck = false;
    address.autocomplete = "off";
    address.setAttribute("aria-label", "Адрес страницы");
    location.append(icon("globe"), address);
    const stage = node("div", "web-viewport");
    const canvas = node("canvas","web-canvas"), keyboard = node("textarea","web-keyboard");
    keyboard.setAttribute("aria-label", "Ввод на странице");
    keyboard.spellcheck = false;
    keyboard.autocomplete = "off";
    keyboard.setAttribute("autocapitalize", "off");
    const ctx = canvas.getContext("2d", { alpha: false });
    stage.append(canvas, keyboard);
    const status = node("div","web-warning");
    status.setAttribute("role","status");
    status.hidden = true;
    const start = node("div","web-start");
    const home = launcher(url => navigate(url, true));
    start.append(home);
    const goBack = button("back","Назад", () => navigate(null, false, "back"));
    const goForward = button("next","Вперёд", () => navigate(null, false, "forward"));
    const reload = button("reload","Обновить страницу", () => loading ? action("stop") : navigate(null, false, "reload"));
    const copy = button("link","Скопировать адрес", () => {
      if (active) navigator.clipboard.writeText(active.url).catch(() => warn("Не удалось скопировать ссылку."));
    });
    toolbar.append(goBack,goForward,reload,location,copy);
    box.append(toolbar,status,stage,start);
    content.replaceChildren(box);
    let tabs = [], active, blank = initial === "new", loading = false, resizeTimer, frameId = 0;
    let pendingFrame, decoding = false, pointer, downCount = 1, moveId, latestMove, expecting = !!initial && !blank;
    function warn(message) {
      status.hidden = !message;
      status.textContent = message || "";
    }
    function send(op, data = {}) {
      return request({ action: "browser", token, chat, op, ...data }).catch(error => {
        if (view?.token === token) warn(String(error));
        return false;
      });
    }
    function action(op, args = {}) {
      if (active && !blank) return send(op, { tab: active.id, ...args });
    }
    function setLoading(flag) {
      loading = flag;
      reload.replaceChildren(icon(flag ? "close" : "reload"));
      reload.title = flag ? "Остановить загрузку" : "Обновить страницу";
      reload.setAttribute("aria-label", reload.title);
      box.classList.toggle("loading",flag);
    }
    async function navigate(url, newTab = false, op = "navigate") {
      if (loading) return;
      warn();
      setLoading(true);
      blank = false;
      const ok = await (newTab ? send("open", { url }) : action(op, url ? { url } : {}));
      if (view?.token !== token) return;
      setLoading(false);
      if (ok) {
        address.blur();
        const search = home.querySelector("input");
        search.value = "";
        search.oninput();
      }
    }
    function clear() {
      frameId++;
      pendingFrame = undefined;
      canvas.width = canvas.height = 1;
      canvas.hidden = true;
    }
    function render() {
      const empty = blank || !active;
      toolbar.hidden = stage.hidden = empty;
      start.hidden = !empty;
      if (document.activeElement !== address) address.value = active?.url === "about:blank" ? "" : active?.url || "";
      const list = node("div","web-list");
      list.setAttribute("role","tablist");
      function tab(t) {
        const name = t ? t.title || (t.url !== "about:blank" && t.url) || "Загрузка…" : "Новая вкладка";
        const el = node("div","web-tab");
        const selected = t ? !blank && t.active : empty;
        const select = button(t ? "globe" : "plus", name, () => {
          if (!t) return home.querySelector("input").focus();
          blank = false;
          warn();
          if (t.active) render();
          else void send("select", { tab: t.id });
        }, "web-name");
        select.setAttribute("role","tab");
        select.setAttribute("aria-selected", String(selected));
        const remove = button("close", "Закрыть вкладку", () => {
          if (t) void send("close",{tab:t.id});
          else if (active) { blank = false; render(); }
          else close();
        });
        el.classList.toggle("selected",selected);
        el.append(select, remove);
        list.append(el);
      }
      tabs.forEach(tab);
      if (empty) tab();
      strip.replaceChildren(list,button("plus","Новая вкладка",newTab));
      list.querySelector(".selected")?.scrollIntoView({ block:"nearest", inline:"nearest" });
    }
    function newTab() {
      blank = true;
      warn();
      home.querySelector("input").value = "";
      home.querySelector("input").oninput();
      render();
      home.querySelector("input").focus();
    }
    address.onfocus = () => address.select();
    address.onkeydown = e => {
      e.stopPropagation();
      if (e.key === "Escape") { address.value = active?.url || ""; address.blur(); }
      if (e.key !== "Enter") return;
      const url = addressUrl(address.value);
      if (!url) return warn("Введите адрес HTTP или HTTPS без логина и пароля.");
      address.blur();
      void navigate(url);
    };
    async function draw() {
      if (decoding) return;
      decoding = true;
      try {
        while (pendingFrame && view?.token === token) {
          const { frame, tab } = pendingFrame, version = frameId;
          pendingFrame = undefined;
          const raw = atob(frame);
          const bytes = new Uint8Array(raw.length);
          for (let i = 0; i < bytes.length; i++) bytes[i] = raw.charCodeAt(i);
          const bitmap = await createImageBitmap(new Blob([bytes], {type:"image/jpeg"}));
          if (view?.token === token && frameId === version && active?.id === tab) {
            if (canvas.width !== bitmap.width) canvas.width = bitmap.width;
            if (canvas.height !== bitmap.height) canvas.height = bitmap.height;
            ctx.drawImage(bitmap, 0, 0);
            canvas.hidden = false;
          }
          bitmap.close();
        }
      } catch { warn("Не удалось отобразить страницу. Обновите вкладку."); }
      finally { decoding = false; }
    }
    function receive(event) {
      if (event.warning) return warn(event.warning);
      if (event.frame) {
        if (event.tab === active?.id) { pendingFrame = event; void draw(); }
        return;
      }
      if (event.tabs) {
        tabs = event.tabs;
        const next = tabs.find(t => t.active);
        if (next?.id !== active?.id) {
          clear();
          if (next && !expecting) blank = false;
          address.blur();
        }
        active = next;
        render();
        if (expecting) { expecting = false; void navigate(initial, true); }
      }
    }
    const position = e => {
      const rect = canvas.getBoundingClientRect();
      const unit = n => Math.min(0.99999,Math.max(0,n));
      return { x: unit((e.clientX-rect.left)/rect.width), y: unit((e.clientY-rect.top)/rect.height) };
    };
    canvas.onpointerdown = e => {
      if (e.button !== 0) return;
      e.preventDefault();
      keyboard.focus({ preventScroll:true });
      canvas.setPointerCapture(e.pointerId);
      const now = performance.now();
      downCount = pointer && now-pointer.time < 400 && Math.hypot(e.clientX-pointer.x,e.clientY-pointer.y) < 5
        ? Math.min(3, downCount+1) : 1;
      pointer = {time:now,x:e.clientX,y:e.clientY};
      action("pointer", { phase:"down", count:downCount, ...position(e) });
    };
    canvas.onpointerup = canvas.onpointercancel = e => {
      if (canvas.hasPointerCapture(e.pointerId)) action("pointer", { phase:"up", count:downCount, ...position(e) });
    };
    canvas.onpointermove = e => {
      latestMove = position(e);
      if (!moveId) moveId = requestAnimationFrame(() => {
        moveId = undefined;
        action("pointer", { phase:"move", count:1, ...latestMove });
      });
    };
    canvas.addEventListener("wheel", e => {
      e.preventDefault();
      const delta = value => Math.min(5000,Math.max(-5000,value*(e.deltaMode ? 30 : 1)));
      action("wheel", { ...position(e), dx:delta(e.deltaX), dy:delta(e.deltaY) });
    }, { passive:false });
    keyboard.onkeydown = e => {
      e.stopPropagation();
      if (e.isComposing || e.key === "Process" || ["Shift","Control","Meta","Alt","Dead"].includes(e.key)) return;
      const ctrl = e.ctrlKey || e.metaKey;
      if (ctrl && e.code === "KeyV") return;
      e.preventDefault();
      if (ctrl && e.code === "KeyL") return address.focus();
      if (ctrl && e.code === "KeyT") return newTab();
      if (ctrl && e.code === "KeyW") return action("close");
      if (ctrl && e.code === "KeyR") return navigate(null,false,"reload");
      if ([...e.key].length === 1 && !ctrl && !e.altKey) {
        if (/^[\x20-\x7e]$/.test(e.key) && e.key !== "+") action("key",{key:e.key});
        else action("text",{text:e.key});
        return;
      }
      const key = ctrl && /^Key[A-Z]$/.test(e.code) ? e.code : e.key;
      action("key", { key:(ctrl ? "Control+" : "")+(e.altKey ? "Alt+" : "")+(e.shiftKey ? "Shift+" : "")+key });
    };
    keyboard.oninput = e => {
      if (e.isComposing) return;
      if (keyboard.value) action("text", {text:keyboard.value.slice(0,12000)});
      keyboard.value = "";
    };
    const dimensions = () => ({
      width: Math.min(2560,Math.max(160,box.clientWidth)),
      height: Math.min(1600,Math.max(96,box.clientHeight - 42)),
    });
    const observer = new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => send("resize", dimensions()),150);
    });
    view = { token, receive, newTab, destroy() {
      clearTimeout(resizeTimer);
      cancelAnimationFrame(moveId);
      observer.disconnect();
      void send("hide");
    } };
    render();
    observer.observe(box);
    void send("watch",dimensions());
  }
  return { mount, unmount, blank: () => view?.newTab(), receive: msg => {
    if (msg.token === view?.token) view?.receive(msg);
  } };
}
