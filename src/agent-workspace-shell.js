import { createGitPanel } from "./workspace-git.js";
import { createBrowserPanel, addressUrl } from "./workspace-browser.js";

const $ = id => document.getElementById(id);
const paths = {
  globe: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM2 12h20M12 2c-6 6-6 14 0 20 6-6 6-14 0-20Z",
  left: "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2M9 4v16",
  right: "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2M15 4v16",
  back: "m15 5-7 7 7 7", next: "m9 5 7 7-7 7", down: "m6 9 6 6 6-6",
  minus: "M4 12h16", maximize: "M4 8h12v12H4zM8 8V4h12v12h-4", close: "M5 5l14 14M19 5 5 19",
  settings: "M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0m7 10a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0",
  filter: "M3 6h18M6 12h12M9 18h6", check: "m5 12 4 4L19 6",
  search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0M16 16l5 5",
  edit: "M11 4H6a3 3 0 0 0-3 3v11a3 3 0 0 0 3 3h11a3 3 0 0 0 3-3v-5M9 15l1-4 9-9 3 3-9 9-4 1Z",
  folder: "M2 7q0-2 2-2h6l2 2h8q2 0 2 2v9q0 2-2 2H4q-2 0-2-2ZM2 10h20",
  folderOpen: "M3 19V6h7l2 2h8v3M3 19l3-7h16l-3 7Z",
  pin: "m4 20 6-6M5 10l9 9 1-5 5-5 2 1-8-8 1 2-5 5Z",
  plus: "M12 3v18M3 12h18", up: "M12 20V4m-7 7 7-7 7 7",
  mic: "M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11a7 7 0 0 0 14 0m-7 7v4",
  wave: "M4 11v3m4-8v12m4-15v18m4-14v10m4-7v4",
  share: "M12 15V2m-5 5 5-5 5 5M4 12v6q0 3 3 3h10q3 0 3-3v-6",
  summary: "M3 4h5v5H3zM3 15h5v5H3zM12 6h9M12 17h9M5 9v6",
  branch: "M7 3v13m0 0a2.5 2.5 0 1 1 0 5 2.5 2.5 0 1 1 0-5ZM17 3a3 3 0 1 1 0 6 3 3 0 1 1 0-6Zm0 6q0 5-5 5t-5 3",
  file: "M5 3h9l5 5v13H5ZM14 3v6h5M9 13h6m-6 4h5",
  reload: "M21 5v6h-6m6 0a9 9 0 1 0-2 7", link: "m10 14 4-4M7 11 4 14a4 4 0 0 0 6 6l3-3m4-4 3-3a4 4 0 0 0-6-6l-3 3",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1",
  model: "m12 2 9 5v10l-9 5-9-5V7ZM3 7l9 5 9-5m-9 5v10",
  help: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M9 9a3 3 0 1 1 5 2l-2 2v1m0 3v.2",
  chat: "M21 11a9 9 0 0 1-13 8l-5 2 2-5a9 9 0 1 1 16-5ZM8 11h.2M12 11h.2M16 11h.2",
  terminal: "M3 4h18v16H3Zm4 4 4 4-4 4m6-1h4",
  quote: "m9 5-7 7 7 7M3 12h10q8 0 8 8",
  sound: "M3 9h4l5-4v14l-5-4H3ZM16 8q4 4 0 8m3-11q6 7 0 14",
  more: "M4 12h1m6 0h1m6 0h1", expand: "M14 4h6v6M20 4l-7 7M4 14v6h6M4 20l7-7",
};

function node(tag, name, text) {
  const el = document.createElement(tag);
  if (name) el.className = name;
  if (text) el.textContent = text;
  return el;
}

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [k,v] of Object.entries({ width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
    "stroke-linecap": "round", "stroke-linejoin": "round", "stroke-width": name === "more" ? 2.8 : 1.55, "aria-hidden": true })) svg.setAttribute(k, v);
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", paths[name]);
  svg.append(path);
  return svg;
}

function button(name, title, action, className = "icon-btn") {
  const el = node("button", className);
  el.type = "button";
  el.title = title;
  el.setAttribute("aria-label", title);
  if (name) el.append(icon(name));
  if (className !== "icon-btn" && className !== "tick") el.append(node("span", "", title));
  el.onclick = action;
  return el;
}

export function place(pop, anchor, alignment = "below") {
  const scale = document.body.getBoundingClientRect().width / document.body.offsetWidth;
  const r = anchor.getBoundingClientRect();
  const width = innerWidth / scale, height = innerHeight / scale;
  const nativeMenu = pop.classList.contains("native");
  let x = r.left / scale, y = r.bottom / scale + (nativeMenu ? 1 : 3);
  if (alignment === "sub") {
    x = r.right / scale + 4;
    if (x + pop.offsetWidth > width) x = r.left / scale - pop.offsetWidth - 4;
    y = r.top / scale - 7;
  } else {
    if (alignment === "right") x = r.right / scale - pop.offsetWidth;
    if (alignment === "top" || y + pop.offsetHeight > height) y = r.top / scale - pop.offsetHeight - 6;
  }
  pop.style.left = Math.max(5, Math.min(x, width - pop.offsetWidth - 5)) + "px";
  pop.style.top = Math.max(5, Math.min(y, height - pop.offsetHeight - 5)) + "px";
}

