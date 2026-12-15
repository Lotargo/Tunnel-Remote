import { setTimeout as sleep } from "node:timers/promises";

// One phone request at a time. Never relay raw protocol frames, tool inputs or stderr.
export async function relayOnce(client, generate, signal, provider) {
  const call = async (name,args) => {
    const reply = await client.callTool({name,arguments:args}, undefined, {timeout:6000, signal});
    if (reply.isError) throw new Error("Запрос отклонён.");
    return JSON.parse(reply.content[0].text);
  };
  const poll = () => call("assistant_next",{provider});
  const message = await poll();
  if (!message) return false;
  const {id,text,watch} = message;
  if (!/^[0-9a-f]{32}$/.test(id) || typeof text !== "string" || text.length > 8000 ||
      (watch !== undefined ? watch !== true || provider !== "codex-live" || text !== "" : !text.trim()))
    throw new Error("Некорректный запрос.");
  const cancel = new AbortController();
  const local = AbortSignal.any([signal,cancel.signal]);
  const queue = [];
  let seq = 0, finished = false, answer, failed = false, task;
  const send = async (kind,text) => call("assistant_progress",{id,seq:++seq,kind,text});
  const report = (kind,value) => {
    if (local.aborted || finished || typeof value !== "string" || !value.trim()) return;
    if (kind === "preview" && queue.at(-1)?.kind === kind) queue.pop();
    if (queue.length >= 30) queue.shift();
    queue.push({kind,text:value.slice(0,kind === "preview" ? 8000 : 500)});
  };
  try {
    await send("status",watch ? "Подключаюсь к задаче" : "Запрос получен на ПК");
    if ((await poll())?.id !== id) return false;
    local.throwIfAborted();
    task = Promise.resolve().then(() => generate(text,local,report,watch,id)).then(value => {
      answer = value;
    }, () => { failed = true; }).finally(() => { finished = true; });
    let checkedAt = Date.now();
    while (!finished || queue.length) {
      if (Date.now() - checkedAt >= 1200) {
        if ((await poll())?.id !== id) return false;
        checkedAt = Date.now();
      }
      const event = queue.shift();
      if (event) await send(event.kind,event.text);
      else await sleep(120, undefined, {signal:local});
    }
    if ((await poll())?.id !== id) return false;
    if (failed || !answer?.text?.trim()) {
      await send("error","Задача прервана или агент не ответил. Проверьте сессию на ПК.");
      return false;
    }
    if (answer.file) {
      const {type,data} = answer.file;
      await send("status","Передаю вложение");
      for (let offset=0; offset<data.length; offset+=32000) {
        await call("assistant_file",{id,type,index:offset/32000,data:data.slice(offset,offset+32000),last:offset+32000 >= data.length});
      }
    }
    try { await call("assistant_answer",{id,text:answer.text,...(answer.suggestion ? {suggestion:answer.suggestion} : {})}); }
    catch (error) {
      if (error.code !== -32602 || !answer.suggestion) throw error;
      await call("assistant_answer",{id,text:answer.text});
    }
    return true;
  } catch (error) {
    // A phone can withdraw the request while an update is in flight.
    if (error.code === -32602 && (await poll())?.id !== id) return false;
    throw error;
  } finally {
    cancel.abort();
    if (task && !finished) {
      const completed = await Promise.race([task.then(() => true), sleep(5000,false,{ref:false})]);
      if (!completed) throw new Error("Агент не подтвердил прерывание. Проверьте задачу на ПК.");
    }
  }
}
