import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { PhoneBridge, phoneTransport } from "../src/phone-bridge.mjs";
import { listSessions } from "../src/phone-sessions.mjs";
import { connectObserver } from "../src/codex-observer.mjs";
import { connectHarness } from "../android/harness.mjs";

const cwd = process.cwd();
const signal = new AbortController().signal;
const item = (id,name,status = "notLoaded") => ({id,name,cwd,status:{type:status},preview:"private contents",updatedAt:1700000000});
function mockRpc(respond) {
  return {
    close(){},notify(){},
    async request(method,params) {
      if (method === "initialize") return {protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{list:{}}}};
      return respond(method,params);
    },
  };
}

test("Codex merges live and saved lists with no history, prioritizes active threads and never resumes for discovery", async () => {
  const calls = [];
  const start = () => mockRpc((method,params) => {
    calls.push(method);
    switch (method) {
      case "thread/loaded/list": return {data:["idle","active","gone"]};
      case "thread/read":
        assert.equal(params.includeTurns,false);
        return {thread:item(params.threadId,"Loaded",params.threadId)};
      case "thread/list":
        assert.equal(params.currentAccountOnly,true);
        return params.cursor ? {data:[item("saved","Demo\nFolder")]} :
          {data:[item("idle","Duplicate"),item("../bad","bad")],nextCursor:"next"};
      default: throw new Error(method);
    }
  });
  const result = await listSessions("codex",null,signal,start);
  assert.deepEqual(result.rows.map(r=>r.mode),["active","loaded","saved"]);
  assert.equal(result.rows[2].title,"Demo Folder");
  assert.ok(!JSON.stringify(result.rows).includes("private contents"));
  assert.equal(result.sessions.get(result.rows[0].token).provider,"codex-live");
  assert.ok(!calls.includes("thread/resume"));
});

test("Closed shared sessions are not resumed silently", async () => {
  const calls = [];
  const rpc = mockRpc(method=>{
    calls.push(method);
    return {thread:item("gone","Closed")};
  });
  await assert.rejects(connectHarness(rpc,"codex-live","gone",cwd,undefined,{requireLoaded:true}),/не открыта/);
  assert.deepEqual(calls,["thread/read"]);
});

test("Saved sessions remain labeled when Codex proxy is unavailable",async () => {
  const start = provider => {
    if (provider === "codex-live") throw new Error("offline");
    return mockRpc(()=>({data:[item("one","Demo")]}));
  };
  const result = await listSessions("codex",null,signal,start);
  assert.equal(result.rows[0].mode,"saved");
  assert.match(result.info,/недоступен/);
});

test("ACP uses the selected project, handles repeated cursors, keeps session ID local and rotates tokens",async () => {
  const start = (provider,dir) => mockRpc((method,params) => {
    assert.equal(provider,"opencode");
    assert.equal(dir,cwd);
    assert.equal(method,"session/list");
    assert.equal(params.cwd,cwd);
    return {sessions:[{sessionId:"session_one",title:"Test",cwd,updatedAt:"2026-01-02T03:04:05Z"}],nextCursor:"same"};
  });
  const a = await listSessions("opencode",cwd,signal,start);
  const b = await listSessions("opencode",cwd,signal,start);
  assert.equal(a.rows.length,1);
  assert.equal(a.rows[0].updated,Date.parse("2026-01-02T03:04:05Z"));
  assert.notEqual(a.rows[0].token,b.rows[0].token);
  assert.ok(!JSON.stringify(a.rows).includes("session_one"));
});

function fixture(list) {
  const events = [];
  const session = {controller:new AbortController(),emit(state,payload){events.push({state,...payload});}};
  const bridge = new PhoneBridge(session,()=>assert.fail("Unexpected CLI start"),list);
  return {bridge,session,events};
}
test("Bridge requires a verified phone, ignores stale scans, and rejects stale selections",async () => {
  const pending = Promise.withResolvers();
  const {bridge,events} = fixture(async provider => {
    if (provider === "agy") await pending.promise;
    return {rows:[],sessions:new Map(),info:provider};
  });
  bridge.handle({action:"sessions",provider:"agy",revision:1});
  assert.equal(bridge.scan,undefined);
  bridge.ready = true;
  const first = bridge.refresh({provider:"agy",revision:2});
  await bridge.refresh({provider:"codex",revision:3});
  pending.resolve();
  await first;
  assert.deepEqual(events.map(e=>e.revision),[3]);
  bridge.handle({action:"bridge",token:"not-listed"});
  assert.equal(events.at(-1).state,"bridgeError");
});

