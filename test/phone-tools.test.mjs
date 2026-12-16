import test from "node:test";
import assert from "node:assert/strict";
import { readFile,mkdtemp,rm,readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { deviceArgs,publishDevice,requestDevice } from "../src/phone-tools.mjs";

test("Android actions and parameters are bounded on both sides",async()=>{
  const js = await readFile(new URL("../android/assistant/device.js",import.meta.url),"utf8");
  const valid = runInNewContext(js+"\ndeviceArgs");
  for (const args of [{action:"apps"},{action:"battery"},{action:"apps",value:"Clock"},
    {action:"controls",value:"dev.tunnelremote.lists"},{action:"back",value:"dev.tunnelremote.lists"},
    {action:"tap",value:"dev.tunnelremote.lists/add"},{action:"scroll",value:"dev.tunnelremote.lists/up"},
    {action:"type",value:"dev.tunnelremote.lists/item Купить чай"},
    {action:"open",value:"com.android.deskclock"},{action:"screen"},{action:"notifications"}]) {
    assert.ok(valid(args));
    assert.deepEqual(deviceArgs(args),args);
  }
  for (const args of [{action:"shell"},{action:"battery",value:"raw"},{action:"open",value:"https://example.test"},
    {action:"open"},{action:"apps",value:"x\n"},{action:"apps",value:"x".repeat(181)},
    {action:"chooseAuto",value:"dev.tunnelremote.lists"},{action:"sealAccess"},
    {action:"controls",value:"dev.tunnelremote.lists",auto:true},{action:"battery",approved:true},
    {action:"controls"},{action:"tap",value:"com.example.app/0,100"},
    {action:"scroll",value:"com.example.app/left"},{action:"type",value:"com.example.app/item "},
    {action:"type",value:"com.example.app/item a\u202eb"},{action:"type",value:"com.example.app/item a\u2028b"},
    {action:"tap",value:"com.example.app/item text"},{action:"back",value:"com.example.app/up"},
    {action:"notifications",all:true},{action:"screen",value:"clipboard"}]) {
    assert.equal(valid(args),false);
    assert.throws(()=>deviceArgs(args));
  }
});

test("Automatic access is chosen locally before pairing and can only be revoked after pairing",async()=>{
  const js = await readFile(new URL("../android/assistant/assistant.js",import.meta.url),"utf8");
  const elements = {}, events = [];
  const $ = id=>elements[id]??={};
  const context = {$,ticket:{},pairAction:{},Phone:{sealAccess:v=>events.push(v),revokeAuto:()=>events.push("off")},
    native:v=>events.push(v),back(){},update(){},notice(){},connection:{code:"123456",dc:{readyState:"open",send(){}}}};
  const api = runInNewContext(js.slice(js.indexOf("function renderAuto"),js.indexOf("function disconnect"))+
    js.slice(js.indexOf("function routeName("),js.indexOf('$("send").onclick'))+"\n({verify,receive})",context);
  api.verify(context.connection);
  $("chooseAuto").onclick();
  assert.deepEqual(events,[]);
  $("allowDevice").checked=true;
  $("allowDevice").onchange();
  $("chooseAuto").onclick();
  api.receive("auto","dev.tunnelremote.lists");
  context.pairAction.onclick();
  assert.deepEqual(events,["chooseAuto",true]);
  $("stopAuto").onclick();
  api.receive("auto","dev.tunnelremote.lists");
  $("chooseAuto").onclick();
  assert.equal(context.connection.auto,"");
  assert.deepEqual(events,["chooseAuto",true,"off"]);
  assert.equal(context.connection.device,true);
});

test("A cancelled Android approval and stale replies cannot publish data to another connection",async()=>{
  const replies = [], requests = [], c = {};
  const code = await readFile(new URL("../android/assistant/device.js",import.meta.url),"utf8");
  const context = {connection:c,crypto,setTimeout,clearTimeout,notice(){},
    Phone:{review(id){requests.push(id);},cancelReview(){}},reply:(_,data)=>replies.push(data)};
  const api = runInNewContext(code+"\n({beginDevice,deviceReply,cancelDevice})",context);
  const ask = () => api.beginDevice(c,1,{action:"screen"},v=>v);
  const answer = (token,status) => api.deviceReply(JSON.stringify({token,status,text:"sensitive"}));
  ask();
  api.cancelDevice();
  ask();
  answer(requests[0],"approved");
  answer(requests[1],"denied");
  answer(requests[1],"approved");
  assert.equal(JSON.stringify(replies),'[{"status":"cancelled"},{"status":"denied"}]');
});

test("The Android tool is absent and direct invocation fails without this pairing's opt-in",async()=>{
  const js = await readFile(new URL("../android/assistant/assistant.js",import.meta.url),"utf8");
  const device = await readFile(new URL("../android/assistant/device.js",import.meta.url),"utf8");
  const context = {connection:{approved:true},providers:{codex:"Codex"},progressTool:{name:"assistant_progress"},fileTool:{name:"assistant_file"}};
  const rpc = runInNewContext(device+"\n"+js.slice(js.indexOf("const tools = ["),js.lastIndexOf("update();"))+"\nrpc",context);
  const call = (method,params)=>rpc({jsonrpc:"2.0",method,id:1,params});
  const request = {name:"android_request",arguments:{action:"battery"}};
  assert.equal(call("tools/list").result.tools.length,4);
  assert.ok(call("tools/call",request).error);
  context.connection.device=true;
  assert.equal(call("tools/list").result.tools.at(-1).name,"android_request");
  assert.ok(call("tools/call",{...request,arguments:{action:"shell"}}).error);
  context.connection = {approved:true};
  assert.equal(call("tools/list").result.tools.length,4);
});

test("Local Android pipe is session scoped, single flight and removed on abort",async t=>{
  const dir = await mkdtemp(join(tmpdir(),"phone-tools-"));
  const old = {...process.env};
  process.env.TUNNEL_REMOTE_DATA_DIR = dir;
  process.env.CODEX_THREAD_ID = "selected";
  delete process.env.TR_PHONE_SCOPE;
  const cancel = new AbortController();
  const ready = Promise.withResolvers(), arrived = Promise.withResolvers(), answer = Promise.withResolvers();
  let calls = 0;
  const client = {
    async callTool({name,arguments:args},_,{signal}) {
      assert.equal(name,"android_request");
      assert.deepEqual(args,{action:"battery"});
      calls++;
      if (calls===1) {
        arrived.resolve();
        await answer.promise;
      }
      signal.throwIfAborted();
      return {content:[{type:"text",text:JSON.stringify(calls===2 ?
        {status:"denied",text:"sensitive"} : {status:"approved",text:"phone data"})}]};
    },
  };
  const running = publishDevice(client,"selected",cancel.signal,ready.resolve);
  t.after(async()=>{
    cancel.abort();
    await running;
    for (const key of ["TUNNEL_REMOTE_DATA_DIR","CODEX_THREAD_ID","TR_PHONE_SCOPE"])
      if (old[key]===undefined) delete process.env[key]; else process.env[key]=old[key];
    await rm(dir,{recursive:true,force:true});
  });
  const scope = await Promise.race([ready.promise,running]);
  const ask = () => requestDevice({action:"battery"});
  process.env.CODEX_THREAD_ID = "other";
  await assert.rejects(ask());
  assert.equal(calls,0);
  process.env.CODEX_THREAD_ID = "selected";
  const first = ask();
  await arrived.promise;
  assert.equal((await ask()).status,"busy");
  answer.resolve();
  assert.equal((await first).text,"phone data");
  assert.equal(calls,1);
  await assert.rejects(ask());
  delete process.env.CODEX_THREAD_ID;
  process.env.TR_PHONE_SCOPE = scope;
  assert.equal((await ask()).status,"approved");
  assert.ok(!(await readFile(join(dir,"android.pair-session"),"utf8")).includes("phone data"));
  cancel.abort();
  await running;
  assert.deepEqual(await readdir(dir),[]);
  await assert.rejects(ask());
});
