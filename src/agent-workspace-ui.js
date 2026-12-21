import { createShell, place } from "./workspace-shell.js";

const $ = id => document.getElementById(id);
const token = location.hash.slice(1);
const socket = new WebSocket(`ws://${location.host}/ws/${token}`);
const pending = new Map(), chats = new Map(), streams = new Map();
const errors = { TOOL_DENIED: "Действие недоступно при текущих разрешениях", DEVICE_OFFLINE: "Туннель отключён", PROVIDER_UNAVAILABLE: "Движок недоступен на сервере", MODEL_UNAVAILABLE: "Модель недоступна", CHAT_UNAVAILABLE: "Чат недоступен", BUSY: "Дождитесь завершения активной задачи", CANCELLED: "Задача остановлена", WORKSPACE_FAILED: "Не удалось выполнить запрос" };
const PREFS_KEY = "tunnelRemote.workspacePrefs.v1";
const defaultPrefs = { theme: "dark", fontSize: "default", enterToSend: true, autoScroll: true, compactTools: false, defaultProvider: "", defaultEffort: "" };
const tabMeta = {
  general: ["Основные", "Поведение оболочки и редактора запросов"],
  appearance: ["Оформление", "Тема и размер текста"],
  defaults: ["Движок и модель", "Параметры по умолчанию для новых чатов"],
  connection: ["Подключение", "Состояние туннеля и синхронизация каталога"],
  quota: ["Лимиты аккаунтов", "Общий остаток квоты на сервере агентов"],
};
const effortLabels = { low: "Низкое", medium: "Среднее", high: "Высокое", xhigh: "Очень высокое", max: "Максимальное" };
const quotaProviders = { codex: "Codex", agy: "Antigravity" };
const quotas = new Map(), quotaRequests = new Set();
if (window.__tunnelRemoteDesktop) document.documentElement.dataset.desktopWindow = "true";

const busy = new Set(), approvals = new Map(), modes = new Map();
let profile, modeAvailable = false, defaultMode = "ask", draftMode, changingMode = false;
let online = false, active, before, loadingModels = 0, creating = false;
let providerOptions = [], modelOptions = [];
let selectedProvider = "", selectedModel = "", selectedEffort = "";
let noticeTimer;
let prefs = loadPrefs();
let mobile;

const shell = createShell({
  state: () => ({ chats, active, busy: busy.has(active) ? active : undefined, online, providers: providerOptions }),
  select: selectChat, newChat: showNew, settings: openSettings, close: closePopovers,
  refresh: () => void Promise.all([refresh(), providers()]).catch(notice),
  request, message, notice,
});

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    return raw ? { ...defaultPrefs, ...JSON.parse(raw) } : { ...defaultPrefs };
  } catch {
    return { ...defaultPrefs };
  }
}

function savePrefs() {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch {}
}

function syncDesktopTheme() {
  if (!window.__tunnelRemoteDesktop) return;
  const dark = prefs.theme === "dark" || (prefs.theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  window.chrome.webview.postMessage(dark ? "theme:dark" : "theme:light");
}

function syncSegmented(containerId, value) {
  const el = $(containerId);
  if (!el) return;
  for (const btn of el.querySelectorAll("button")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.value === (value || "")));
  }
}

function applyPrefs() {
  const root = document.documentElement;
  if (prefs.theme === "light" || prefs.theme === "dark") root.dataset.theme = prefs.theme;
  else delete root.dataset.theme;
  syncDesktopTheme();
  if (prefs.fontSize === "compact" || prefs.fontSize === "large") root.dataset.fontSize = prefs.fontSize;
  else delete root.dataset.fontSize;
  document.body.classList.toggle("compact-tools", !!prefs.compactTools);

  $("pref-enter-send").checked = !!prefs.enterToSend;
  $("pref-auto-scroll").checked = !!prefs.autoScroll;
  $("pref-compact-tools").checked = !!prefs.compactTools;
  syncSegmented("pref-theme", prefs.theme);
  syncSegmented("pref-font-size", prefs.fontSize);
  syncSegmented("pref-default-provider", prefs.defaultProvider);
  syncSegmented("pref-default-effort", prefs.defaultEffort);
  $("prompt").placeholder = prefs.enterToSend
    ? "Спросите что угодно…"
    : "Спросите что угодно… (Ctrl+Enter для отправки)";
}

function resizePrompt() {
  const el = $("prompt");
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 200) + "px";
}

function notice(error) {
  $("notice").textContent = errors[error] || error;
  $("notice").hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { $("notice").hidden = true; }, 5000);
}

function request(command) {
  return new Promise((resolve, reject) => {
    if (!online || socket.readyState !== WebSocket.OPEN) return reject("DEVICE_OFFLINE");
    const id = crypto.randomUUID(); pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ type: "request", id, command }));
  });
}

function closePopovers(except) {
  shell.dismiss();
  for (const [id, triggerId] of [
    ["access-popover", "access"],
    ["provider-popover", "provider-btn"],
    ["model-popover", "model-effort-btn"],
    ["account-popover", "open-settings"],
  ]) {
    if (id === except) continue;
    $(id).hidden = true;
    $(triggerId)?.setAttribute("aria-expanded", "false");
  }
}

