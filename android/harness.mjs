import { createInterface } from "node:readline/promises";
import { initialize, OBSERVE_ONLY } from "./transport.mjs";

const toolNames = {
  commandExecution:"Команда на ПК", fileChange:"Изменение файлов", webSearch:"Поиск",
  imageGeneration:"Создание изображения", mcpToolCall:"MCP", dynamicToolCall:"Инструмент",
  read:"Чтение", edit:"Изменение", delete:"Удаление", move:"Перемещение",
  search:"Поиск", execute:"Команда на ПК", fetch:"Загрузка", other:"Инструмент",
};
const label = (type, tool) => (Object.hasOwn(toolNames,type) ? toolNames[type] : "Инструмент") +
  (typeof tool === "string" && /^[a-zA-Z0-9_.-]{1,60}$/.test(tool) ? " · " + tool : "");
const finalText = s => s.length <= 8000 ? s : s.slice(0,7960) + "\n… Полный ответ на ПК.";

// Accept inline output only. Never fetch a URL or read a path supplied by a model.
export function inlineFile(data, mime) {
  if (typeof data !== "string" || !data || data.length > 2796204 ||
      data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return;
  const bytes = Buffer.from(data,"base64");
  if (!bytes.length || bytes.length > 2097152) return;
  let type;
  if (bytes.subarray(0,8).toString("hex") === "89504e470d0a1a0a") type = "png";
  else if (bytes.subarray(0,3).toString("hex") === "ffd8ff") type = "jpg";
  else if (mime === "application/pdf" && bytes.subarray(0,5).toString() === "%PDF-") type = "pdf";
  else if (mime === "text/plain") type = "txt";
  if (type) return {type,data};
}

async function confirmLocal(title, data, signal) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || signal.aborted) return false;
  const rl = createInterface({input:process.stdin,output:process.stdout});
  try {
    const details = JSON.stringify(data).replace(/[\p{Cf}\p{Cc}]/gu,"");
    if (details.length > 5000) return false;
    const answer = await rl.question(title + "\n" + details + "\nРазрешить один раз? Введите ДА > ",
      {signal:AbortSignal.any([signal, AbortSignal.timeout(90000)])});
    return answer === "ДА" && !signal.aborted;
  } catch { return false; }
  finally { rl.close(); }
}

export async function connectHarness(rpc, provider, sessionId, cwd = process.cwd(), ask = confirmLocal, options = {}) {
  if (!/^[\w.-]{1,160}$/.test(sessionId || "") || sessionId === "." || sessionId === "..")
    throw new Error("На ПК нужен идентификатор существующей сессии.");
  const caps = await initialize(rpc, provider);
  const codex = provider.startsWith("codex");
  const threadId = sessionId;
  if (codex) {
    if (options.requireLoaded) {
      const {thread} = await rpc.request("thread/read",{threadId,includeTurns:false});
      if (thread.id !== threadId || !["active","idle"].includes(thread.status?.type))
        throw new Error("Сессия больше не открыта.");
    }
    const reply = await rpc.request("thread/resume", {threadId, excludeTurns:true});
    if (reply.thread.id !== threadId) throw new Error("Сессия не совпала.");
  } else {
    if (!caps?.loadSession) throw new Error("Агент не поддерживает продолжение сессии.");
    // Ignore replay notifications while loading an existing conversation.
    await rpc.request("session/load", {sessionId, cwd, mcpServers:[]}, 60000);
  }
  let busy = false;
  return async (text, signal, report, watch = false) => {
    if (busy) throw new Error("Предыдущий запрос ещё активен.");
    signal.throwIfAborted();
    busy = true;
    const turn = new AbortController();
    const local = AbortSignal.any([signal, turn.signal]);
    let confirming = false;
    const approve = async (title,details) => {
      if (confirming || local.aborted) return false;
      confirming = true;
      report("permission",title);
      try {
        const accepted = await ask(title, details, local);
        if (local.aborted) return false;
        report("note", accepted ? "Разрешено один раз на ПК" : "Разрешение не получено");
        return accepted;
      } finally { confirming = false; }
    };
    try {
      return codex ? await codexTurn(rpc, threadId, text, local, report, approve, watch, provider === "codex-live")
        : await acpTurn(rpc, sessionId, text, local, report, approve);
    } finally {
      rpc.permission = rpc.event = undefined;
      turn.abort();
      busy = false;
    }
  };
}

