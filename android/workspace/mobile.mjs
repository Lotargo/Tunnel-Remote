import { installMobile } from "../../src/agent-workspace-ui.js";

const $ = id => document.getElementById(id);
const shapes = {
  menu: "M4 8h16M4 16h10",
  home: "M3 11q0-2 2-3l5-4q2-1.6 4 0l5 4q2 1 2 3v8q0 2-2 2h-4v-5a3 3 0 0 0-6 0v5H5q-2 0-2-2Z",
  grid: "M9 6.5a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm12 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM9 17.5a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm12 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z",
  gear: "M9 3l1-1h4l1 2 2 1 2-.3 2 3.5-1.5 2v3.6l1.5 2-2 3.5-2-.3-2 1-1 2h-4l-1-2-2-1-2 .3-2-3.5 1.5-2v-3.6L3 8.2l2-3.5L7 5l2-1Zm7 9a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z",
  copy: "M9 8V5q0-2 2-2h8q2 0 2 2v8q0 2-2 2h-3M5 9h8q2 0 2 2v8q0 2-2 2H5q-2 0-2-2v-8q0-2 2-2Z",
  pencil: "M3 21l2-6L17 3q1-1 3 1t1 3L9 19ZM15 5l4 4",
  archive: "M3 4h18v5H3zM5 9v10q0 1 2 1h10q2 0 2-1V9M10 13h4",
  camera: "M4 6h3l2-3h6l2 3h3q2 0 2 3v9q0 2-2 2H4q-2 0-2-2V9q0-3 2-3ZM16 13a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z",
  photo: "M6 3h12q3 0 3 3v12q0 3-3 3H6q-3 0-3-3V6q0-3 3-3ZM3 17l5-5 4 4 4-5 5 6M10 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0Z",
  clip: "M16 7v9a5 5 0 0 1-10 0V6a3.5 3.5 0 0 1 7 0v10a1.8 1.8 0 0 1-3.6 0V7M19 8v8a8 8 0 0 1-16 0V8",
  hand: "M6 12V6q1-3 3 0v5-8q1-2 3 0v8-7q1-2 3 0v7-4q1-2 3 0v9q0 6-7 6-4 0-7-6l-2-4q1-2 3 0l2 3",
  shield: "M12 2l8 4v6q0 6-8 10-8-4-8-10V6ZM12 8v5m0 3v.1",
  auto: "M12 2l8 4v6q0 6-8 10-8-4-8-10V6ZM8 10l2 2-2 2m4 0h3",
};
function el(tag, cls, text) {
  const item = document.createElement(tag);
  item.className = cls;
  if (text) item.textContent = text;
  return item;
}

