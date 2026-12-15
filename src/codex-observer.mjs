import { setTimeout as sleep } from "node:timers/promises";
import { initialize } from "../android/transport.mjs";

// A separate stdio server can see persisted turns, but does not own the
// Desktop turn. Never resume it or route phone input to the writer.
export async function connectObserver(rpc, threadId, pause = sleep) {
  await initialize(rpc,"codex");
  const {thread} = await rpc.request("thread/read",{threadId,includeTurns:false});
  if (thread?.id !== threadId) throw new Error("Сессия не совпала.");
  const {id:turnId} = await latestTurn(rpc,threadId);
  return async (text,signal,report,watch) => {
    if (watch !== true || text !== "")
      return {text:"Включён только просмотр. Сообщение не передано агенту."};
    return followTurn({rpc,threadId,turnId,signal,report,pause});
  };
}

export async function latestTurn(rpc,threadId,itemsView="notLoaded") {
  const {data} = await rpc.request("thread/turns/list",{
    threadId,limit:1,sortDirection:"desc",itemsView,
  },4000);
  if (!data?.[0]?.id) throw new Error("Нет задачи для просмотра.");
  return data[0];
}

export async function followTurn({rpc,threadId,turnId,signal,report,pause,after}) {
  let anchor = after;
  for (;;) {
    signal.throwIfAborted();
    const turn = await latestTurn(rpc,threadId);
    signal.throwIfAborted();
    if (turn.id !== turnId) return {text:"В чате сменилась задача. Для просмотра новой подключитесь заново."};
    const {data,nextCursor} = await rpc.request("thread/items/list",{
      threadId,turnId,limit:24,deferOutput:{},
      ...(anchor ? {sortDirection:"asc",cursor:{type:"item",itemId:anchor}} : {sortDirection:"desc"}),
    },4000);
    signal.throwIfAborted();
    if (data.some(entry=>entry.turnId !== turnId)) throw new Error("Задача не совпала.");
    if (after && data.some(e=>e.item?.type === "userMessage"))
      return {text:"В задаче появилось ещё одно сообщение. Проверьте ответ в Codex Desktop."};
    const messages = data.map(e=>e.item).filter(item=>item?.type === "agentMessage" &&
      ["commentary","final_answer"].includes(item.phase) && typeof item.text === "string" && item.text.trim());
    // On entry show just the latest public message. Follow new items using
    // an exclusive anchor, without replaying the conversation or raw tools.
    for (const item of anchor ? messages : messages.slice(0,1)) {
      if (item.phase === "commentary") report("note",item.text);
      if (item.phase === "final_answer")
        return {text:item.text.length <= 8000 ? item.text : item.text.slice(0,7960) + "\n… Полный ответ на ПК."};
    }
    const more = anchor && nextCursor;
    if (data.length) {
      const id = (anchor ? data.at(-1) : data[0]).item.id;
      if (!id || id === anchor) throw new Error("Некорректная позиция в задаче.");
      anchor = id;
    }
    if (more && data.length) continue;
    // Other servers may report "interrupted" before Desktop writes a
    // completion timestamp, even while new commentary is still arriving.
    if (turn.completedAt != null || ["completed","failed"].includes(turn.status))
      return {text:"Задача завершилась без доступного текстового ответа."};
    if (!after && (data.length || !anchor)) report("status","Только просмотр · По сохранённым событиям");
    await pause(3000,undefined,{signal});
  }
}