function togglePopover(popoverId, triggerId) {
  const isOpen = !$(popoverId).hidden;
  closePopovers();
  if (!isOpen) {
    $(popoverId).hidden = false;
    if (popoverId !== "account-popover") positionPicker(popoverId);
    $(triggerId).setAttribute("aria-expanded", "true");
  }
}

function positionPicker(id = "model-popover") {
  if (id === "access-popover") return place($(id), $("access"), "top");
  const model = id === "model-popover";
  if (!$(id).hidden) place($(id), $(model ? "model-effort-btn" : "provider-btn"), model ? "right" : "below");
}

function updateSendState() {
  const canStart = active ? true : !!selectedModel;
  const empty = !$("prompt").value.trim() && !mobile?.hasFiles();
  $("send").disabled = !online || creating || busy.has(active) || !canStart || empty;
  $("send").hidden = busy.has(active);
  $("wave").hidden = !empty;
  $("arrow").hidden = empty;
}

function updateComposerControls() {
  const chat = active ? chats.get(active) : null;
  const providerId = chat?.provider ?? selectedProvider;
  renderQuota();
  $("provider-label").textContent = providerOptions.find(p => p.id === providerId)?.name || "Агент";
  if (chat) {
    const foundModel = modelOptions.find(m => m.id === chat.model);
    $("model-label").textContent = foundModel?.name || chat.model;
    if (chat.effort) {
      $("effort-label").textContent = effortLabels[chat.effort] || chat.effort;
      $("effort-label").hidden = false;
    } else {
      $("effort-label").hidden = true;
    }
    $("provider-btn").disabled = true;
    $("model-effort-btn").disabled = true;
  } else {
    const mod = modelOptions.find(m => m.id === selectedModel);
    $("model-label").textContent = mod?.name || (online ? "Модель" : "Офлайн");
    if (mod?.efforts?.length && selectedEffort) {
      $("effort-label").textContent = effortLabels[selectedEffort] || selectedEffort;
      $("effort-label").hidden = false;
    } else {
      $("effort-label").hidden = true;
    }
    $("provider-btn").disabled = !online;
    $("model-effort-btn").disabled = !online || !modelOptions.length;
  }
  mobile?.sync();
}

function setOnline(value, display, git, browser) {
  online = value;
  mobile?.connection(display, value);
  if (display?.access) profile = display.access;
  if (!online) {
    defaultMode = "ask"; draftMode = undefined; modeAvailable = false;
    modes.clear();
    closePopovers();
  }
  const text = value ? "Туннель подключён" : "Ожидаем сервер агентов";
  $("status").textContent = text;
  $("account-status").textContent = text;
  $("settings-conn-desc").textContent = text;
  $("settings-conn-badge").textContent = value ? "Подключён" : "Офлайн";
  $("settings-conn-badge").classList.toggle("online", value);
  $("settings-sync").disabled = !value;
  $("quota-refresh").disabled = !value;
  $("new").disabled = !value;
  $("refresh").disabled = !value;
  $("recent-new").disabled = $("quick-new").disabled = !value;
  shell.connection(display, value, git, browser);
  drawAccess();
  updateComposerControls();
  updateSendState();
}

function drawChats() { shell.drawChats(); mobile?.sync(); }

function quotaPercent(value) {
  if (value > 0 && value < 0.1) return "<0,1%";
  return (Math.floor(value * 10 + 1e-8) / 10).toLocaleString("ru-RU", { maximumFractionDigits: 1 }) + "%";
}

function renderQuota() {
  const provider = chats.get(active)?.provider ?? selectedProvider;
  const current = quotas.get(provider);
  const values = current?.groups.flatMap(group => group.windows.map(window => window.remainingPercent)) || [];
  $("quota-btn").title = current?.status === "stale" ? "Последние полученные данные о лимите. Обновление не удалось." :
    "Общие лимиты аккаунтов сервера агентов";
  $("quota-btn").textContent = online && values.length ?
    (current.status === "stale" ? "Лимит (уст.) " : values.length > 1 ? "Лимиты от " : "Лимит ") + quotaPercent(Math.min(...values)) : "Лимиты";
  const details = $("quota-details");
  details.replaceChildren();
  for (const [id, name] of Object.entries(quotaProviders)) {
    const snapshot = quotas.get(id);
    const block = document.createElement("section"); block.className = "quota-provider";
    const heading = document.createElement("strong"); heading.textContent = name; block.append(heading);
    const status = document.createElement("div"); status.className = "setting-desc";
    const time = snapshot?.checkedAt ? new Date(snapshot.checkedAt).toLocaleString("ru-RU") : "";
    status.textContent = !online ? "Офлайн" + (time ? " · данные от " + time : "") : quotaRequests.has(id) ? "Обновление…" :
      snapshot?.status === "ready" ? "Обновлено " + time : snapshot?.status === "stale" ? "Не удалось обновить · данные от " + time :
        "Данные о лимите недоступны";
    block.append(status);
    const groups = document.createElement("div"); groups.className = "quota-groups";
    for (const group of snapshot?.groups || []) {
      const groupBlock = document.createElement("div"); groupBlock.className = "quota-group-block";
      const label = document.createElement("div"); label.className = "quota-group";
      label.textContent = group.label === name && snapshot.groups.length === 1 ? "Квота аккаунта" : group.label;
      groupBlock.append(label);
      for (const window of group.windows) {
        const row = document.createElement("div"); row.className = "quota-row";
        const summary = document.createElement("div"); summary.className = "quota-summary";
        const name = document.createElement("span"); name.textContent = window.label;
        const value = document.createElement("strong"); value.textContent = quotaPercent(window.remainingPercent) + " осталось";
        summary.append(name, value);
        const bar = document.createElement("progress"); bar.max = 100; bar.value = window.remainingPercent;
        bar.setAttribute("aria-label", group.label + " · " + window.label);
        const reset = document.createElement("div"); reset.className = "setting-desc";
        reset.textContent = window.resetAt ? "Сброс " + new Date(window.resetAt).toLocaleString("ru-RU") : "Время сброса недоступно";
        row.append(summary, bar, reset); groupBlock.append(row);
      }
      groups.append(groupBlock);
    }
    block.append(groups);
    details.append(block);
  }
}

