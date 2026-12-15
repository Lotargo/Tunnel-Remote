import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { connectHarness, inlineFile } from "../android/harness.mjs";
import { relayOnce } from "../android/relay.mjs";
import { OBSERVE_ONLY } from "../android/transport.mjs";
import { localModel } from "../android/pc.mjs";

const signal = new AbortController().signal;
const session = "demo-session";
const thread = {id:session,status:{type:"idle"}};
const id = "abcd".repeat(8);
function phone() {
  return {
    message:{id,text:"Проверь проект"},updates:[],answers:[],files:[],
    async callTool({name,arguments:args}) {
      const result = obj => ({content:[{type:"text",text:JSON.stringify(obj)}]});
      if (name === "assistant_next") return result(this.message);
      assert.equal(args.id,id);
      if (name === "assistant_progress") this.updates.push(args);
      else if (name === "assistant_file") this.files.push(args);
      else if (name === "assistant_answer") this.answers.push(args);
      else assert.fail(name);
      return result({delivered:true});
    },
  };
}

function fixture(overrides = {}) {
  const calls = [];
  return {
    calls,notify(name,params) { calls.push([name,params]); },
    async request(name,params) {
      calls.push([name,params]);
      if (overrides[name]) return overrides[name](params);
      if (name === "initialize") return {protocolVersion:1,agentCapabilities:{loadSession:true}};
      if (name === "thread/resume" || name === "thread/read") return {thread};
      if (name === "session/load") {
        this.event?.("session/update",{sessionId:session,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"private"}}});
        return {};
      }
      throw new Error(name);
    },
  };
}

test("Android accepts only bounded public events in sequence", () => {
  const code = readFileSync(new URL("../android/assistant/activity.js",import.meta.url),"utf8");
  const valid = runInNewContext(code + "\nvalidUpdate",{setInterval(){}});
  const update = {id,seq:1,kind:"preview",text:"Работаю"};
  assert.equal(valid(update,0),true);
  assert.equal(valid(update,1),false);
  for (const bad of [{seq:-1},{kind:"reasoning"},{kind:"token"},{extra:"field"},{text:" "},{text:"x".repeat(8001)}])
    assert.equal(valid({...update,...bad},0),false);
});

test("Only inline payloads cross the bridge. Android reassembles ordered chunks once", async () => {
  const file = inlineFile(Buffer.alloc(48001,65).toString("base64"),"text/plain");
  assert.equal(inlineFile("file:///private.txt"),undefined);
  assert.equal(inlineFile("YWJj","image/png"),undefined);
  assert.equal(inlineFile(Buffer.alloc(2097153).toString("base64"),"text/plain"),undefined);
  const client = phone();
  await relayOnce(client,async () => ({text:"Документ",file}),signal,"agy");
  assert.deepEqual(client.files.map(f=>f.last),[false,false,true]);
  const code = readFileSync(new URL("../android/assistant/attachment.js",import.meta.url),"utf8");
  const api = runInNewContext(code + "\n({ receiveFile, data:()=>incoming.data })",{atob});
  assert.equal(api.receiveFile(client.files[1]),false);
  for (const part of client.files) assert.equal(api.receiveFile(part),true);
  assert.equal(api.data(),file.data);
  assert.equal(api.receiveFile(client.files.at(-1)),false);
});

test("Errors terminate the request without exposing diagnostics or content", async () => {
  const client = phone();
  assert.equal(await relayOnce(client,async () => { throw new Error("private"); },signal,"agy"),false);
  assert.equal(client.updates.at(-1).kind,"error");
  assert.ok(!JSON.stringify(client).includes("private"));
  assert.equal(client.answers.length,0);
});

test("A busy Codex thread is not steered by a second question", async () => {
  const rpc = fixture({"thread/read": () => ({thread:{id:session,status:{type:"active"}}})});
  const generate = await connectHarness(rpc,"codex",session);
  const result = await generate("Второй вопрос",signal,()=>{});
  assert.match(result.text,/уже идёт работа/);
  assert.ok(!rpc.calls.some(([name]) => name.startsWith("turn/")));
});

