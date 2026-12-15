import test from "node:test";
import assert from "node:assert/strict";
import { connectQueue } from "../src/codex-queue.mjs";

const signal = new AbortController().signal;
const requestId = "a".repeat(32);
const text = "Одинаковый текст";

function mock(options={}) {
  const calls = [], events = [];
  let saved, turns = 0;
  const rpc = {
    notify(method) { assert.equal(method,"initialized"); },
    async request(method,params) {
      calls.push(method);
      if (method === "initialize") {
        assert.equal(params.capabilities.experimentalApi,true);
        return {};
      }
      assert.equal(params.threadId,"selected");
      switch (method) {
        case "thread/read": return {thread:{id:options.thread || "selected"}};
        case "thread/queue/list": return {data:options.busy ? [{}] : saved && !options.removed ? [saved] : []};
        case "thread/queue/add": {
          assert.deepEqual(params.input,[{type:"text",text,text_elements:[]}]);
          assert.ok(params.clientUserMessageId);
          assert.ok(!saved);
          saved = {...params,id:"server-id"};
          if (options.timeout) throw new Error("Uncertain write");
          return {queuedSubmission:options.mismatch ? {...saved,clientUserMessageId:"different"} : saved};
        }
        case "thread/turns/list": {
          const own = ++turns > 1 && !options.removed;
          const clientId = own ? saved.clientUserMessageId : "someone-else";
          return {data:[{id:own ? "mine" : "other",status:"completed",items:[
            {type:"userMessage",clientId,id:"start",content:[{type:"text",text}]},
          ]}]};
        }
        case "thread/items/list":
          assert.equal(params.turnId,"mine");
          assert.equal(params.sortDirection,"asc");
          assert.deepEqual(params.cursor,{type:"item",itemId:"start"});
          return {data:[
            {turnId:"mine",item:options.steered ? {type:"userMessage",id:"next"} :
              {type:"agentMessage",phase:"commentary",text:"public",id:"note"}},
            {turnId:"mine",item:{type:"agentMessage",phase:"final_answer",text:"answer",id:"reply"}},
          ]};
        default: assert.fail(method);
      }
    },
  };
  return {rpc,calls,events,report:(...args)=>events.push(args)};
}
const immediate = async()=>{};

test("Desktop queue only returns the answer following the exact client message ID",async()=>{
  const {rpc,calls,events,report} = mock();
  const send = await connectQueue(rpc,"selected",immediate);
  assert.deepEqual(await send(text,signal,report,false,requestId),{text:"answer"});
  assert.deepEqual(events.map(([kind])=>kind),["status","status","note"]);
  assert.deepEqual(events.at(-1),["note","public"]);
  assert.equal(calls.filter(m=>m==="thread/items/list").length,1);
  assert.ok(!calls.some(m=>/resume|start|interrupt/.test(m)));
});

test("Closed or incorrect destination and occupied queue never receive input",async()=>{
  await assert.rejects(connectQueue(mock({thread:"wrong"}).rpc,"selected"),/недоступна/);
  const {rpc,calls} = mock({busy:true});
  const send = await connectQueue(rpc,"selected",immediate);
  assert.match((await send(text,signal,assert.fail,false,requestId)).text,/не отправлен/);
  assert.ok(!calls.includes("thread/queue/add"));
});

test("Timeout and wrong queue receipt are not retried, even on a repeated Android request",async()=>{
  for (const opts of [{timeout:true},{mismatch:true}]) {
    const {rpc,calls} = mock(opts);
    const send = await connectQueue(rpc,"selected",immediate);
    assert.match((await send(text,signal,assert.fail,false,requestId)).text,/Нет подтверждения/);
    assert.match((await send(text,signal,assert.fail,false,requestId)).text,/уже обработан/);
    assert.equal(calls.filter(m=>m==="thread/queue/add").length,1);
  }
});

test("Queue cancellation never interrupts the writer or deletes queued messages",async()=>{
  const controller = new AbortController();
  const {rpc,calls,report} = mock();
  const send = await connectQueue(rpc,"selected",async()=>controller.abort());
  await assert.rejects(send(text,controller.signal,report,false,requestId),{name:"AbortError"});
  assert.ok(!calls.some(m=>/interrupt|delete|resume|start/.test(m)));
});

test("Lost correlation and additional user input never forward an unrelated answer",async()=>{
  for (const opts of [{removed:true},{steered:true}]) {
    const {rpc,events,report} = mock(opts);
    const send = await connectQueue(rpc,"selected",immediate);
    const result = await send(text,signal,report,false,requestId);
    assert.match(result.text,/Проверьте/);
    assert.ok(events.every(([kind])=>kind==="status"));
  }
});