async function refreshQuota(provider) {
  if (!online) return;
  const ids = provider ? [provider] : Object.keys(quotaProviders);
  await Promise.all(ids.filter(id => quotaProviders[id] && providerOptions.some(p => p.id === id && p.available) && !quotaRequests.has(id)).map(async id => {
    quotaRequests.add(id); renderQuota();
    try { quotas.set(id, await request({ action: "quota", provider: id })); }
    catch {
      const last = quotas.get(id);
      quotas.set(id, last?.checkedAt ? { ...last, status: "stale" } : { status: "unavailable", groups: [] });
    } finally { quotaRequests.delete(id); renderQuota(); }
  }));
}

async function refresh() {
  const result = await request({ action: "list" });
  chats.clear();
  for (const chat of result) {
    chats.set(chat.id, chat);
    if (chat.running !== undefined) chat.running ? busy.add(chat.id) : busy.delete(chat.id);
    modes.set(chat.id, chat.mode ?? "ask");
  }
  drawChats(); updateBusy();
  if (active && chats.has(active)) $("title").textContent = chats.get(active).title;
}

function checkIcon() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "14"); svg.setAttribute("height", "14"); svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2.2"); svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M20 6 9 17l-5-5");
  svg.append(path);
  return svg;
}

function copyIcon() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "14"); svg.setAttribute("height", "14"); svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.7"); svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  const r = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  r.setAttribute("x", "9"); r.setAttribute("y", "9"); r.setAttribute("width", "13"); r.setAttribute("height", "13"); r.setAttribute("rx", "2");
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  p.setAttribute("d", "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1");
  svg.append(r, p);
  return svg;
}

function renderProviderPopover() {
  const pop = $("provider-popover");
  pop.replaceChildren();
  const head = document.createElement("div"); head.className = "picker-heading"; head.textContent = "Движок";
  pop.append(head);
  for (const p of providerOptions) {
    const btn = document.createElement("button");
    btn.type = "button"; btn.className = "picker-option"; btn.disabled = !p.available;
    btn.setAttribute("aria-checked", String(p.id === selectedProvider));
    const label = document.createElement("span");
    label.textContent = p.name + (p.experimental ? " · экспериментальный" : !p.available ? " · недоступен" : "");
    btn.append(label);
    if (p.id === selectedProvider) btn.append(checkIcon());
    btn.onclick = () => {
      closePopovers();
      if (p.id !== selectedProvider) {
        selectedProvider = p.id;
        renderProviderPopover();
        updateComposerControls();
        void models();
      }
    };
    pop.append(btn);
  }
}

function renderDefaultProviderButtons() {
  const group = $("pref-default-provider");
  group.replaceChildren();
  const items = [{ id: "", name: "Автовыбор" }, ...providerOptions.filter(p => p.available)];
  for (const item of items) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.value = item.id;
    btn.textContent = item.name;
    btn.setAttribute("aria-pressed", String((prefs.defaultProvider || "") === item.id));
    btn.onclick = () => {
      prefs.defaultProvider = item.id;
      savePrefs();
      syncSegmented("pref-default-provider", prefs.defaultProvider);
      if (!active && prefs.defaultProvider && selectedProvider !== prefs.defaultProvider) {
        selectedProvider = prefs.defaultProvider;
        renderProviderPopover();
        updateComposerControls();
        void models();
      }
    };
    group.append(btn);
  }
}

