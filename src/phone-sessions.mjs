import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { initialize, startTransport } from "../android/transport.mjs";

const limit = 400;
const clean = value => typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}]/gu," ").trim().slice(0,160) : "";

function option(provider, data) {
  const id = provider.startsWith("codex") ? data.id : data.sessionId;
  if (typeof id !== "string" || !/^[\w.-]{1,160}$/.test(id) || id === "." || id === ".." ||
      data.canAcceptDirectInput === false || data.status?.type === "systemError") return;
  const cwd = data.cwd;
  if (typeof cwd !== "string" || !isAbsolute(cwd) || cwd.length > 1024 || /[\p{Cc}\p{Cf}]/u.test(cwd)) return;
  const title = clean(data.name) || clean(data.title) || "Без названия";
  const updated = typeof data.updatedAt === "number" ? data.updatedAt * 1000 : Date.parse(data.updatedAt);
  return { id, provider, cwd, display: {
    token: randomUUID(), title, folder:cwd, shortId:id.slice(-8),
    updated:Number.isSafeInteger(updated) && updated > 0 && updated < 253402300800000 ? updated : 0,
    mode:provider !== "codex-live" ? "saved" : data.status?.type === "active" ? "active" : "loaded",
  } };
}

async function pages(rpc, method, params, signal) {
  const result = [], visited = new Set();
  let cursor;
  do {
    signal.throwIfAborted();
    const page = await rpc.request(method, {...params,...(cursor ? {cursor} : {})},15000);
    const rows = method === "session/list" ? page.sessions : page.data;
    if (!Array.isArray(rows)) throw new Error("Неизвестный формат списка.");
    result.push(...rows.slice(0,limit-result.length));
    cursor = page.nextCursor;
    if (!rows.length || visited.has(cursor) || visited.size >= 15) break;
    visited.add(cursor);
  } while (cursor && result.length < limit);
  return result;
}

async function discover(provider, folder, signal, start) {
  signal.throwIfAborted();
  const rpc = start(provider, folder || homedir());
  signal.addEventListener("abort",rpc.close,{once:true});
  try {
    const caps = await initialize(rpc,provider);
    let records;
    if (provider === "codex-live") {
      const ids = await pages(rpc,"thread/loaded/list",{limit:100},signal);
      records = [];
      for (let i=0; i<ids.length; i+=6) {
        signal.throwIfAborted();
        const batch = await Promise.all(ids.slice(i,i+6).map(async threadId => {
          const info = await rpc.request("thread/read",{threadId,includeTurns:false},8000).catch(()=>null);
          if (info?.thread?.id === threadId && ["idle","active"].includes(info.thread.status?.type)) return info.thread;
        }));
        records.push(...batch.filter(Boolean));
      }
    } else if (provider === "codex") {
      records = await pages(rpc,"thread/list",{archived:false,limit:80,sortKey:"updated_at",
        currentAccountOnly:true,useStateDbOnly:true},signal);
    } else {
      if (!caps?.sessionCapabilities?.list || !caps?.loadSession) throw new Error("Нет поддержки списка ACP.");
      records = await pages(rpc,"session/list",folder ? {cwd:folder} : {},signal);
    }
    return records.map(data=>option(provider,data)).filter(Boolean);
  } finally {
    signal.removeEventListener("abort",rpc.close);
    rpc.close();
  }
}

// Only local metadata crosses the stdio boundary to WPF. A fresh token replaces
// the actual session id for every scan, including refreshes of the same provider.
export async function listSessions(provider,folder,signal,start = startTransport) {
  const sources = provider === "codex" ? ["codex-live","codex"] : [provider];
  const results = await Promise.allSettled(sources.map(p=>discover(p,folder,signal,start)));
  signal.throwIfAborted();
  if (results.every(r=>r.status === "rejected")) throw new Error("Список недоступен.");
  const sessions = new Map(), ids = new Set();
  const rank = {active:0,loaded:1,saved:2};
  for (const result of results) {
    if (result.status !== "fulfilled") continue;
    for (const entry of result.value) {
      if (ids.has(entry.id)) continue;
      ids.add(entry.id);
      sessions.set(entry.display.token,entry);
    }
  }
  const rows = Array.from(sessions.values(),v=>v.display)
    .sort((a,b)=>rank[a.mode]-rank[b.mode] || b.updated-a.updated);
  const info = provider === "codex" && results[0].status === "rejected" ?
    "Общий сервер недоступен. Показаны сохранённые чаты." :
    provider === "codex" && results[1].status === "rejected" ? "Доступны только открытые чаты." :
    provider !== "codex" ? "ACP показывает сохранённые сессии без статуса окна." :
    "Открытые сессии общего сервера показаны первыми.";
  return {sessions,rows,info};
}