installMobile(({ state, shell, request, notice, selectChat, showNew, openSettings, closeSettings, closePopovers, resizePrompt, updateSendState }) => {
  document.title = "Tunnel Workspace";
  const local = (op, args) => request({ action: "mobile", op, ...args });
  const icon = key => {
    const svg = shell.icon(shapes[key] ? "plus" : key);
    if (shapes[key]) svg.firstChild.setAttribute("d", shapes[key]);
    return svg;
  };
  function button(key, title, action, cls = "m-icon") {
    const b = el("button", cls);
    b.type = "button";
    b.setAttribute("aria-label", title);
    if (key) b.append(icon(key));
    if (cls !== "m-icon") b.append(el("span","",title));
    b.onclick = e => {
      e.stopPropagation();
      Promise.resolve(action()).catch(notice);
    };
    return b;
  }
  let project = "", labels = {}, full = false, loaded = false;
  const title = chat => labels[chat.id]?.name || chat.title;
  const head = el("div", "m-head");
  const caption = el("div","m-caption");
  const subtitle = el("small","");
  const current = el("strong","");
  caption.append(current, subtitle);
  const pill = el("div","m-glass m-pill");
  const modelButton = button("wave","Модель и уровень рассуждения",model);
  pill.append(modelButton, button("more","Меню треда",thread));
  const drawer = button("menu","Список чатов", () => chats());
  drawer.classList.add("m-glass");
  head.append(drawer, caption, pill);
  $("workspace-main").prepend(head);

  const dialog = el("dialog","m-overlay");
  document.body.append(dialog);
  dialog.addEventListener("click", e => {
    e.stopPropagation();
    if (e.target === dialog) dialog.close();
  });
  const box = el("div","m-box");
  dialog.append(box);
  function open(type, label) {
    closePopovers();
    dialog.className = "m-overlay " + type;
    dialog.setAttribute("aria-label", label);
    box.replaceChildren();
    if (!dialog.open) dialog.showModal();
    box.scrollTop = 0;
  }
  const hide = () => { if (dialog.open) dialog.close(); closePopovers(); };
  const act = fn => () => { hide(); return fn(); };
  function row(key, label, fn, cls = "") {
    return button(key, label, act(fn), "m-row " + cls);
  }
  function bar(label, back = hide) {
    const top = el("div","m-bar");
    top.append(button("close","Закрыть",back),el("strong","",label));
    box.append(top);
    return top;
  }
  function model() {
    if ($("model-effort-btn").disabled) return modelInfo();
    $("model-effort-btn").click();
  }
  function modelInfo() {
    open("m-sheet","Модель");
    bar($("provider-label").textContent);
    box.append(el("h3","",[$("model-label").textContent, $("effort-label").hidden ? "" : $("effort-label").textContent].join(" ")),
      el("p","", "Модель и уровень рассуждения выбираются при создании чата."));
    box.append(row("edit","Новый чат", showNew));
  }
  let composing;
  const drafts = new Map();
  const previews = new Map();
  function sync() {
    const { chats, active, busy } = state();
    if (active !== composing) {
      drafts.set(composing, $("prompt").value);
      composing = active;
      clearComposer();
      $("prompt").value = drafts.get(active) || "";
      resizePrompt();
      updateSendState();
    }
    current.textContent = chats.has(active) ? title(chats.get(active)) : "Новый чат";
    subtitle.textContent = [$("provider-label").textContent, project].filter(Boolean).join(" · ");
    $("prompt").placeholder = busy ? "Отслеживание" : "Сообщение";
    modelButton.classList.toggle("fixed", !!active);
    drawer.classList.toggle("running", [...chats.values()].some(c => c.running));
  }
  async function connection(display, online) {
    if (display) { project = display.project; full = display.access === "Полный доступ"; }
    if (online && !loaded) {
      loaded = true;
      try { labels = await local("labels"); sync(); } catch { notice("Не удалось загрузить названия чатов"); }
    }
  }
  const jump = id => { hide(); return selectChat(id); };
  function chats(archive = false) {
    open("m-drawer", archive ? "Архив" : "Чаты");
    const scroll = el("div","m-scroll");
    if (archive) bar("Архив", () => chats());
    else scroll.append(row("home","Главная",hide),row("grid","Больше",more));
    const query = el("input","m-input");
    query.placeholder = "Поиск чатов";
    query.hidden = true;
    const entries = el("div","m-entries");
    function refresh() {
      entries.replaceChildren();
      const items = [...state().chats.values()].filter(c => !!labels[c.id]?.archived === archive &&
        title(c).toLocaleLowerCase().includes(query.value.toLocaleLowerCase()));
      for (const pinned of [true,false]) {
        const rows = items.filter(c => !!labels[c.id]?.pin === pinned);
        if (!rows.length) continue;
        entries.append(el("h3","",pinned ? "Закреплено" : archive ? "В архиве" : "Чаты"));
        for (const c of rows) {
          const chat = row(null,title(c),() => jump(c.id),"m-chat");
          if (c.running) chat.classList.add("running");
          entries.append(chat);
        }
      }
      if (!items.length) entries.append(el("p","",query.value ? "Ничего не найдено" : archive ? "Архив пуст" : "Здесь появятся чаты проекта"));
    }
    query.oninput = refresh;
    scroll.append(query, entries);
    refresh();
    const foot = el("div","m-drawer-foot");
    const pair = el("div","m-pill m-glass");
    pair.append(button("search","Поиск",() => { query.hidden = false; query.focus(); query.scrollIntoView(); }),
      button("gear","Настройки",act(settings)));
    foot.append(row("edit","Новый чат",showNew,"m-blue"),pair);
    box.append(scroll,foot);
  }
  async function update(chat, change) {
    const value = { ...labels[chat.id], ...change };
    labels[chat.id] = await local("label",{ id: chat.id, value });
    sync();
  }
  function rename(chat) {
    open("m-sheet","Переименовать");
    bar("Переименовать");
    const field = el("input","m-input");
    field.maxLength = 120;
    field.value = title(chat);
    const save = row("check","Сохранить", () => update(chat, { name: field.value.trim() }));
    field.onkeydown = e => { if (e.key === "Enter") save.click(); };
    box.append(field,save);
    field.focus(); field.select();
  }
  function thread() {
    open("m-thread","Меню треда");
    const chat = state().chats.get(state().active);
    box.append(row("edit","Новый тред", showNew));
    if (chat) {
      const flags = labels[chat.id] || {};
      box.append(el("hr",""),el("small","",title(chat)),
        row("pin",flags.pin ? "Открепить" : "Закрепить", () => update(chat,{ pin: !flags.pin })),
        row("pencil","Переименовать",() => rename(chat)),
        row("copy","Скопировать ID треда",async () => { await navigator.clipboard.writeText(chat.id); notice("ID скопирован"); }),
        row("archive",flags.archived ? "Вернуть из архива" : "Архивировать",async () => {
          await update(chat,{ archived: !flags.archived });
          if (!flags.archived) showNew();
        },"m-red"));
    }
    box.append(el("hr",""));
    if (full) box.append(row("branch","Изменения", () => shell.showPanel("changes")));
    box.append(row("folder","Файлы", () => files("")));
  }
  async function files(path) {
    const result = await local("list",{path});
    open("m-sheet","Файлы проекта");
    bar(path || project, path ? () => files(path.split("/").slice(0,-1).join("/")) : hide);
    for (const item of result.items) {
      const name = path ? path + "/" + item.name : item.name;
      box.append(row(item.folder ? "folder" : "file",item.name,async () => {
        if (item.folder) return files(name);
        const file = await local("read",{path:name});
        open("m-sheet","Содержимое файла");
        bar(item.name, () => files(path));
        box.append(el("pre","",file.text));
      }));
    }
    if (!result.items.length) box.append(el("p","","Папка пуста"));
  }
  function controls() {
    open("m-sheet","Управление агентом");
    bar($("provider-label").textContent);
    const rows = el("div","m-group");
    if (!$("provider-btn").disabled) rows.append(row("model","Выбрать движок", () => $("provider-btn").click()));
    rows.append(row("wave",[$("model-label").textContent,$("effort-label").hidden ? "" : $("effort-label").textContent].join(" "),model),
      row("shield",$("access").textContent, () => $("access").click()));
    box.append(rows,row("edit","Новый чат",showNew));
  }
  function settings() {
    open("m-sheet m-settings","Настройки");
    bar("Настройки").append(button("help","О подключении",act(() => openSettings("connection"))));
    const scroll = $("pref-auto-scroll");
    const toggle = button("next","Автопрокрутка",() => {
      scroll.click();
      toggle.setAttribute("aria-checked", String(scroll.checked));
    },"m-row m-group");
    toggle.setAttribute("role","switch");
    toggle.setAttribute("aria-checked", String(scroll.checked));
    box.append(toggle,el("p","","При получении ответа прокручивать чат к последнему сообщению."));
    const group = el("div","m-group");
    for (const [tab,key,label] of [["general","gear","Основные"],["appearance","sun","Оформление"],
      ["defaults","settings","Движок и модель"],["connection","link","Подключение"],["quota","summary","Лимиты аккаунтов"]]) {
      const entry = row(key,label,() => openSettings(tab));
      entry.append(icon("next"));
      group.append(entry);
    }
    box.append(el("h3","",project),group,row("reload","Обновить каталог",() => $("refresh").click()));
  }
  function more() {
    open("m-sheet","Больше");
    bar("Больше");
    box.append(row("settings","Управление агентом",controls));
    if (full) box.append(row("branch","Изменения",() => shell.showPanel("changes")));
    box.append(row("folder","Файлы",() => files("")),row("summary","Сводка",() => shell.showPanel("summary")),
      row("archive","Архив",() => chats(true)), row("gear","Настройки",settings),
      row("link","Отключиться",() => location.assign("workspace:disconnect"),"m-red"));
  }
  const nav = el("nav","m-nav");
  nav.append(button("home","Главная",() => { $("conversation").scrollTop = $("conversation").scrollHeight; }),
    button("grid","Больше",more));
  $("composer").append(nav);
  const tray = el("div","m-tray");
  $("prompt-form").prepend(tray);
  const add = button("plus","Добавить",attach);
  $("prompt-form").append(add);
  $("prompt").rows = 1;
  $("mic").disabled = false;
  $("mic").title = "Голосовой ввод";
  $("mic").onclick = () => location.assign("workspace:voice");
  const input = el("input","");
  input.type = "file";
  input.hidden = true;
  document.body.append(input);
  const attached = [];
  function tool(old, event, fallback) {
    const row = old || button("terminal","Действия агента", () => shell.showPanel("summary"), "message tool");
    const text = event.tool === "shell_exec" ? { reviewing:"Оценка риска", waiting:"Ожидает подтверждения",
      running:"Выполнение команды", done:"Выполнена команда" }[event.status] : null;
    row.querySelector("span").textContent = text || fallback;
    if (!old) {
      if (event.operation) row.dataset.operation = event.operation;
      row.append(icon("next"));
      $("messages").append(row);
    }
  }
  function attach() {
    open("m-attach","Добавить");
    function pick(accept) { input.accept = accept; input.value = ""; input.click(); }
    if (full) box.append(row("camera","Камера",() => location.assign("workspace:camera")),
      row("photo","Фото",() => pick("image/*")));
    box.append(row("clip","Файлы",() => pick("text/*")),
      row("folder","Файлы проекта",() => files("")),
      row("settings","Режим доступа",() => $("access").click()),row("wave","Модель",model));
  }
  function clearComposer() {
    $("prompt").value = "";
    $("prompt").blur();
    for (const entry of [...attached]) remove(entry);
    resizePrompt();
    updateSendState();
  }
  function remove(entry) {
    if (!attached.includes(entry)) return;
    entry.element.remove();
    if (entry.url) URL.revokeObjectURL(entry.url);
    attached.splice(attached.indexOf(entry),1);
    updateSendState();
    resizePrompt();
  }
  async function addFile(file) {
    if (attached.length >= 8) return notice("Добавьте до восьми файлов.");
    const photo = file.type.startsWith("image/");
    if (file.size > (photo ? 5 * 1024 ** 2 : 14000)) return notice("Максимум 5 МиБ для фото и 14 КБ для текста.");
    const element = el("div","m-file");
    const entry = { element, file };
    attached.push(entry); tray.append(element);
    try {
      if (photo) {
        if (!full || !["image/jpeg","image/png"].includes(file.type)) throw Error();
        const img = el("img","");
        entry.url = img.src = URL.createObjectURL(file);
        img.alt = file.name;
        element.append(img);
        const id = crypto.randomUUID();
        for (let i=0; i<file.size; i+=32000) {
          const bytes = new Uint8Array(await file.slice(i,i+32000).arrayBuffer());
          if (!attached.includes(entry)) return;
          const path = await local("image",{ id, chunk: btoa(String.fromCharCode(...bytes)), last: i+32000 >= file.size });
          if (typeof path === "string") entry.text = "Фото на Android (client_view_image) " + path;
        }
      } else {
        const text = new TextDecoder("utf-8",{fatal:true}).decode(await file.arrayBuffer());
        if (text.includes("\0")) throw Error();
        element.append(icon("file"),el("small","",file.name));
        entry.text = file.name + "\n" + text;
      }
      if (!entry.text) throw Error();
      element.append(button("close","Убрать " + file.name,() => remove(entry)));
      updateSendState();
    } catch { remove(entry); notice("Выберите текст UTF-8, PNG или JPEG."); }
  }
  input.onchange = () => { for (const file of input.files) void addFile(file); };
  window.mobilePhoto = data => {
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
    void addFile(new File([bytes],"Камера.jpg",{type:"image/jpeg"}));
  };
  window.mobileVoice = text => {
    const field = $("prompt");
    field.setRangeText(text,field.selectionStart,field.selectionEnd,"end");
    field.dispatchEvent(new Event("input"));
    field.focus();
  };
  const access = $("access-popover");
  for (const id of ["provider-popover","model-popover","access-popover"]) document.body.append($(id));
  $("access-heading").textContent = "Как должны подтверждаться действия агента?";
  for (const [mode,key,label,detail] of [
    ["ask","hand","Запрашивать разрешение","Спрашивать перед выполнением команд и изменением файлов"],
    ["auto","auto","Автоматическое одобрение","Запрашивать подтверждение только для потенциально опасных действий"],
    ["full","shield","Полный доступ","Полный доступ к данным приложения и командам (повышенный риск)"]]) {
    const option = access.querySelector('[data-mode="' + mode + '"]');
    option.querySelector("span").textContent = label;
    option.querySelector("small").textContent = detail;
    option.prepend(icon(key));
  }
  const shade = el("div","m-shade");
  document.body.append(shade);
  window.mobileBack = () => {
    if (dialog.open) { hide(); return true; }
    if (!$("settings-backdrop").hidden) { closeSettings(); return true; }
    if (document.querySelector(".codex-popover:not([hidden]),.menu")) { closePopovers(); return true; }
    if (!$("panel").hidden) { shell.showPanel(""); return true; }
    if ($("info").open) { $("info").close(); return true; }
    return false;
  };
  new MutationObserver(() => { if (!$("approval").hidden) { hide(); closeSettings(); } })
    .observe($("approval"), { attributes:true, attributeFilter:["hidden"] });
  resizePrompt();
  return { sync, connection, tool, hasFiles: () => attached.length > 0 && attached.every(a => a.text),
    renderPhotos(body, text) {
      // Only display previews selected by this WebView. Never fetch a URL or
      // read a path supplied in a message from the other end of the tunnel.
      const parts = text.split("\n\n");
      if (!parts.some(part => previews.has(part))) return;
      body.replaceChildren();
      for (const part of parts) {
        if (previews.has(part)) {
          const img = el("img","m-preview");
          img.src = previews.get(part);
          img.alt = "Фото";
          body.append(img);
        } else body.append(el("div","",part));
      }
    },
    prompt(text) {
      if (attached.some(a => !a.text)) { notice("Дождитесь загрузки вложений."); return ""; }
      return [text,...attached.map(a => a.text)].join("\n\n").trim();
    },
    captureDraft() {
      const owner = composing;
      const photos = attached.filter(a => a.url);
      return () => {
        drafts.delete(owner);
        for (const photo of photos) previews.set(photo.text, URL.createObjectURL(photo.file));
        if (owner === composing) clearComposer();
      };
    },
  };
});