function renderModelList() {
  const list = $("model-list-items");
  list.replaceChildren();
  for (const m of modelOptions) {
    const btn = document.createElement("button");
    btn.type = "button"; btn.className = "picker-option";
    btn.setAttribute("aria-checked", String(m.id === selectedModel));
    const label = document.createElement("span"); label.textContent = m.name;
    btn.append(label);
    if (m.id === selectedModel) btn.append(checkIcon());
    btn.onclick = () => {
      selectedModel = m.id;
      renderModelList();
      efforts();
      updateComposerControls();
      updateSendState();
      if (m.efforts?.length) { showEffortView(); positionPicker(); }
      else closePopovers();
    };
    list.append(btn);
  }
}

function showEffortView() {
  const model = modelOptions.find(m => m.id === selectedModel);
  if (model?.efforts?.length) {
    $("effort-view").hidden = false;
    $("model-list-view").hidden = true;
  } else {
    $("effort-view").hidden = true;
    $("model-list-view").hidden = false;
  }
}

function showModelListView() {
  $("effort-view").hidden = true;
  $("model-list-view").hidden = false;
  positionPicker();
}

function renderEffortSlider(model) {
  const items = model?.efforts ?? [];
  if (!items.length) {
    selectedEffort = "";
    updateComposerControls();
    return;
  }

  const fallback = prefs.defaultEffort && items.some(i => i.id === prefs.defaultEffort)
    ? prefs.defaultEffort
    : (model.defaultEffort && items.some(i => i.id === model.defaultEffort) ? model.defaultEffort : items[0].id);
  if (!items.some(i => i.id === selectedEffort)) selectedEffort = fallback;

  const labelText = effortLabels[selectedEffort] || selectedEffort;
  $("effort-popover-title").textContent = labelText;
  $("effort-popover-model").textContent = model.name;

  const slider = $("effort-slider");
  slider.replaceChildren();
  const fill = document.createElement("div"); fill.className = "effort-slider-fill";
  const idx = Math.max(0, items.findIndex(i => i.id === selectedEffort));
  const pct = items.length > 1 ? (idx / (items.length - 1)) * 100 : 100;
  fill.style.width = `calc(${pct}% + ${items.length > 1 ? 12 - idx * 4 : 0}px)`;
  slider.append(fill);

  for (const item of items) {
    const step = document.createElement("button");
    step.type = "button"; step.className = "effort-step";
    step.title = effortLabels[item.id] || item.name;
    step.setAttribute("aria-label", effortLabels[item.id] || item.name);
    step.setAttribute("role", "radio");
    step.setAttribute("aria-checked", String(item.id === selectedEffort));
    step.onclick = () => {
      selectedEffort = item.id;
      renderEffortSlider(model);
      updateComposerControls();
    };
    slider.append(step);
  }
  updateComposerControls();
}

async function providers() {
  const result = await request({ action: "providers" });
  providerOptions = result;
  for (const [id, snapshot] of quotas) {
    if (!result.some(p => p.id === id && p.available) && snapshot.checkedAt) quotas.set(id, { ...snapshot, status: "stale" });
  }
  void refreshQuota();
  renderDefaultProviderButtons();
  const preferred = result.find(p => p.available && p.id === prefs.defaultProvider) ?? result.find(p => p.available);
  if (preferred) {
    selectedProvider = preferred.id;
    renderProviderPopover();
    updateComposerControls();
    await models();
  } else {
    $("model-status").textContent = "Сервер агентов не настроен. Проверьте конфигурацию на хосте.";
  }
}

async function models() {
  const generation = ++loadingModels;
  $("model-effort-btn").disabled = true;
  $("model-label").textContent = "Загружаем…";
  $("effort-label").hidden = true;
  $("model-status").textContent = "";
  selectedModel = "";
  modelOptions = [];
  updateSendState();
  try {
    const result = await request({ action: "models", provider: selectedProvider });
    if (generation !== loadingModels) return;
    modelOptions = result;
    if (result.length) {
      const def = result.find(m => m.default) ?? result[0];
      selectedModel = def.id;
      renderModelList();
      efforts();
    } else {
      $("model-status").textContent = "Каталог моделей пуст";
    }
    updateComposerControls();
    updateSendState();
  } catch (error) {
    if (generation === loadingModels) {
      $("model-status").textContent = errors[error] || error;
      $("model-label").textContent = "Недоступно";
      updateSendState();
    }
  }
}

function efforts() {
  const model = modelOptions.find(item => item.id === selectedModel);
  renderEffortSlider(model);
}

function appendInline(parent, text) {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      const code = document.createElement("code");
      code.className = "inline-code";
      code.textContent = part.slice(1, -1);
      parent.append(code);
    } else if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      const strong = document.createElement("strong");
      strong.textContent = part.slice(2, -2);
      parent.append(strong);
    } else {
      shell.appendLinks(parent, part);
    }
  }
}

function appendMarkdownText(container, text) {
  const lines = text.split("\n");
  let list = null;
  const flushList = () => { if (list) { container.append(list); list = null; } };
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) { flushList(); continue; }
    if (trimmed.startsWith("### ") || trimmed.startsWith("## ")) {
      flushList();
      const h = document.createElement("h3");
      appendInline(h, trimmed.replace(/^#{2,3}\s+/, ""));
      container.append(h);
    } else if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
      if (!list) list = document.createElement("ul");
      const li = document.createElement("li");
      appendInline(li, trimmed.slice(2));
      list.append(li);
    } else {
      flushList();
      const p = document.createElement("p");
      appendInline(p, line);
      container.append(p);
    }
  }
  flushList();
}

