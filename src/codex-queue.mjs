import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { initialize } from "../android/transport.mjs";
import { followTurn, latestTurn } from "./codex-observer.mjs";

// The Desktop owner decides when to drain the queue. Never resume, start,
// interrupt or edit a turn from the second app-server.
export async function connectQueue(rpc,threadId,pause = sleep) {
  await initialize(rpc,"codex",{experimentalApi:true});
  const {thread} = await rpc.request("thread/read",{threadId,includeTurns:false});
  if (thread?.id !== threadId || thread.archived || thread.canAcceptDirectInput === false)
    throw new Error("Сессия недоступна.");
  const queue = async () => {
    const {data} = await rpc.request("thread/queue/list",{threadId,limit:1},4000);
    if (!Array.isArray(data)) throw new Error("Очередь недоступна.");
    return data;
  };
  await queue();
  const attempted = new Set();
  return async (text,signal,report,watch,requestId) => {
    if (watch || !/^[0-9a-f]{32}$/.test(requestId) || typeof text !== "string" ||
        !text.trim() || text.length > 8000) throw new Error("Некорректное сообщение.");
    signal.throwIfAborted();
    if (attempted.has(requestId)) return {text:"Запрос уже обработан. Проверьте очередь на ПК."};
    attempted.add(requestId);
    if ((await queue()).length) return {text:"В очереди уже есть сообщение. Новый текст не отправлен."};
    signal.throwIfAborted();
    const clientUserMessageId = randomUUID();
    try {
      const {queuedSubmission:entry} = await rpc.request("thread/queue/add",{
        threadId,clientUserMessageId,input:[{type:"text",text,text_elements:[]}],
      },4000);
      if (!entry?.id || entry.clientUserMessageId !== clientUserMessageId || entry.input?.[0]?.text !== text)
        throw new Error("Неверное подтверждение.");
    } catch {
      signal.throwIfAborted();
      return {text:"Нет подтверждения записи. Перед повтором проверьте очередь в Codex Desktop."};
    }
    signal.throwIfAborted();
    report("status","В очереди Codex · Жду начала задачи");
    try {
      // Neither matching text nor the newest answer identifies our request.
      // Only a persisted user item with our client ID can open the return path.
      for (let misses=0; misses<3;) {
        const turn = await latestTurn(rpc,threadId,"summary");
        signal.throwIfAborted();
        const own = turn.items.find(i=>i.type === "userMessage" && i.clientId === clientUserMessageId);
        if (own?.id) {
          report("status","Codex принял сообщение · Жду ответа");
          return await followTurn({rpc,threadId,turnId:turn.id,after:own.id,signal,report,pause});
        }
        const pending = await queue();
        signal.throwIfAborted();
        if (!pending.some(entry=>entry.clientUserMessageId === clientUserMessageId)) misses++;
        else misses = 0;
        await pause(3000,undefined,{signal});
      }
    } catch {
      signal.throwIfAborted();
    }
    return {text:"Сообщение добавлено в очередь. Не удалось связать ответ с запросом. Проверьте чат на ПК."};
  };
}
