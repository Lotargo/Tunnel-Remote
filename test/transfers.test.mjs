import test from "node:test";
import assert from "node:assert/strict";
import {randomBytes,randomUUID} from "node:crypto";
import {mkdtemp,writeFile,readFile,rm,link,readdir,truncate} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Transfers,block,filename,maxFile} from "../src/transfers.mjs";
import {fileRequest,publishFiles} from "../src/transfer-agent.mjs";

const normal={send:true,receive:true};
async function setup(t){
  const dir=await mkdtemp(join(tmpdir(),"transfer-"));
  const control=new AbortController();
  const events=[],packets=[];
  const files=new Transfers(m=>packets.push(m),e=>events.push(e),control.signal);
  t.after(async()=>{
    control.abort();
    await files.chain;
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  });
  const path=join(dir,"input.bin"), target=join(dir,"out.bin");
  const offer={op:"offer",id:randomUUID(),size:3,name:"test.txt",agent:false};
  const accept={op:"accept",id:offer.id,path:target};
  return {files,control,dir,path,target,events,packets,offer,accept};
}

test("No file transfer until local approval, no unwanted paths or oversized files",async t=>{
  const {files,path,offer,events,packets}=await setup(t);
  await writeFile(path,"local");
  await assert.rejects(files.action({op:"send",path}));
  await files.receive(offer);
  assert.equal(packets.pop().op,"cancel");
  await files.configure({receive:true});
  await assert.rejects(files.action({op:"send",path}));
  for(const name of ["../file","dir\\data","LPT3.txt","aux","file:stream","CON .txt","a\u202eb","bar.","x\0","…/a","a "])
    assert.equal(filename.safeParse(name).success,false,name);
  await files.receive({...offer,size:maxFile+1});
  assert.equal(events.length,0);
  await files.configure(normal);
  await truncate(path,maxFile+1);
  await assert.rejects(files.action({op:"send",path}));
});

test("Incoming transfer requires explicit approval, preserves existing destinations even on a race",async t=>{
  const {files,offer,accept,target,dir}=await setup(t);
  await files.configure(normal);
  await files.receive(offer);
  assert.deepEqual(await readdir(dir),[]);
  await assert.rejects(files.action({...accept,id:randomUUID()}));
  await files.action(accept);
  await files.receive({id:offer.id,op:"data",offset:0,data:"YWJj"});
  await writeFile(target,"keep",{flag:"wx"});
  await files.receive({id:offer.id,op:"end",sha256:"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"});
  assert.equal(files.last.phase,"failed");
  assert.equal(await readFile(target,"utf8"),"keep");
  assert.deepEqual(await readdir(dir),["out.bin"]);
});

test("Cancel, corruption, disconnect and revocation remove pending bytes and preserve new transfers",async t=>{
  const {files,offer,accept,dir,control}=await setup(t);
  for(const kind of ["corrupt","wrong-offset","remote","local","revoke","disconnect"]){
    await files.configure(normal);
    const id=randomUUID();
    await files.receive({...offer,id});
    await files.action({...accept,id});
    await files.receive({op:"data",offset:kind==="wrong-offset"?1:0,id,data:"YWJj"});
    if(kind==="corrupt")await files.receive({op:"end",id,sha256:"0".repeat(64)});
    if(kind==="remote")await files.receive({op:"cancel",id});
    if(kind==="local")await files.action({op:"cancel",id});
    if(kind==="revoke")await files.configure({});
    if(kind==="disconnect"){control.abort();await files.chain}
    assert.deepEqual(await readdir(dir),[]);
    assert.equal(files.current,undefined);
    assert.equal(files.last?.phase??"cancelled",["corrupt","wrong-offset"].includes(kind)?"failed":"cancelled");
  }
});

test("Agent capability is independent, confined to flat files and revoked on disconnect",async t=>{
  const {files,control,path,dir,offer}=await setup(t);
  await writeFile(path,randomBytes(13));
  const key=await publishFiles(files,control.signal);
  const call=(op,args={})=>fileRequest({op,...args},key);
  await assert.rejects(call("status"));
  await files.configure({...normal,agentReceive:true,folder:dir});
  await assert.rejects(call("send",{name:"input.bin"}));
  await files.receive(offer);
  assert.equal((await call("status")).id,offer.id);
  await assert.rejects(call("accept",{id:offer.id,name:"../test.bin"}));
  await call("accept",{id:offer.id,name:"received.dat"});
  await call("cancel",{id:offer.id});
  await files.configure({...normal,agentSend:true,folder:dir});
  await link(path,join(dir,"alias"));
  await assert.rejects(call("send",{name:"alias"}));
  await rm(join(dir,"alias"));
  const started=await call("send",{name:"input.bin"});
  assert.equal(started.agent,true);
  await call("cancel",{id:started.id});
  control.abort();
  await assert.rejects(call("status"));
});

test("Binary round trips include empty files, chunk boundaries and progress",async t=>{
  const a=await setup(t),b=await setup(t);
  for(const n of [0,1,block,block+1,2*1024*1024+1]){
    const bytes=randomBytes(n);
    await writeFile(a.path,bytes);
    await a.files.configure(normal);
    await b.files.configure(normal);
    const {id}=await a.files.action({op:"send",path:a.path});
    await b.files.receive(a.packets.shift());
    await b.files.action({op:"accept",id,path:b.target});
    for(let i=0;b.packets.length;i++){
      assert.ok(i<100);
      await a.files.receive(b.packets.shift());
      if(a.packets.length)await b.files.receive(a.packets.shift());
    }
    assert.equal(a.files.last.phase,"complete");
    assert.equal(a.files.last.sha256,b.files.last.sha256);
    assert.equal(a.files.last.bytes,n);
    assert.ok(bytes.equals(await readFile(b.target)));
    assert.ok(b.events.some(e=>e.id===id && e.phase==="progress"));
    await rm(b.target);
  }
});