function renderAssistant(body, text) {
  const fences = /```([^\n`]*)\n([\s\S]*?)```/g;
  let end = 0;
  for (const match of text.matchAll(fences)) {
    const beforeText = text.slice(end, match.index);
    if (beforeText.trim()) appendMarkdownText(body, beforeText);
    const block = document.createElement("div"); block.className = "code-block";
    const header = document.createElement("div"); header.className = "code-header";
    const language = document.createElement("span"); language.textContent = match[1].trim() || "Код";
    const copy = document.createElement("button"); copy.type = "button"; copy.textContent = "Копировать";
    copy.onclick = async () => { try { await navigator.clipboard.writeText(match[2]); copy.textContent = "Скопировано"; } catch { notice("Копирование недоступно"); } };
    const pre = document.createElement("pre"); const code = document.createElement("code"); code.textContent = match[2];
    pre.append(code); header.append(language, copy); block.append(header, pre); body.append(block);
    end = match.index + match[0].length;
  }
  const rest = text.slice(end);
  if (rest.trim()) appendMarkdownText(body, rest);
}

function message(role, text, seq) {
  const row = document.createElement("article"); row.className = "message " + role;
  if (seq) row.dataset.seq = seq;
  const label = document.createElement("div"); label.className = "role";
  label.textContent = role === "user" ? "Вы" : role === "assistant" ? "Агент" : role === "system" ? "Состояние" : "Туннель";
  const body = document.createElement("div"); body.className = "body";
  if (role === "assistant") {
    renderAssistant(body, text);
    row.append(label, body);
    if (text) {
      const actions = document.createElement("div"); actions.className = "msg-actions";
      const copyBtn = document.createElement("button");
      copyBtn.type = "button"; copyBtn.className = "icon-btn"; copyBtn.title = "Копировать"; copyBtn.setAttribute("aria-label", "Копировать");
      copyBtn.append(copyIcon());
      copyBtn.onclick = async () => { try { await navigator.clipboard.writeText(text); } catch { notice("Копирование недоступно"); } };
      actions.append(copyBtn);
      shell.actions(actions, text);
      row.append(actions);
    }
    return row;
  }
  body.textContent = role === "system" ? (errors[text] || text) : text;
  if (role === "user") mobile?.renderPhotos(body, text);
  row.append(label, body);
  return row;
}

function scrollBottom(force = false) {
  if (force || prefs.autoScroll) $("conversation").scrollTop = $("conversation").scrollHeight;
}

// Keep the last response in view when a panel changes the line wrapping.
const conversation = $("conversation");
let following = true;
conversation.addEventListener("scroll", () => {
  following = conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 3;
});
const layoutObserver = new ResizeObserver(entries => {
  for (const entry of entries) {
    if (entry.target === $("composer"))
      $("workspace-main").style.setProperty("--footer-height", $("composer").offsetHeight + "px");
  }
  if (active && following) scrollBottom(true);
});
layoutObserver.observe($("composer"), { box: "border-box" });
layoutObserver.observe(conversation);

function showNew() {
  active = undefined; shell.navigate(active); drawChats(); closePopovers();
  $("timeline").replaceChildren();
  $("workspace-main").classList.add("is-welcome");
  $("welcome").hidden = false; $("messages").hidden = true;
  $("title").textContent = "Новый чат";
  updateComposerControls();
  updateBusy();
  $("prompt").focus();
}

async function selectChat(id) {
  const chat = chats.get(id); if (!chat) return;
  active = id; shell.navigate(active); drawChats(); closePopovers();
  following = true;
  updateBusy();
  $("workspace-main").classList.remove("is-welcome");
  $("welcome").hidden = true; $("messages").hidden = false;
  $("title").textContent = chat.title;
  $("messages").replaceChildren(); before = undefined;
  updateComposerControls();
  try {
    const history = await request({ action: "history", chat: id });
    if (active !== id) return;
    for (const item of history) $("messages").append(message(item.role, item.body, item.seq));
    if (history.length === 6) { before = history[0].seq; olderButton(); }
    if (streams.has(id)) drawDelta(id, "");
    scrollBottom(true);
  } catch (error) { notice(error); }
  updateBusy();
}

function olderButton() {
  if ($("older")) return;
  const button = document.createElement("button"); button.id = "older"; button.className = "older"; button.textContent = "Загрузить предыдущие сообщения";
  button.onclick = async () => {
    const id = active; button.disabled = true;
    try {
      const history = await request({ action: "history", chat: id, before });
      if (active !== id) return;
      button.remove();
      const container = $("messages"), offset = $("conversation").scrollHeight;
      const rows = history.map(item => message(item.role, item.body, item.seq));
      container.prepend(...rows); if (history.length === 6) { before = history[0].seq; olderButton(); }
      $("conversation").scrollTop = $("conversation").scrollHeight - offset;
    } catch (error) { button.disabled = false; notice(error); }
  };
  $("messages").prepend(button);
}

function drawDelta(id, value) {
  streams.set(id, (streams.get(id) || "") + value);
  if (id !== active) return;
  let row = $("live-answer");
  if (!row) { row = message("assistant", ""); row.id = "live-answer"; $("messages").append(row); }
  const body = row.querySelector(".body");
  body.replaceChildren();
  renderAssistant(body, streams.get(id));
  scrollBottom();
}

function updateBusy() {
  updateSendState();
  $("cancel").hidden = !busy.has(active);
  drawAccess();
  $("turn-status").textContent = busy.has(active) ? "Выполняет задачу…" : "";

}

const modeOptions = [...$("access-options").querySelectorAll("[data-mode]")];
function currentMode() {
  return active ? modes.get(active) ?? "ask" : draftMode ?? defaultMode;
}

function drawAccess() {
  const available = modeAvailable && online && profile === "Полный доступ";
  const mode = currentMode();
  const button = $("access");
  const selected = modeOptions.find(option => option.dataset.mode === mode);
  const title = selected.querySelector("span").textContent;
  button.textContent = !online ? "Офлайн" : available ? title : profile === "Полный доступ" ? "Запрашивать разрешение" : profile || "Доступ";
  button.title = available ? "Режим доступа · " + title : "Профиль подключения";
  button.classList.toggle("full", available && mode === "full");
  button.disabled = !online || changingMode || creating;
  button.setAttribute("aria-haspopup", available ? "menu" : "dialog");
  for (const option of modeOptions) option.setAttribute("aria-checked", String(option === selected));
  $("access-default-row").hidden = !available;
  $("access-default").value = defaultMode;
  $("access-default").disabled = changingMode;
  $("revoke-row").hidden = !available || !active || mode !== "full";
}

async function changeAccess(mode, forNew = false) {
  closePopovers();
  if (!modeAvailable || changingMode) return;
  if (!forNew && !active) { draftMode = mode; drawAccess(); return; }
  changingMode = true;
  drawAccess();
  try {
    await request(forNew ? { action: "accessDefault", mode } : { action: "access", chat: active, mode });
    if (forNew) draftMode = undefined;
  } catch (error) { notice(error); }
  finally { changingMode = false; drawAccess(); }
}

$("access").onclick = e => {
  e.stopPropagation();
  if (!modeAvailable || profile !== "Полный доступ") return openSettings("connection");
  togglePopover("access-popover", "access");
  if (!$("access-popover").hidden) $("access-options").querySelector('[aria-checked="true"]').focus({ preventScroll: true });
};
$("access-details").onclick = () => openSettings("connection");
$("access-default").onchange = e => void changeAccess(e.target.value, true);
$("revoke").onclick = () => void changeAccess("ask");
for (const option of modeOptions) {
  option.append(checkIcon());
  option.onclick = async () => { await changeAccess(option.dataset.mode); $("access").focus({ preventScroll: true }); };
}
$("access-popover").onkeydown = event => {
  const index = modeOptions.indexOf(event.target);
  if (event.key === "Escape") { closePopovers(); $("access").focus(); return; }
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  event.preventDefault();
  modeOptions[(index + (event.key === "ArrowDown" ? 1 : -1) + modeOptions.length) % modeOptions.length].focus();
};

function approval() {
  const event = approvals.values().next().value;
  if (!event) { $("approval").hidden = true; return; }
  const panel = $("approval"); panel.replaceChildren(); panel.hidden = false; panel.dataset.approval = event.approval;
  const title = document.createElement("strong"); title.textContent = "Подтвердите действие на устройстве" + (event.title ? " · " + event.title : "");
  if (event.type === "question") {
    title.textContent = "Вопрос агента" + (event.title ? " · " + event.title : "");
    panel.append(title);
    const inputs = event.questions.map((q, index) => {
      const label = document.createElement("label"), input = document.createElement("input");
      label.textContent = q.text;
      input.maxLength = 4096;
      if (q.options?.length) {
        const choices = document.createElement("datalist");
        choices.id = "answers-" + index;
        for (const value of q.options) choices.append(new Option(value, value));
        input.setAttribute("list", choices.id);
        label.append(choices);
      }
      label.append(input); panel.append(label);
      return input;
    });
    const actions = document.createElement("div"); actions.className = "actions";
    for (const send of [false, true]) {
      const button = document.createElement("button");
      button.className = send ? "primary" : "secondary";
      button.textContent = send ? "Ответить" : "Пропустить";
      button.onclick = () => {
        for (const item of actions.children) item.disabled = true;
        void request({ action: "answer", question: event.question, answers: send ? inputs.map(input => input.value) : [] })
          .catch(error => { approval(); notice(error); });
      };
      actions.append(button);
    }
    panel.append(actions);
    return;
  }
  const details = document.createElement("pre"); details.textContent = `${event.tool}\n${JSON.stringify(event.arguments, null, 2)}`;
  const actions = document.createElement("div"); actions.className = "actions";
  const choices = [["Отклонить", false], ["Разрешить", true]];
  if (event.rememberable) choices.push(["Все действия чата до отключения", true, true]);
  for (const [label, allow, remember] of choices) {
    const button = document.createElement("button"); button.textContent = label; button.className = allow && !remember ? "primary" : "secondary";
    button.onclick = () => { for (const item of actions.children) item.disabled = true; void request({ action: "approval", approval: event.approval, allow, remember }).catch(error => { approval(); notice(error); }); };
    actions.append(button);
  }
  panel.append(title);
  if (event.reason) {
    const reason = document.createElement("div");
    reason.className = "approval-reason";
    reason.textContent = event.reason;
    panel.append(reason);
  }
  panel.append(details, actions);
}

function event(e) {
  if (e.type === "delta") return drawDelta(e.chat, e.text);
  if (e.type === "chat") return void refresh().catch(notice);
  if (e.type === "access") { modes.set(e.chat, e.mode); drawAccess(); return; }
  if (e.type === "accessDefault") { defaultMode = e.mode; drawAccess(); return; }
  if (e.type === "question") { approvals.set(e.question, { ...e, approval: e.question }); if (approvals.size === 1) approval(); return; }
  if (e.type === "approval") { approvals.set(e.approval, e); if (approvals.size === 1) approval(); return; }
  if (e.type === "approvalClosed") {
    approvals.delete(e.approval);
    if ($("approval").dataset.approval === e.approval) approval();
    return;
  }
  if (e.type === "turn") {
    if (e.status === "running") busy.add(e.chat);
    else { busy.delete(e.chat); streams.delete(e.chat); if (active === e.chat) $("live-answer")?.remove(); void refresh().catch(notice); void refreshQuota(chats.get(e.chat)?.provider); }
    if (chats.has(e.chat)) chats.get(e.chat).running = busy.has(e.chat);
    drawChats(); updateBusy(); return;
  }
  if (e.type === "message") {
    if (e.message.role === "assistant" || e.message.role === "system") { streams.delete(e.chat); if (active === e.chat) $("live-answer")?.remove(); }
    if (active === e.chat && !$("messages").querySelector(`[data-seq="${e.message.seq}"]`)) $("messages").append(message(e.message.role, e.message.body, e.message.seq));
    if (active === e.chat) scrollBottom();
  }
  if (e.type === "tool" && active === e.chat) {
    const status = { reviewing: "оценивается риск", waiting: "ожидает подтверждения", running: "выполняется", done: "выполнено" };
    const text = e.tool + " · " + (status[e.status] || "отклонено");
    const old = e.operation && $("messages").querySelector(`[data-operation="${e.operation}"]`);
    if (mobile) mobile.tool(old, e, text);
    else if (old) old.querySelector(".body").textContent = text;
    else { const row = message("tool", text); if (e.operation) row.dataset.operation = e.operation; $("messages").append(row); }
    scrollBottom();
  }
}

function openSettings(tab = "general") {
  closePopovers();
  selectSettingsTab(tab);
  $("settings-backdrop").hidden = false;
}

function closeSettings() {
  $("settings-backdrop").hidden = true;
}

function selectSettingsTab(tab) {
  const [title, subtitle] = tabMeta[tab] ?? tabMeta.general;
  $("settings-panel-title").textContent = title;
  $("settings-panel-subtitle").textContent = subtitle;
  $("settings-dialog").dataset.tab = tab;
  for (const btn of document.querySelectorAll(".settings-nav-item")) {
    btn.setAttribute("aria-selected", String(btn.dataset.tab === tab));
  }
  for (const panel of document.querySelectorAll(".settings-panel")) {
    panel.hidden = panel.dataset.panel !== tab;
  }
  if (tab === "quota") void refreshQuota();
}

socket.addEventListener("message", ({ data }) => {
  const response = JSON.parse(data);
  if (response.type === "status") {
    const wasOnline = online; setOnline(response.online, response.display, response.git, response.browser);
    if (online && !wasOnline) {
      void Promise.all([refresh(), providers()]).catch(notice);
      void request({ action: "accessDefault" }).then(result => {
        defaultMode = result.mode; modeAvailable = result.available; drawAccess();
      }).catch(notice);
    }
  } else if (response.type === "browser") shell.browserEvent(response);
  else if (response.type === "event") { event(response.event); shell.record(response.event); }
  else if (response.type === "response") {
    const target = pending.get(response.id); if (!target) return;
    pending.delete(response.id); if (response.error) target.reject(response.error); else target.resolve(response.result);
  }
});

socket.addEventListener("close", () => {
  setOnline(false);
  $("status").textContent = "Соединение закрыто";
  $("account-status").textContent = "Соединение закрыто";
  $("settings-conn-desc").textContent = "Соединение закрыто";
  for (const item of pending.values()) item.reject("DEVICE_OFFLINE");
  pending.clear(); approvals.clear(); busy.clear(); updateBusy(); $("approval").hidden = true;
});

$("new").onclick = showNew;
$("provider-btn").onclick = e => { e.stopPropagation(); togglePopover("provider-popover", "provider-btn"); };
$("model-effort-btn").onclick = e => {
  e.stopPropagation();
  showEffortView();
  togglePopover("model-popover", "model-effort-btn");
};
$("open-model-list").onclick = e => { e.stopPropagation(); showModelListView(); };
$("open-settings").onclick = e => { e.stopPropagation(); togglePopover("account-popover", "open-settings"); };
$("menu-settings").onclick = () => openSettings();
$("close-settings").onclick = closeSettings;
$("settings-backdrop").onclick = e => { if (e.target === $("settings-backdrop")) closeSettings(); };

for (const id of ["provider-popover", "model-popover", "account-popover", "access-popover"]) {
  $(id).addEventListener("click", e => e.stopPropagation());
}
document.addEventListener("click", () => closePopovers());

for (const btn of document.querySelectorAll(".settings-nav-item")) {
  btn.onclick = () => selectSettingsTab(btn.dataset.tab);
}

$("pref-enter-send").onchange = e => { prefs.enterToSend = e.target.checked; savePrefs(); applyPrefs(); };
$("pref-auto-scroll").onchange = e => { prefs.autoScroll = e.target.checked; savePrefs(); applyPrefs(); };
$("pref-compact-tools").onchange = e => { prefs.compactTools = e.target.checked; savePrefs(); applyPrefs(); };

for (const btn of $("pref-theme").querySelectorAll("button")) {
  btn.onclick = () => { prefs.theme = btn.dataset.value; savePrefs(); applyPrefs(); };
}
for (const btn of $("pref-font-size").querySelectorAll("button")) {
  btn.onclick = () => { prefs.fontSize = btn.dataset.value; savePrefs(); applyPrefs(); };
}
for (const btn of $("pref-default-effort").querySelectorAll("button")) {
  btn.onclick = () => { prefs.defaultEffort = btn.dataset.value; savePrefs(); applyPrefs(); efforts(); };
}

$("settings-sync").onclick = () => void Promise.all([refresh(), providers()]).catch(notice);
$("quota-btn").onclick = () => openSettings("quota");
$("quota-refresh").onclick = () => void refreshQuota();
setInterval(() => void refreshQuota(), 30000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) void refreshQuota(); });
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", syncDesktopTheme);
$("settings-reset").onclick = () => { prefs = { ...defaultPrefs }; savePrefs(); applyPrefs(); efforts(); };

document.addEventListener("keydown", e => {
  if ($("info").open) return;
  if ((e.ctrlKey || e.metaKey) && e.code === "Comma") { e.preventDefault(); openSettings(); }
  else if (e.key === "Escape") {
    closePopovers();
    if (!$("settings-backdrop").hidden) closeSettings();
  }
});

$("prompt").addEventListener("input", () => { resizePrompt(); updateSendState(); });

$("prompt-form").onsubmit = async e => {
  e.preventDefault();
  const text = mobile ? mobile.prompt($("prompt").value.trim()) : $("prompt").value.trim();
  if (text.length > 16000) return notice("Сократите сообщение или уберите часть вложений.");
  if (!text || !online || busy.has(active) || creating) return;
  const sent = mobile?.captureDraft();
  let id = active;
  if (!id) {
    if (!selectedModel) return;
    creating = true;
    drawAccess(); updateSendState();
    try {
      const model = modelOptions.find(m => m.id === selectedModel);
      const effort = model?.efforts?.length ? selectedEffort : "";
      const chat = await request({ action: "new", provider: selectedProvider, model: selectedModel, ...(modeAvailable ? { mode: currentMode() } : {}), ...(effort ? { effort } : {}) });
      draftMode = undefined;
      await refresh();
      await selectChat(chat.id);
      id = chat.id;
    } catch (error) {
      notice(error);
      return;
    } finally {
      creating = false;
      updateBusy();
    }
  }
  busy.add(id);
  if (sent) sent();
  else $("prompt").value = "";
  resizePrompt();
  updateBusy();
  try { await request({ action: "prompt", chat: id, text }); }
  catch (error) { notice(error); }
  finally { busy.delete(id); updateBusy(); }
};

$("prompt").addEventListener("keydown", e => {
  const submit = prefs.enterToSend ? (e.key === "Enter" && !e.shiftKey) : (e.key === "Enter" && (e.ctrlKey || e.metaKey));
  if (submit && !e.isComposing && !busy.has(active)) { e.preventDefault(); $("prompt-form").requestSubmit(); }
});

$("cancel").onclick = () => { if (busy.has(active)) void request({ action: "cancel", chat: active }).catch(notice); };

applyPrefs();
shell.start();
setOnline(false);

// Installed by the Android entry point only, after the shared shell is ready.
export function installMobile(create) {
  mobile = create({
    state: () => ({ chats, active, online, busy: busy.has(active) }),
    shell, request, notice, selectChat, showNew, openSettings, closeSettings, closePopovers, resizePrompt, updateSendState,
  });
  mobile.sync();
}
