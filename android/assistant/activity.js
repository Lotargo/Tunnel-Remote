"use strict";

const providers = { codex:"Codex", "codex-live":"Codex", opencode:"OpenCode", agy:"Antigravity", ollama:"Ollama" };
const eventKinds = ["status", "note", "running", "done", "failed", "permission", "preview", "error"];
const progressTool = {
  name:"assistant_progress",
  description:"Report a public update on a pending message with increasing seq starting at 1. preview replaces the partial answer. error ends the request. Never send private reasoning, secrets, or raw logs.",
  inputSchema:{ type:"object", required:["id","seq","kind","text"], additionalProperties:false, properties:{
    id:{type:"string"}, seq:{type:"integer", minimum:1}, kind:{type:"string",enum:eventKinds},
    text:{type:"string", minLength:1, maxLength:8000},
  } },
};

function validUpdate(value, previous) {
  return Number.isSafeInteger(value.seq) && value.seq === previous + 1 &&
    eventKinds.includes(value.kind) && typeof value.text === "string" && !!value.text.trim() &&
    value.text.length <= (value.kind === "preview" ? 8000 : 500) &&
    Object.keys(value).every(k => ["id","seq","kind","text"].includes(k));
}

let activity;
function beginActivity() {
  activity = { start: performance.now(), seq:0, phase:"Жду подключения агента" };
  $("preview").textContent = "";
  $("events").replaceChildren();
  $("activity").hidden = false;
  $("cancel").textContent = pending.watch ? "Закончить просмотр" : "Отменить запрос";
}
function elapsed() {
  const s = Math.floor((performance.now() - activity.start) / 1000);
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}
function renderActivity() {
  const set = (id,text) => { if ($(id).textContent !== text) $(id).textContent = text; };
  const now = performance.now();
  const provider = providers[connection?.provider];
  const fresh = now - connection?.seen < 8000;
  const hidden = !!pending || connection?.provider !== "codex-live" || !fresh;
  if ($("watch").hidden !== hidden) $("watch").hidden = hidden;
  if (!activity) {
    if (provider) set("status",provider + (fresh ? (connection.device ? " · Запросы с подтверждением" : " · На связи") : " · Нет сигнала от моста"));
    return;
  }
  if (now - (activity.tick ?? -Infinity) >= 2100) {
    set("elapsed",elapsed());
    activity.tick = now;
  }
  $("activity").classList.toggle("quiet", !fresh);
  set("phase", !fresh && provider ? "Нет сигнала от моста" : activity.phase);
  const age = Math.floor((now - (activity.last ?? activity.start)) / 5000) * 5;
  set("status", (provider || "WebRTC") + " · " +
    (!fresh && provider ? "Проверьте ПК" : age >= 10 ? "Без новых событий " + age + " с" :
      fresh ? "Мост на связи" : "Жду события от агента"));
}
function endActivity(label) {
  if (label !== "Готово") incoming = null;
  const events = $("events");
  if (events.childElementCount) {
    const details = document.createElement("details");
    details.className = "steps";
    const title = document.createElement("summary");
    title.textContent = label + " · " + elapsed() + " · Ход работы";
    details.append(title, ...events.children);
    $("history").append(details);
  }
  $("activity").hidden = true;
  $("preview").textContent = "";
  activity = null;
}
function acceptProgress(update) {
  if (!activity || !validUpdate(update, activity.seq)) return false;
  const { seq, kind, text } = update;
  activity.seq = seq;
  activity.last = connection.seen = performance.now();
  if (kind === "error") {
    endActivity("Ошибка");
    pending = null;
    message("На ПК", text);
    return true;
  }
  const box = $("events");
  if (kind === "preview") {
    activity.phase = "Пишет ответ";
    const preview = $("preview");
    preview.textContent = text;
    preview.scrollTop = preview.scrollHeight;
  } else if (kind === "status") {
    activity.phase = text;
  } else {
    activity.phase = kind === "permission" ? "Нужно подтверждение на ПК" :
      kind === "running" ? "Выполняется" : "В работе";
    $("preview").textContent = "";
    const div = document.createElement("div");
    const prefix = { note:"", running:"◉ ", done:"✓ ", failed:"× ", permission:"? " };
    div.textContent = prefix[kind] + text;
    if (kind === "done" || kind === "failed") {
      const row = Array.from(box.children).reverse().find(el => el.textContent === prefix.running + text);
      if (row) row.remove();
    }
    box.append(div);
    while (box.childElementCount > 30) box.firstChild.remove();
    box.scrollTop = box.scrollHeight;
  }
  renderActivity();
  return true;
}
setInterval(() => { if (activity || connection?.provider) renderActivity(); }, 2500);