test("Codex event stream keeps a single thread and filters private and foreign messages", async () => {
  const client = phone();
  const rpc = fixture({"turn/start": ({input,threadId}) => {
    assert.equal(threadId,session);
    assert.equal(input[0].text,client.message.text);
    // Test notifications delivered before turn/start returns.
    const emit = (method,params) => rpc.event(method,{threadId,turnId:"t",...params});
    emit("item/agentMessage/delta",{threadId:"other",delta:"private"});
    emit("item/agentMessage/delta",{turnId:"old",delta:"private"});
    emit("item/reasoning/textDelta",{delta:"private"});
    emit("item/completed",{item:{type:"agentMessage",phase:"commentary",text:"Начинаю"}});
    emit("item/started",{item:{type:"commandExecution",command:"private"}});
    emit("item/completed",{item:{type:"commandExecution",status:"completed",aggregatedOutput:"private"}});
    emit("item/agentMessage/delta",{itemId:"m",delta:"Всё "});
    emit("item/agentMessage/delta",{itemId:"m",delta:"готово"});
    emit("item/completed",{item:{type:"agentMessage",phase:"final_answer",text:"Всё готово"}});
    emit("turn/completed",{turn:{id:"t",status:"completed"}});
    return {turn:{id:"t"}};
  }});
  const generate = await connectHarness(rpc,"codex",session);
  assert.equal(await relayOnce(client,generate,signal,"codex"),true);
  assert.deepEqual(client.updates.map(u=>u.kind),["status","note","running","done","preview"]);
  assert.deepEqual(client.updates.map(u=>u.seq),[1,2,3,4,5]);
  assert.ok(!JSON.stringify(client).includes("private"));
  assert.deepEqual(client.answers,[{id,text:"Всё готово"}]);
});

test("Observing a live Codex turn does not start or interrupt it", async () => {
  const cancel = new AbortController();
  const rpc = fixture({
    "thread/read": () => ({thread:{id:session,status:{type:"active"}}}),
    "thread/turns/list": () => ({data:[{id:"existing",status:"inProgress",items:[
      {type:"commandExecution",status:"inProgress",command:"private"}]}]}),
  });
  const generate = await connectHarness(rpc,"codex-live",session);
  const started = Promise.withResolvers();
  const task = generate("",cancel.signal,kind => started.resolve(kind),true);
  assert.equal(await started.promise,"running");
  assert.equal(await rpc.permission("item/commandExecution/requestApproval",
    {threadId:session,turnId:"existing"}),OBSERVE_ONLY);
  cancel.abort();
  await assert.rejects(task);
  assert.ok(!rpc.calls.some(([name]) => name.startsWith("turn/")));
});

for (const provider of ["opencode","agy"]) test(provider + " resumes only the selected session and never auto-approves", async () => {
  const client = phone();
  const rpc = fixture({"session/prompt":async ({sessionId}) => {
    const event = data => rpc.event("session/update",{sessionId,update:data});
    event({sessionUpdate:"agent_thought_chunk",content:{type:"text",text:"private"}});
    event({sessionUpdate:"tool_call",kind:"read",toolCallId:"file",rawInput:"private"});
    const result = await rpc.permission("session/request_permission",{sessionId,toolCall:{title:"read"},
      options:[{optionId:"all",kind:"allow_always"},{optionId:"once",kind:"allow_once"}]});
    assert.equal(result.outcome.outcome,"cancelled");
    event({sessionUpdate:"tool_call_update",toolCallId:"file",status:"failed"});
    event({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"Готово"}});
    return {stopReason:"end_turn"};
  }});
  const generate = await connectHarness(rpc,provider,session,process.cwd(),async () => false);
  assert.ok(await relayOnce(client,generate,signal,provider));
  assert.equal(rpc.calls[1][1].sessionId,session);
  assert.ok(!JSON.stringify(client).includes("private"));
  assert.ok(client.updates.some(u=>u.kind === "permission"));
  assert.deepEqual(client.answers,[{id,text:"Готово"}]);
});

test("A withdrawn phone request interrupts only the turn it started", async () => {
  const client = phone();
  const rpc = fixture({"turn/start": () => {
    client.message = null;
    return {turn:{id:"new"}};
  }, "turn/interrupt": () => ({})});
  const generate = await connectHarness(rpc,"codex",session);
  assert.equal(await relayOnce(client,generate,signal,"codex"),false);
  assert.deepEqual(rpc.calls.at(-1),["turn/interrupt",{threadId:session,turnId:"new"}]);
  assert.equal(client.answers.length,0);
});

test("Ollama streams only message content and rejects a truncated stream", async () => {
  const model = "local";
  let tail = '\n{"message":{"content":"вет"},"done":true}';
  const generate = await localModel(model,async url => url.endsWith("tags") ? Response.json({models:[{name:model}]}) :
    new Response('{"message":{"content":"При","thinking":"private"}}\n' + tail));
  const events = [];
  assert.deepEqual(await generate("hi",signal,(_,text)=>events.push(text)),{text:"Привет"});
  assert.deepEqual(events,["При","Привет"]);
  tail = "";
  await assert.rejects(generate("hi",signal,()=>{}));
});