export function createShell({ state, select, newChat, settings, close, refresh, request, message, notice }) {
  for (const el of document.querySelectorAll("[data-icon]")) el.prepend(icon(el.dataset.icon));
  const sidebar = $("sidebar"), panel = $("panel"), content = $("panel-body");
  let browserEnabled = false;
  function appendLinks(parent, text) {
    if (!browserEnabled) return parent.append(document.createTextNode(text));
    let offset = 0;
    for (const match of text.matchAll(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<>"\]]+/gi)) {
      const raw = match[2] || match[0].replace(/[.,!?)]+$/, "");
      const url = addressUrl(raw);
      if (!url) continue;
      parent.append(document.createTextNode(text.slice(offset, match.index)));
      const link = node("button","web-link",match[1] || raw);
      link.type = "button";
      link.title = url;
      link.onclick = () => showPanel("browser",url);
      parent.append(link);
      offset = match.index + (match[2] ? match[0] : raw).length;
    }
    parent.append(document.createTextNode(text.slice(offset)));
  }
  const browser = createBrowserPanel({ request, button, icon, node, content, strip: $("browser-tabs"),
    launcher, currentChat: () => state().active, close: () => showPanel("") });
  const compact = matchMedia("(max-width: 800px)");
  const git = createGitPanel({ request, icon, changed: () => {
    const repo = git.summary();
    $("git-toggle").title = repo.name + " · " + (repo.branch || "HEAD") + " · Изменения " + repo.count;
    $("git-toggle").classList.toggle("changed", !!repo.count);
    if (mode === "summary") drawSummary();
  } });
  const operations = new Map(), approvals = new Map(), expanded = new Set();
  const history = [undefined];
  let cursor = 0, mode = "", project = "Рабочая область", sort = "updated", filter = "";
  let showPins = true, showProjects = true, notes = "", zoom = 1;
  let showLog = false, showSources = false;
  let groups = [], pins = [];
  try {
    const saved = JSON.parse(sessionStorage.getItem("workspace.groups"));
    if (saved) ({ groups, pins } = saved);
  } catch {}
  function save() {
    try { sessionStorage.setItem("workspace.groups", JSON.stringify({ groups, pins })); } catch {}
    drawChats();
  }

  function dismiss() {
    for (const menu of document.querySelectorAll(".menu")) {
      menu.anchor.setAttribute("aria-expanded", "false");
      menu.remove();
    }
  }

  // Items are [label, command or child items, shortcut, icon, checked]. Null separates groups.
  function menu(anchor, items, parent) {
    if (!parent) {
      const wasOpen = anchor.getAttribute("aria-expanded") === "true";
      close();
      if (wasOpen) return;
    }
    const pop = node("div", "codex-popover menu" + (anchor.closest("#menus") ? " native" : ""));
    if (parent) pop.classList.add("submenu");
    pop.dataset.trigger = anchor.id;
    pop.anchor = anchor;
    anchor.setAttribute("aria-expanded", "true");
    pop.setAttribute("role", "menu");
    pop.onclick = e => e.stopPropagation();
    let child;
    function clearChild() {
      if (!child) return;
      child.anchor.setAttribute("aria-expanded", "false");
      child.remove();
      child = null;
    }
    for (const item of items) {
      if (!item) { pop.append(node("div", "popover-divider")); continue; }
      const [label, run, key, glyph, checked] = item;
      const sub = Array.isArray(run);
      const entry = button(glyph, label, () => {
        if (sub) { openSub(); child.querySelector("button:enabled")?.focus(); }
        else { dismiss(); run(); }
      }, "menu-item");
      function openSub() {
        if (child?.isConnected && child.anchor === entry) return;
        clearChild();
        if (sub) child = menu(entry, run, pop);
      }
      entry.removeAttribute("title");
      entry.disabled = !run;
      entry.setAttribute("role", checked == null ? "menuitem" : "menuitemcheckbox");
      if (checked != null) entry.setAttribute("aria-checked", String(checked));
      if (key) entry.append(node("kbd", "", key));
      if (sub) entry.setAttribute("aria-haspopup", "menu");
      if (sub || checked) entry.append(icon(sub ? "next" : "check"));
      entry.onmouseenter = openSub;
      pop.append(entry);
    }
    pop.onkeydown = e => {
      const list = [...pop.querySelectorAll("button:enabled")];
      if (["ArrowDown", "ArrowUp"].includes(e.key)) {
        e.preventDefault();
        list[(list.indexOf(e.target) + (e.key === "ArrowUp" ? -1 : 1) + list.length) % list.length]?.focus();
      } else if (e.key === "ArrowRight" && e.target.hasAttribute("aria-haspopup")) e.target.click();
      else if (e.key === "ArrowLeft" && parent) { pop.remove(); anchor.focus(); }
    };
    document.body.append(pop);
    place(pop, anchor, parent ? "sub" : "below");
    return pop;
  }

  function bindMenu(id, items) {
    const trigger = $(id);
    trigger.setAttribute("aria-haspopup", "menu");
    trigger.onclick = e => {
      e.stopPropagation();
      const pop = menu(trigger, items());
      if (!e.detail) pop?.querySelector("button:enabled")?.focus();
    };
    trigger.onmouseenter = () => {
      if (trigger.closest("#menus") && document.querySelector(".menu.native") && trigger.getAttribute("aria-expanded") !== "true") trigger.click();
    };
  }

  function info(title, text) {
    close();
    $("info-title").textContent = title;
    $("info-body").replaceChildren(text);
    $("info").showModal();
  }
  $("dismiss").onclick = () => $("info").close();

  function newGroup(id = state().active) {
    const form = node("form"), input = node("input");
    input.placeholder = "Название раздела";
    input.required = true;
    input.maxLength = 64;
    form.append(input, node("button", "primary", "Создать"));
    form.onsubmit = e => {
      e.preventDefault();
      if (!input.value.trim()) return;
      groups.push({ title: input.value.trim(), ids: id ? [id] : [] });
      $("info").close();
      showProjects = true;
      showSidebar(true);
      save();
    };
    info("Новый раздел", form);
    input.focus();
  }
  function toggle(list,id) {
    if (list.includes(id)) list.splice(list.indexOf(id),1);
    else list.push(id);
    save();
  }
  function chatMenu(id) {
    return [
      [pins.includes(id) ? "Открепить" : "Закрепить", () => toggle(pins,id), "", "pin"],
      ["Открыть сбоку", () => preview(id), "", "right"],
      ["Добавить в раздел", [...groups.map(group => [group.title, () => toggle(group.ids,id), "", "folder", group.ids.includes(id)]),
        ["Новый раздел", () => newGroup(id), "", "plus"]], "", "folder"],
    ];
  }
  function drawChats() {
    const { chats, active } = state();
    const query = $("chat-search").value.trim().toLowerCase();
    const visible = [...chats.values()].filter(c => (!filter || filter === c.provider) && c.title.toLowerCase().includes(query));
    if (sort === "title") visible.sort((a,b) => a.title.localeCompare(b.title,"ru"));
    if (sort === "created") visible.sort((a,b) => b.created - a.created);
    function row(c, glyph) {
      const el = button(glyph, c.title, () => select(c.id), "chat");
      el.setAttribute("aria-current", String(active === c.id));
      if (c.running) el.setAttribute("aria-busy", "true");
      el.oncontextmenu = e => { e.preventDefault(); menu(el, chatMenu(c.id)); };
      return el;
    }
    $("pinned").replaceChildren(...(showPins ? visible.filter(c => pins.includes(c.id)).map(c => row(c,"pin")) : []));
    $("projects").replaceChildren();
    if (showProjects && !query) {
      for (const group of [{ title: project }, ...groups]) {
        const open = expanded.has(group.title);
        const glyph = group.ids ? (open ? "folderOpen" : "folder") : "model";
        const folder = button(glyph, group.title, () => {
          if (open) expanded.delete(group.title); else expanded.add(group.title);
          drawChats();
        }, "chat");
        folder.setAttribute("aria-expanded", String(open));
        if (!group.ids && chats.size) folder.append(node("small", "chat-count", String(chats.size)));
        $("projects").append(folder);
        if (open) {
          const nested = node("div", "nested");
          nested.append(...visible.filter(c => !group.ids || group.ids.includes(c.id)).map(c => row(c)));
          if (!nested.childElementCount) nested.append(node("small","muted","Нет чатов"));
          $("projects").append(nested);
        }
      }
    }
    $("chats").replaceChildren(...visible.map(c => row(c)));
    if (!visible.length && (query || filter)) $("chats").append(node("small","muted","Чаты не найдены"));
    $("export").disabled = !active;
    updateNav();
  }
  const options = () => [
    ["Настроить боковую панель", [["Скрыть панель", () => showSidebar(false)], ["Оформление", () => settings("appearance")]], "", "left"],
    ["Сортировать по", [["Обновлению","updated"],["Созданию","created"],["Названию","title"]].map(([label,id]) =>
      [label, () => { sort = id; drawChats(); }, "", "", sort === id]), "", "settings"],
    ["Фильтровать по", [["Все чаты",""],...state().providers.map(p => [p.name,p.id])].map(([label,id]) =>
      [label, () => { filter = id; drawChats(); }, "", "", filter === id]), "", "filter"],
    ["Показать разделы", [
      ["Закреплённые", () => { showPins = !showPins; drawChats(); }, "", "pin", showPins],
      ["Проекты", () => { showProjects = !showProjects; drawChats(); }, "", "folder", showProjects],
    ], "", "sun"],
    null, ["Новый раздел", newGroup, "", "plus"],
  ];
  bindMenu("recent-options", options);
  bindMenu("sidebar-options", options);
  bindMenu("heading", () => [...(state().active ? chatMenu(state().active) : []), ["Настройки", () => settings(), "Ctrl+,", "settings"]]);
  bindMenu("workspace-name", () => [["Движок и модель", () => settings("defaults"), "", "model"], ["Подключение", () => settings("connection"), "", "link"]]);

  function showSidebar(open = sidebar.hidden) {
    close();
    sidebar.hidden = !open;
    $("quick-new").hidden = open;
    $("toggle-sidebar").setAttribute("aria-expanded", String(open));
    if (open && compact.matches) showPanel("");
  }
  function search() {
    showSidebar(true);
    $("chat-search").hidden = false;
    $("chat-search").focus();
  }
  function updateNav() {
    $("back").disabled = cursor === 0;
    $("forward").disabled = cursor === history.length - 1;
  }
  function navigate(id) {
    showLog = showSources = false;
    if (id !== history[cursor]) {
      history.splice(++cursor, history.length, id);
      updateNav();
    }
    if (compact.matches) { showSidebar(false); showPanel(""); }
    if (mode === "browser") browser.mount();
    drawSummary();
  }
  function move(delta) {
    if (cursor + delta < 0 || cursor + delta >= history.length) return;
    cursor += delta;
    const id = history[cursor];
    if (id && state().chats.has(id)) void select(id);
    else newChat();
    updateNav();
  }
  function adjacentChat(step) {
    const list = [...$("chats").children].filter(el => el.matches("button"));
    const index = list.findIndex(el => el.getAttribute("aria-current") === "true");
    const next = index < 0 && step < 0 ? list.at(-1) : list[index + step];
    if (next) { next.scrollIntoView({ block: "nearest" }); next.click(); }
  }
  function adjacentTurn(step) {
    const rows = [...$("messages").querySelectorAll(".user")];
    const top = $("conversation").getBoundingClientRect().top + 10;
    if (step < 0) rows.reverse();
    const target = rows.find(row => (row.getBoundingClientRect().top - top) * step > 2);
    if (target) target.scrollIntoView({ block: "start" });
    else if (step > 0) $("conversation").scrollTop = $("conversation").scrollHeight;
  }
  $("back").onclick = () => move(-1);
  $("forward").onclick = () => move(1);
  $("toggle-sidebar").onclick = () => showSidebar();
  $("search").onclick = search;
  $("chat-search").oninput = drawChats;
  $("recent-new").onclick = $("quick-new").onclick = newChat;
  $("menu-appearance").onclick = () => settings("appearance");
  $("menu-provider").onclick = () => settings("defaults");
  $("connection").onclick = $("menu-connection").onclick = () => settings("connection");
  $("refresh").onclick = () => { close(); refresh(); };

  function download(text, filename) {
    const link = node("a");
    link.href = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
  }
  $("export").onclick = () => {
    const rows = [...$("messages").querySelectorAll(".message .body")];
    download(rows.map(el => el.innerText).join("\n\n"), "conversation.txt");
  };
  $("export").title = "Сохранить загруженные сообщения";
  function timeline() {
    const turns = [...$("messages").querySelectorAll(".user")];
    $("timeline").replaceChildren(...turns.map(row => button("", row.textContent.slice(0,100),
      () => row.scrollIntoView({ block: "start" }), "tick")));
  }
  new MutationObserver(timeline).observe($("messages"), { childList: true });
  function actions(bar, text) {
    const quote = () => {
      const field = $("prompt");
      field.setRangeText(text.split("\n").map(line => "> " + line).join("\n") + "\n\n", field.selectionStart, field.selectionEnd, "end");
      field.dispatchEvent(new Event("input"));
      field.focus();
    };
    const speak = () => {
      const synth = window.speechSynthesis;
      if (synth?.speaking) return synth.cancel();
      const voice = synth?.getVoices().find(v => v.localService && v.lang.startsWith("ru"));
      if (!voice) return notice("Локальный русский голос недоступен");
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.voice = voice;
      synth.speak(utterance);
    };
    bar.append(button("quote","Цитировать",quote), button("sound","Прочитать вслух или остановить",speak),
      button("more","Ещё",e => {
        e.stopPropagation();
        menu(e.currentTarget, [["Сохранить ответ", () => download(text, "answer.md")], ["Открыть сбоку", () => showPanel("answer", text)]]);
      }));
  }
  function group(label, entries, empty) {
    const section = node("section");
    section.append(node("h3","",label));
    if (!entries.length) section.append(node("div","summary-row muted",empty));
    else section.append(...entries);
    content.append(section);
  }
  function logRows(rows) {
    return rows.map(op => {
      const el = button(op.tool === "shell_exec" ? "terminal" : "file", op.name || op.tool,
        () => info(op.tool, op.detail || op.name || op.tool), "summary-row " + op.status);
      el.append(node("small","",({ reviewing: "Оценка риска", waiting: "Подтверждение", running: "В работе", done: "Готово", failed: "Ошибка" })[op.status]));
      return el;
    });
  }
  function drawSummary() {
    if (!["summary","terminal"].includes(mode)) return;
    const { active, chats } = state();
    const rows = [...operations.values()].filter(op => op.chat === active).reverse();
    const files = rows.filter(op => ["fs_write","fs_mkdir","fs_move"].includes(op.tool));
    content.replaceChildren();
    if (mode === "terminal") return group("Команды агента", logRows(rows.filter(op => op.tool === "shell_exec")), "В этом сеансе команд ещё не было");
    const repo = git.summary();
    const projectRow = button("branch", repo?.name || project, () => showPanel("changes"), "summary-row");
    const changed = files.filter(op => op.status === "done").length;
    const failed = files.filter(op => op.status === "failed").length;
    projectRow.title = "Операции с файлами в текущем сеансе";
    if (changed) projectRow.append(node("small", "success", "Выполнено " + changed));
    else if (!failed) projectRow.append(node("small", "", files.length ? "В работе" : "Нет операций"));
    if (failed) projectRow.append(node("small", "failure", "Ошибок " + failed));
    if (repo) {
      projectRow.querySelectorAll("small").forEach(item => item.remove());
      projectRow.title = "Git · " + (repo.branch || "HEAD");
      projectRow.append(node("small", "", "Файлов " + repo.count), repo.stats);
    } else projectRow.title = "Открыть изменения Git";
    group("Изменения", [projectRow]);
    const chat = chats.get(active);
    const name = chat ? state().providers.find(p => p.id === chat.provider)?.name || "Агент" : $("provider-label").textContent;
    const agent = button("model", name, () => {
      if (!rows.length) return settings("defaults");
      showLog = !showLog;
      drawSummary();
    }, "summary-row agent-row");
    const done = rows.filter(op => op.status === "done").length;
    const errors = rows.filter(op => op.status === "failed").length;
    const running = active && state().busy === active;
    const status = running ? "В работе" : errors ? "Ошибок " + errors : done ? "Готово " + done : chat?.model;
    if (status) agent.append(node("small", "", status));
    if (!running && done) agent.classList.add("done");
    if (errors) agent.classList.add("failed");
    if (rows.length) {
      agent.title = showLog ? "Скрыть операции" : "Показать операции";
      agent.setAttribute("aria-expanded", String(showLog));
    }
    group("Агент", [agent, ...(showLog ? logRows(rows) : [])]);
    const names = [...new Set(files.filter(op => op.name && op.status === "done").map(op => op.name))];
    const sources = (showSources ? names : names.slice(0,3)).map(path => {
      const file = button("file", path.split(/[\\/]/).pop(), () => info("Файл", path), "summary-row");
      file.title = path;
      return file;
    });
    if (names.length > 3) sources.push(button("link", showSources ? "Свернуть" : "Показать все", () => {
      showSources = !showSources;
      drawSummary();
    }, "summary-row muted"));
    group("Источники", sources, "Нет файлов в сеансе");
  }
  function record(event) {
    if (browserEnabled && !mode && event.chat === state().active && event.type === "tool" &&
        event.tool === "browser_open" && event.status === "done" && !compact.matches) showPanel("browser");
    if (event.type === "turn" && event.status !== "running") git.schedule();
    if (event.type === "approval") {
      $("restore").hidden = true;
      if (panel.classList.contains("expanded") || compact.matches || (innerWidth <= 1040 && !sidebar.hidden && panel.classList.contains("wide"))) showPanel("");
      if (compact.matches) showSidebar(false);
      const args = event.arguments;
      approvals.set(event.chat, { tool: event.tool, name: args.path || args.to || args.command, detail: args.command || args.path || args.to });
    }
    if (event.type === "tool") {
      const details = approvals.get(event.chat);
      if (details?.tool === event.tool && event.status === "running") {
        operations.set(event.operation, details);
        approvals.delete(event.chat);
      }
      operations.set(event.operation, { ...operations.get(event.operation), ...event });
      if (operations.size > 500) operations.delete(operations.keys().next().value);
    }
    if (event.type === "turn" && event.status !== "running") approvals.delete(event.chat);
    if (event.type === "tool" || event.type === "turn") drawSummary();
  }

  function chatResults(target, query, action) {
    target.replaceChildren();
    for (const chat of state().chats.values()) {
      if (chat.title.toLowerCase().includes(query.toLowerCase())) target.append(button("chat", chat.title, () => action(chat.id), "summary-row"));
    }
    if (!target.childElementCount) target.append(node("span","muted","Чаты не найдены"));
  }
  let previewId;
  async function preview(id) {
    showPanel("chat");
    previewId = id;
    $("tab-name").textContent = state().chats.get(id).title;
    content.replaceChildren(node("span","muted","Загрузка…"));
    try {
      const history = await request({ action: "history", chat: id });
      if (mode === "chat" && previewId === id) content.replaceChildren(...history.map(item => message(item.role, item.body)));
    } catch (error) { notice(error); }
  }
  const shortcuts = [["chat","Боковой чат","chat"],["summary","Изменения","changes"],["terminal","Терминал","terminal"],["file","Страница","page"]];
  function launcher(open) {
    const box = node("div","launcher"), label = node("label"), input = node("input"), results = node("div","results");
    input.type = "search";
    input.placeholder = browserEnabled ? "Поиск чатов или ввод URL-адреса" : "Поиск чатов по названию";
    label.append(icon("search"),input);
    const links = node("div","shortcuts"), heading = node("h3","","Открыть");
    heading.append(button("more","Открыть в панели", e => {
      e.stopPropagation();
      menu(e.currentTarget, [...shortcuts, ...(browserEnabled ? [["globe","Браузер","browser"]] : [])]
        .map(([glyph, name, id]) => [name, () => showPanel(id), "", glyph]));
    }));
    for (const [glyph,name,id] of shortcuts) links.append(button(glyph,name,() => showPanel(id),"shortcut"));
    input.oninput = () => {
      links.hidden = heading.hidden = !!input.value;
      if (browserEnabled && addressUrl(input.value)) results.replaceChildren(button("globe","Открыть в браузере", go, "summary-row"));
      else if (input.value) chatResults(results,input.value,preview);
      else results.replaceChildren();
    };
    function go() {
      const url = addressUrl(input.value);
      if (url && browserEnabled) return open ? open(url) : showPanel("browser", url);
      results.querySelector("button")?.click();
    }
    input.onkeydown = e => { if (e.key === "Enter") go(); };
    box.append(label,heading,links,results);
    return box;
  }
  function showPanel(next, text) {
    if (next === "browser" && !state().online) {
      notice("Дождитесь подключения к серверу агентов.");
      return;
    }
    if (mode === "browser") browser.unmount();
    close();
    mode = next;
    panel.classList.remove("expanded");
    $("expand-panel").title = "Развернуть вкладку";
    previewId = undefined;
    panel.hidden = !mode;
    const summary = mode === "summary";
    panel.classList.toggle("wide", !!mode && !summary);
    $("summary-title").hidden = !summary;
    $("tab").hidden = summary || mode === "browser";
    $("browser-tabs").hidden = mode !== "browser";
    $("browser-toggle").setAttribute("aria-pressed", String(mode === "browser"));
    $("tab-name").textContent = shortcuts.find(item => item[2] === mode)?.[1] || (mode === "answer" ? "Ответ" : "Новая вкладка");
    $("git-toggle").setAttribute("aria-pressed", String(mode === "changes"));
    $("summary-toggle").setAttribute("aria-pressed", String(summary));
    $("panel-toggle").setAttribute("aria-pressed", String(!!mode && !summary));
    const top = document.querySelector(".topbar-actions");
    $("expand-panel").hidden = summary;
    (summary ? $("panel-actions") : top).append($("summary-toggle"));
    (mode ? $("panel-actions") : top).append($("panel-toggle"));
    content.replaceChildren();
    content.scrollTop = 0;
    if (!mode) return;
    if (compact.matches) showSidebar(false);
    if (mode === "home") content.append(launcher());
    if (mode === "browser") browser.mount(text);
    if (mode === "changes") git.mount(content);
    if (mode === "chat") chatResults(content, "", preview);
    if (mode === "answer") content.append(message("assistant",text));
    if (mode === "page") {
      const page = node("textarea");
      page.placeholder = "Заметки до закрытия окна…";
      page.value = notes;
      page.oninput = () => { notes = page.value; };
      content.append(page);
      page.focus();
    }
    drawSummary();
  }
  const toggleSummary = () => showPanel(mode === "summary" ? "" : "summary");
  const toggleTab = () => showPanel(!mode || mode === "summary" ? "home" : "");
  $("browser-toggle").onclick = () => showPanel(mode === "browser" ? "" : "browser");
  $("git-toggle").onclick = () => showPanel(mode === "changes" ? "" : "changes");
  $("summary-toggle").onclick = toggleSummary;
  $("panel-toggle").onclick = toggleTab;
  $("expand-panel").onclick = () => {
    const expanded = panel.classList.toggle("expanded");
    $("expand-panel").title = expanded ? "Вернуться к разделённому виду" : "Развернуть вкладку";
  };
  $("tab-close").onclick = () => showPanel("");
  $("tab-home").onclick = () => showPanel("home");

  function resizeSide(id, left) {
    const grip = $(id);
    const key = () => left ? "--nav-size" : mode === "summary" ? "--summary-size" : "--tab-size";
    grip.onpointerdown = e => {
      if (e.button !== 0) return;
      e.preventDefault();
      close();
      grip.setPointerCapture(e.pointerId);
      grip.classList.add("dragging");
    };
    grip.onpointermove = e => {
      if (!grip.hasPointerCapture(e.pointerId)) return;
      const width = (left ? e.clientX : innerWidth - e.clientX) / zoom;
      const limit = innerWidth / zoom - 350 - (left ? panel : sidebar).offsetWidth;
      $("desktop").style.setProperty(key(), Math.max(240,Math.min(width, limit)) + "px");
    };
    grip.onlostpointercapture = () => grip.classList.remove("dragging");
    grip.ondblclick = () => $("desktop").style.removeProperty(key());
  }
  resizeSide("left-sash", true);
  resizeSide("right-sash", false);
  function scale(delta) {
    zoom = delta ? Math.min(1.5, Math.max(.7, zoom + delta)) : 1;
    document.body.style.setProperty("--scale", zoom);
  }
  function fullscreen() {
    const work = document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
    void work.catch(() => notice("Полноэкранный режим недоступен"));
  }
  function closeView() {
    if (mode) showPanel("");
    else if (state().active) newChat();
    else showSidebar();
  }
  $("close-view").onclick = closeView;
  $("fullscreen").onclick = fullscreen;
  $("minimize").onclick = () => { $("restore").hidden = false; $("restore").focus(); };
  $("restore").onclick = () => { $("restore").hidden = true; };
  const help = () => info("Рабочая область Tunnel Remote",
    "Выберите движок и модель в новом чате. Первое сообщение закрепит выбор за этим чатом.\n\nЩёлкните правой кнопкой по чату, чтобы закрепить его или добавить в раздел. Разделы действуют в этой вкладке.\n\nСводка и терминал показывают операции агента за текущий сеанс. Терминал работает в режиме просмотра.");
  const hotkeys = () => info("Сочетания клавиш",
    "Ctrl+K   Поиск чатов\nCtrl+Shift+S   Боковая панель\nCtrl+Shift+E   Сводка\nCtrl+Alt+B   Боковая вкладка\nCtrl+,   Настройки\nShift+Enter   Перенос строки\nEsc   Закрыть меню или панель");
  $("menu-help").onclick = help;

  bindMenu("file-menu", () => [
    ...(window.__tunnelRemoteDesktop ? [] : [["Новое окно", () => window.open(location.href, "_blank", "noopener,noreferrer")]]),
    ["Новый чат", newChat, "Ctrl+N"], ["Новый временный чат", null, "Ctrl+Shift+N"],
    ["Новый раздел…", newGroup], null,
    ["Найти чат", search, "Ctrl+K"], null,
    ["Закрыть", closeView], null,
    ["Обновить каталог", state().online && refresh],
    ["Сохранить переписку", state().active && (() => $("export").click()), "Ctrl+S"],
  ]);
  let editor;
  document.addEventListener("focusin", e => {
    if (e.target.matches("textarea,input:not([type=checkbox])")) editor = e.target;
  });
  const edit = command => async () => {
    const el = editor?.isConnected && editor.offsetWidth ? editor : $("prompt");
    el.focus();
    if (command === "paste") {
      try { document.execCommand("insertText", false, await navigator.clipboard.readText()); }
      catch { notice("Разрешите доступ к буферу обмена или нажмите Ctrl+V"); }
    } else document.execCommand(command);
  };
  $("edit-menu").onmousedown = e => e.preventDefault();
  bindMenu("edit-menu", () => [
    ["Отменить", edit("undo"), "Ctrl+Z"], ["Повторить", edit("redo"), "Ctrl+Y"], null,
    ["Вырезать", edit("cut"), "Ctrl+X"], ["Скопировать", edit("copy"), "Ctrl+C"],
    ["Вставить", edit("paste"), "Ctrl+V"], ["Удалить", edit("delete")], null,
    ["Выбрать всё", edit("selectAll"), "Ctrl+A"], null, ["Настройки", () => settings(), "Ctrl+,"],
  ]);
  bindMenu("view-menu", () => [
    ["Переключить боковую панель", () => showSidebar(), "Ctrl+Shift+S"],
    ["Показать или скрыть сводку", toggleSummary, "Ctrl+Shift+E"],
    ["Открыть терминал", () => showPanel("terminal"), "Ctrl+`"],
    ["Переключить навигацию по чату", () => { $("timeline").hidden = !$("timeline").hidden; }],
    ["Боковая вкладка", toggleTab, "Ctrl+Alt+B"], null,
    ...(browserEnabled ? [["Браузер", [["Открыть браузер", () => showPanel("browser")],
      ["Новая вкладка", () => mode === "browser" ? browser.blank() : showPanel("browser", "new")]]], null] : []),
    ["Открыть", shortcuts.map(([glyph, label, id]) => [label, () => showPanel(id), "", glyph])], null,
    ["Найти чат", search, "Ctrl+K"], null,
    ["Назад", cursor && (() => move(-1)), "Ctrl+["], ["Следующий", !$("forward").disabled && (() => move(1)), "Ctrl+]"], null,
    ["Предыдущий чат", () => adjacentChat(-1), "Ctrl+Alt+["],
    ["Следующий чат", () => adjacentChat(1), "Ctrl+Alt+]"], null,
    ["Предыдущий запрос", () => adjacentTurn(-1), "Ctrl+Shift+["],
    ["Следующий запрос", () => adjacentTurn(1), "Ctrl+Shift+]"], null,
    ["Увеличить", () => scale(.1), "Ctrl++"], ["Уменьшить", () => scale(-.1), "Ctrl+-"],
    ["Фактический размер", () => scale(0), "Ctrl+0"], null,
    ["Полноэкранный режим", fullscreen, "F11"],
  ]);
  bindMenu("help-menu", () => [
    ["Документация", help], ["Показать сочетания клавиш", hotkeys, "Ctrl+/"],
    ["Что нового", () => info("Что нового", "Боковые вкладки, сводка операций, поиск по названию и разделы для чатов. Чтобы открыть чат сбоку, щёлкните по его названию правой кнопкой мыши.")], null,
    ["Устранение неполадок", () => info("Устранение неполадок", "Проверьте состояние подключения и обновите каталог моделей. Если туннель отключён, откройте рабочую область повторно из Tunnel Remote.")],
    ["Статус системы", () => settings("connection")], ["Настройки", () => settings()], null,
    ["Сводка операций", () => showPanel("summary")], ["Журнал команд", () => showPanel("terminal")], null,
    ["Обновить каталог моделей", state().online && refresh],
    ["О программе Tunnel Remote", () => info("Tunnel Remote", "Рабочая область для ИИ-агентов с защищённым подключением между устройствами.")],
  ]);
  const keys = {
    KeyN: newChat, KeyK: search, Slash: hotkeys, Backquote: () => showPanel("terminal"),
    BracketLeft: () => move(-1), BracketRight: () => move(1),
    "Alt+BracketLeft": () => adjacentChat(-1), "Alt+BracketRight": () => adjacentChat(1),
    "Shift+BracketLeft": () => adjacentTurn(-1), "Shift+BracketRight": () => adjacentTurn(1),
    KeyS: () => $("export").click(), "Shift+KeyS": () => showSidebar(), "Shift+KeyE": toggleSummary,
    "Alt+KeyB": toggleTab, Equal: () => scale(.1), "Shift+Equal": () => scale(.1), Minus: () => scale(-.1), Digit0: () => scale(0),
  };
  document.addEventListener("keydown", e => {
    if (!$("settings-backdrop").hidden || $("info").open) return;
    if (e.key === "Escape") {
      if (!$("restore").hidden) $("restore").click();
      else if (document.querySelector(".menu,.codex-popover:not([hidden])")) close();
      else if (!$("chat-search").hidden) { $("chat-search").hidden = true; $("chat-search").value = ""; drawChats(); }
      else if (compact.matches && !sidebar.hidden) showSidebar(false);
      else if (mode) showPanel("");
      return;
    }
    const action = e.key === "F11" ? fullscreen : (e.ctrlKey || e.metaKey) && keys[(e.shiftKey ? "Shift+" : e.altKey ? "Alt+" : "") + e.code];
    if (action) { e.preventDefault(); close(); action(); }
  });
  window.addEventListener("resize", () => close());
  compact.onchange = () => showSidebar(!compact.matches);
  document.addEventListener("click", e => {
    if (compact.matches && !e.target.closest("#sidebar,#menubar,.menu") && !sidebar.hidden) showSidebar(false);
  });

  let gitEnabled = false;
  function connection(display, online, enabled, hasBrowser) {
    if (hasBrowser !== undefined) browserEnabled = hasBrowser;
    $("browser-toggle").hidden = !browserEnabled;
    $("browser-toggle").disabled = !online;
    if (!online && mode === "browser") showPanel("");
    if (enabled !== undefined) gitEnabled = enabled;
    git.enable(online && gitEnabled, display?.projectPath);
    $("git-toggle").hidden = !gitEnabled;
    $("git-toggle").disabled = !online;
    if (display?.project) project = display.project;
    $("connection").classList.toggle("online",online);
    drawChats();
  }
  return { dismiss, drawChats, navigate, actions, record, connection, appendLinks, icon, showPanel, browserEvent: browser.receive,
    start: () => showSidebar(!compact.matches) };
}