test("Observer and queue require the selected saved Codex chat and check the full expected ID", () => {
  const {bridge,events} = fixture();
  bridge.ready = true;
  for (const provider of ["opencode","agy","codex-live","codex"]) {
    bridge.entries.set("choice",{provider,id:"other-12345678"});
    for (const action of ["observe","queue"])
      bridge.handle({action,token:"choice",expectedThreadId:provider === "codex" ? "target-12345678" : undefined});
    assert.equal(bridge.busy,undefined);
  }
  assert.deepEqual(events.map(e=>e.state),Array(8).fill("bridgeError"));
});

function observerRpc(items, turn = ()=>"task") {
  return mockRpc((method,params)=>{
    assert.equal(params.threadId,"selected");
    switch (method) {
      case "thread/read": return {thread:{id:"selected"}};
      case "thread/turns/list":
        assert.equal(params.itemsView,"notLoaded");
        return {data:[{id:turn(),status:"interrupted",completedAt:null}]};
      case "thread/items/list":
        assert.equal(params.turnId,"task");
        return items(params);
      default: assert.fail("Observer made unexpected call: " + method);
    }
  });
}
const message = (id,text,phase="commentary",type="agentMessage") =>
  ({turnId:"task",item:{id,text,phase,type}});

test("Observer follows only public Desktop messages across pages despite an unfinished interrupted status",async () => {
  const notes = [];
  let pauses = 0;
  const rpc = observerRpc(({cursor,sortDirection})=>{
    if (!cursor) {
      assert.equal(sortDirection,"desc");
      return {data:[message("4","private","commentary","reasoning"),message("3","latest"),
        message("2","older"),message("1","prompt","commentary","userMessage")],nextCursor:"old"};
    }
    assert.equal(sortDirection,"asc");
    if (cursor.itemId === "4") return {data:[message("5","update"),message("6","hidden",null)],nextCursor:"more"};
    assert.deepEqual(cursor,{type:"item",itemId:"6"});
    return {data:[message("7","secret","commentary","commandExecution"),message("8","answer","final_answer")]};
  });
  const watch = await connectObserver(rpc,"selected",async()=>{assert.equal(++pauses,1);});
  const result = await watch("",signal,(kind,value)=>{ if (kind === "note") notes.push(value); },true);
  assert.deepEqual(notes,["latest","update"]);
  assert.deepEqual(result,{text:"answer"});
  assert.equal(pauses,1);
});

test("Observer refuses phone input and never switches to a new turn",async () => {
  let turn = "task";
  const watch = await connectObserver(observerRpc(()=>assert.fail("Unexpected item read"),()=>turn),"selected");
  assert.match((await watch("prompt",signal,assert.fail,false)).text,/не передано/);
  assert.match((await watch("prompt",signal,assert.fail,true)).text,/не передано/);
  turn = "next";
  assert.match((await watch("",signal,assert.fail,true)).text,/сменилась/);
});

test("Observer stops locally on cancel and rejects cross-turn data before publishing",async () => {
  const ctrl = new AbortController();
  const watch = await connectObserver(observerRpc(()=>({data:[]})),"selected",async()=>ctrl.abort());
  await assert.rejects(watch("",ctrl.signal,()=>{},true),{name:"AbortError"});
  const mixed = await connectObserver(observerRpc(()=>({data:[{...message("1","secret"),turnId:"other"}]})),"selected");
  await assert.rejects(mixed("",signal,assert.fail,true),/не совпала/);
});

test("Approval is scoped to one request and discarded on session close",async () => {
  const {bridge,session,events} = fixture();
  bridge.ready = true;
  const answer = bridge.confirm("Action",{title:"fixture"},signal);
  const token = events[0].token;
  bridge.handle({action:"decision",token,allow:true});
  assert.equal(await answer,true);
  const next = bridge.confirm("Again",{title:"fixture"},signal);
  bridge.handle({action:"decision",token,allow:true});
  session.controller.abort();
  assert.equal(await next,false);
});

test("Embedded MCP transport accepts fragmented replies, rejects inbound calls",async () => {
  const peer = Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
  const transport = phoneTransport(peer);
  let count = 0, closed = false;
  transport.onmessage = () => count++;
  transport.onclose = () => { closed = true; };
  await transport.start();
  peer.stdout.write('{"jsonrpc":"2.0",');
  peer.stdout.write('"id":1,"result":{}}\n');
  peer.stdout.write('{"jsonrpc":"2.0","id":2,"method":"sessions","params":{}}\n');
  assert.equal(count,1);
  assert.ok(closed);
});
