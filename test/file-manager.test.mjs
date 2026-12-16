import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, mkdir, writeFile, readFile, readdir, rm, link, symlink} from "node:fs/promises";
import {randomBytes} from "node:crypto";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {setTimeout as wait} from "node:timers/promises";
import {FileManager,chunkSize} from "../src/file-manager.mjs";
import {desktopStore} from "../src/manager-storage.mjs";
import {publishFiles,fileRequest} from "../src/transfer-agent.mjs";

const full=["read","write","rename","delete"];
const newPair=async(left,right)=>{
  const a=new FileManager({store:await desktopStore(left),send:m=>setTimeout(()=>b.incoming(m),1)});
  const b=new FileManager({store:await desktopStore(right),send:m=>setTimeout(()=>a.incoming(m),1)});
  return {a,b,close(){a.close();b.close()}};
};
async function setup(t){
  const root=await mkdtemp(join(tmpdir(),"tunnel-manager-"));
  const left=join(root,"left"),right=join(root,"right");
  await mkdir(left);await mkdir(right);
  const pair=await newPair(left,right);
  t.after(async()=>{pair.close();await wait(30);await rm(root,{force:true,recursive:true,maxRetries:4})});
  return {root,left,right,...pair};
}
async function until(fn){
  for(let i=0;i<500;i++){if(fn())return;await wait(10)}
  assert.fail("Timed out");
}
const copy=(a,paths,side="local")=>a.action({op:"copy",paths,side});
test("Manager keeps peer and MCP grants independent; names and links cannot escape the root",async t=>{
  const {a,b,root,right}=await setup(t);
  const list=()=>a.action({op:"list",side:"remote"});
  await assert.rejects(list(),/denied/);
  b.configure(["read"],[]);
  await writeFile(join(right,"readme"),"hello");
  assert.equal((await list()).entries[0].name,"readme");
  await assert.rejects(a.action({op:"list",side:"remote"},true));
  a.configure([],full);
  await assert.rejects(a.action({op:"list",side:"remote"},true));
  await assert.rejects(a.action({op:"delete",side:"remote",path:"readme",confirm:true}));
  await assert.rejects(a.action({op:"mkdir",side:"remote",path:"dir"}));
  b.configure(full,full);
  await symlink(root,join(right,"outside"),process.platform==="win32"?"junction":"dir");
  await link(join(right,"readme"),join(root,"alias"));
  for(const path of ["..","dir/../x","C:/test","outside/left",".tunnel-stage","nul","readme"]){
    await assert.rejects(a.action({op:"list",side:"remote",path}));
  }
  assert.equal((await list()).entries.length,0);
  await assert.rejects(a.action({op:"read",side:"remote",path:"readme"},true));
});
test("Folder queue copies nested, empty and Unicode entries, paginates and never replaces an existing file",async t=>{
  const {a,b,left,right}=await setup(t);
  b.configure(full,[]);
  await mkdir(join(left,"Папка","вложенная"),{recursive:true});
  await writeFile(join(left,"Папка","тест 🙂.bin"),randomBytes(65535));
  await writeFile(join(left,"empty"),"");
  await copy(a,["Папка","empty"]);
  await until(()=>a.jobs.every(j=>j.phase==="complete"||j.phase==="failed"));
  assert.deepEqual(a.jobs.map(j=>j.phase),["complete","complete"]);
  assert.deepEqual(await readdir(join(right,"Папка","вложенная")),[]);
  assert.ok((await readFile(join(left,"Папка","тест 🙂.bin"))).equals(await readFile(join(right,"Папка","тест 🙂.bin"))));
  await writeFile(join(left,"empty"),"must not replace");
  await copy(a,["empty"]);
  await until(()=>a.jobs[0].phase==="failed");
  assert.equal((await readFile(join(right,"empty"))).length,0);
  for(let i=0;i<30;i++)await writeFile(join(right,"p"+i),"x");
  const list=await a.list("remote","");
  assert.equal(list.next,24);
  assert.equal((await a.list("remote","",list.next)).entries.length,8);
});
test("Manual pause, new pair and verified restart use the persisted offset; cancellation discards partials",async t=>{
  const {a,b,left,right,close}=await setup(t);
  b.configure(full,[]);
  const source=randomBytes(chunkSize*40+321);
  await writeFile(join(right,"archive.bin"),source);
  await copy(a,["archive.bin"],"remote");
  await until(()=>a.jobs[0].bytes>=chunkSize*2);
  const j=a.jobs[0];
  await a.action({op:"pause",id:j.id});
  await wait(50);
  const frozen=j.bytes;
  await wait(50);
  assert.equal(j.bytes,frozen);
  await a.action({op:"resume",id:j.id});
  await until(()=>j.bytes>frozen);
  close();
  await wait(50);
  const fresh=await newPair(left,right);
  t.after(()=>fresh.close());
  await assert.rejects(fresh.a.list("remote",""));
  fresh.b.configure(full,[]);
  await copy(fresh.a,["archive.bin"],"remote");
  await until(()=>fresh.a.jobs[0].phase==="complete");
  assert.ok(fresh.a.jobs[0].resumed>=frozen);
  assert.ok(source.equals(await readFile(join(left,"archive.bin"))));
  await writeFile(join(left,"cancel.bin"),source);
  await copy(fresh.a,["cancel.bin"]);
  await until(()=>fresh.a.jobs[0].bytes>0);
  await fresh.a.action({op:"cancel",id:fresh.a.jobs[0].id});
  await until(()=>!fresh.a.running);
  assert.deepEqual(await readdir(right),["archive.bin"]);
});
test("Revoking a folder stops pending mutations and rejects stale replies",async t=>{
  const {a,b,left,right}=await setup(t);
  a.configure([],full);
  await writeFile(join(left,"keep.txt"),"original");
  const pending=a.action({op:"delete",side:"local",path:"keep.txt",confirm:true},true);
  a.configure([],[]);
  await assert.rejects(pending,/closed/);
  assert.equal(await readFile(join(left,"keep.txt"),"utf8"),"original");
  b.configure(full,full);
  const old=a.list("remote","");
  a.configure([],[]);
  await assert.rejects(old,/closed/);
  assert.deepEqual(await readdir(right),[]);
});
test("Agent controls cannot interrupt user jobs and a paused queue can be resumed",async t=>{
  const {a,b,left,right}=await setup(t);
  a.configure([],full);
  b.configure(full,full);
  await writeFile(join(left,"personal.bin"),randomBytes(65536));
  await writeFile(join(left,"agent.bin"),randomBytes(65536));
  const owner=await copy(a,["personal.bin"]);
  const agent=await a.action({op:"copy",side:"local",paths:["agent.bin"]},true);
  await assert.rejects(a.action({op:"cancel",id:owner.ids[0]},true));
  const id=agent.ids[0];
  await a.action({op:"pause",id},true);
  await until(()=>!a.running);
  assert.deepEqual(await readdir(right),["personal.bin"]);
  assert.deepEqual(a.snapshot(true).jobs.map(j=>j.phase),["paused"]);
  await a.action({op:"resume",id},true);
  await until(()=>!a.running);
  assert.deepEqual(await readdir(right),["agent.bin","personal.bin"]);
});
test("MCP directory operations are scoped, deletion needs confirmation and revocation ends access",async t=>{
  const {a,b,left}=await setup(t);
  const ctrl=new AbortController();
  t.after(()=>ctrl.abort());
  const key=await publishFiles(a,ctrl.signal);
  const cmd=(op,path,params={})=>fileRequest({op,path,side:"remote",...params},key);
  b.configure(full,full);a.configure([],full);
  await cmd("mkdir","work");
  await cmd("rename","work",{name:"renamed"});
  await assert.rejects(cmd("delete","renamed"));
  await cmd("delete","renamed",{confirm:true});
  await writeFile(join(left,"hello"),"hello");
  await fileRequest({op:"copy",paths:["hello"],side:"local"},key);
  await until(()=>a.jobs[0].phase==="complete");
  assert.equal((await cmd("read","hello")).data,"aGVsbG8=");
  ctrl.abort();
  await assert.rejects(cmd("list",""));
});