async function codexTurn(rpc, threadId, text, signal, report, approve, watch, live) {
  if (watch && !live) throw new Error("Нужен общий сервер Codex.");
  const {thread} = await rpc.request("thread/read",{threadId});
  if (thread.id !== threadId) throw new Error("Сессия не совпала.");
  if (!watch && thread.status?.type === "active")
    return {text:"В этой сессии уже идёт работа. Дождитесь завершения задачи на ПК."};
  if (watch && thread.status?.type !== "active") return {text:"В этой сессии сейчас нет активной задачи."};
  signal.throwIfAborted();
  const finished = Promise.withResolvers();
  let turnId, last = "", preview = "", previewId, file;
  const early = [];
  function event(method,p) {
    if (p?.threadId !== threadId || signal.aborted) return;
    if (!turnId) {
      if (early.length < 128) early.push([method,p]);
      return;
    }
    if (method === "thread/status/changed" && p.status?.activeFlags?.includes("waitingOnApproval")) {
      report("permission","Подтвердите действие в Codex на ПК");
      return;
    }
    if ((p.turnId ?? p.turn?.id) !== turnId) return;
    if (method === "turn/completed") {
      const status = p.turn.status;
      if (status !== "completed") finished.reject(new Error("Задача прервана."));
      else finished.resolve({text:finalText(last || preview || (file ? "Вложение готово." : "Задача завершена без текстового ответа.")), file});
    } else if (method === "item/agentMessage/delta" && typeof p.delta === "string") {
      if (previewId !== p.itemId) { previewId = p.itemId; preview = ""; }
      preview = (preview + p.delta).slice(0,8001);
      report("preview",finalText(preview));
    } else if (method === "item/started" || method === "item/completed") {
      const item = p.item;
      const done = method === "item/completed";
      if (done && item?.type === "imageGeneration" && !file) file = inlineFile(item.result);
      if (item?.type === "agentMessage" && done && typeof item.text === "string") {
        if (item.phase === "commentary") report("note",item.text);
        else last = item.text;
        preview = "";
      } else if (Object.hasOwn(toolNames,item?.type)) {
        report(!done ? "running" : ["failed","declined"].includes(item.status) ? "failed" : "done",
          label(item.type,item.tool));
      }
    }
  }
  rpc.event = event;
  rpc.permission = async (method,p) => {
    if (live && (watch || p?.threadId !== threadId || !turnId || p.turnId !== turnId)) {
      if (watch && p?.threadId === threadId && method.endsWith("/requestApproval"))
        report("permission","Подтвердите действие в Codex на ПК");
      return OBSERVE_ONLY;
    }
    if (!["item/commandExecution/requestApproval","item/fileChange/requestApproval"].includes(method)) return;
    if (watch || !turnId || p.threadId !== threadId || p.turnId !== turnId) return {decision:"decline"};
    const ok = await approve(method.includes("commandExecution") ? "Запуск команды" : "Изменение файлов",p);
    return {decision:ok ? "accept" : "decline"};
  };
  if (watch) {
    const {data} = await rpc.request("thread/turns/list", {threadId, limit:1, itemsView:"full"});
    if (data[0]?.status !== "inProgress") return {text:"Активная задача уже завершилась."};
    turnId = data[0].id;
    for (const item of data[0].items) {
      if (item.type === "agentMessage" || Object.hasOwn(toolNames,item.type))
        event(item.status === "inProgress" ? "item/started" : "item/completed",{threadId,turnId,item});
    }
  } else {
    const response = await rpc.request("turn/start",{threadId,input:[{type:"text",text,text_elements:[]}]});
    turnId = response.turn.id;
  }
  if (!turnId) throw new Error("Нет идентификатора задачи.");
  for (const [method,p] of early) event(method,p);
  early.length = 0;
  const interrupt = async () => {
    if (!watch) await rpc.request("turn/interrupt",{threadId,turnId},4000).catch(() => {});
    finished.reject(signal.reason);
  };
  if (signal.aborted) interrupt();
  else signal.addEventListener("abort",interrupt,{once:true});
  try { return await finished.promise; }
  finally { signal.removeEventListener("abort",interrupt); }
}

async function acpTurn(rpc, sessionId, text, signal, report, approve) {
  let answer = "", file;
  const calls = new Map();
  rpc.event = (method,p) => {
    if (method !== "session/update" || p?.sessionId !== sessionId || signal.aborted) return;
    const u = p.update;
    if (u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") {
      answer = (answer + u.content.text).slice(0,8001);
      report("preview",finalText(answer));
    } else if (u?.sessionUpdate === "agent_message_chunk" && !file) {
      if (u.content?.type === "image") file = inlineFile(u.content.data,u.content.mimeType);
      if (u.content?.type === "resource") {
        const resource = u.content.resource;
        if (typeof resource?.text === "string" && resource.text.length <= 2097152)
          file = inlineFile(Buffer.from(resource.text).toString("base64"),"text/plain");
        else file = inlineFile(resource?.blob,resource?.mimeType);
      }
    } else if (["tool_call","tool_call_update"].includes(u?.sessionUpdate)) {
      const id = u.toolCallId;
      if (!calls.has(id)) {
        if (calls.size >= 300) return;
        calls.set(id,label(u.kind));
        report("running",calls.get(id));
      }
      if (["completed","failed"].includes(u.status) && calls.get(id)) {
        report(u.status === "completed" ? "done" : "failed",calls.get(id));
        calls.set(id,null);
      }
    }
  };
  rpc.permission = async (method,p) => {
    if (method !== "session/request_permission") return;
    const option = p.options?.find(o => o.kind === "allow_once");
    if (p.sessionId === sessionId && option && await approve("Действие агента",p.toolCall))
      return {outcome:{outcome:"selected",optionId:option.optionId}};
    return {outcome:{outcome:"cancelled"}};
  };
  const cancel = () => rpc.notify("session/cancel",{sessionId});
  signal.addEventListener("abort",cancel,{once:true});
  try {
    const result = await rpc.request("session/prompt",{sessionId,prompt:[{type:"text",text}]}, 900000);
    if (result.stopReason !== "end_turn") throw new Error("Задача не завершена.");
    return {text:finalText(answer || (file ? "Вложение готово." : "Задача завершена без текстового ответа.")),file};
  } finally { signal.removeEventListener("abort",cancel); }
}
