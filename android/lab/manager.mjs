import {setTimeout as sleep} from "node:timers/promises";
import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {readFileSync,writeFileSync,mkdirSync} from "node:fs";
import {join} from "node:path";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";

export async function checkManager({home,call,send,next,screen,tap}){
  const name="TRDir"+randomBytes(3).toString("hex");
  const remote="/sdcard/Documents/"+name;
  const local=join(home,"shared");
  mkdirSync(join(local,"folder","empty"),{recursive:true});
  const data=randomBytes(150125);
  writeFileSync(join(local,"folder","binary.bin"),data);
  writeFileSync(join(local,"tiny.txt"),"Test");
  call("shell","mkdir",remote);
  call("shell","am","broadcast","-a","android.intent.action.MEDIA_SCANNER_SCAN_FILE","-d","file://"+remote);
  const click=async pattern=>tap(await screen(pattern,5),pattern);
  console.log("Manager root",name);
  await click(/^Файлы$/);
  await click(/^Файловый менеджер$/);
  await click(/^Выбрать папку$/);
  console.log("Picker open");
  const focused=()=>call("shell","dumpsys","window").split("\n").some(l=>l.includes("mCurrentFocus=")&&l.includes("com.android.documentsui/"));
  const doc=async(label,check=()=>true)=>{
    await sleep(700);
    assert.ok(focused());
    const xml=call("exec-out","uiautomator","dump","/dev/tty");
    const nodes=xml.match(/<node [^>]+>/g).filter(x=>x.includes('package="com.android.documentsui"'));
    if(!check(nodes))return false;
    const node=nodes.find(x=>x.includes('text="'+label+'"'));
    assert.ok(node && focused(),"Missing picker item "+label);
    const [x,y,r,b]=node.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/).slice(1).map(Number);
    call("shell","input","tap",String((x+r)>>1),String((y+b)>>1));
    return true;
  };
  const named=n=>n.includes('text="'+name+'"');
  await doc("Documents",nodes=>!nodes.some(named));
  await doc(name);
  assert.ok(await doc("USE THIS FOLDER",nodes=>nodes.some(n=>named(n)&&n.includes("breadcrumb_text"))));
  assert.ok(await doc("ALLOW",nodes=>nodes.some(n=>n.includes(name))));
  await sleep(1000);
  await screen(/^Папка пуста$/);
  const rights=["read","write","rename","delete"];
  send("manager",{command:{op:"share",folder:local,peer:rights,agent:rights},request:1});
  await next("managerEvent");
  await next("managerEvent");
  const {mcp}=await next("managerResult");
  const agent=new Client({name:"manager-test",version:"1"});
  const tool=async(op,args={})=>{
    const result=await agent.callTool({name:"manager_"+op,arguments:args});
    assert.ok(!result.isError,result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const side="remote";
  const copy=async args=>{
    const {ids}=await tool("copy",args);
    for(let i=0;i<400;i++){
      await sleep(250);
      const {jobs}=await tool("queue");
      const batch=jobs.filter(j=>ids.includes(j.id));
      for(const j of batch)assert.ok(!["failed","cancelled"].includes(j.phase),JSON.stringify(j));
      if(batch.length===ids.length && batch.every(j=>j.phase==="complete"))return;
    }
    assert.fail("Queue timed out");
  };
  try{
    await agent.connect(new StdioClientTransport({...mcp,env:{...process.env,...mcp.env}}));
    assert.ok((await agent.callTool({name:"manager_list",arguments:{side}})).isError);
    console.log("Default denial verified");
    await click(/^Доступ к папке телефона$/);
    const labels=/^(Чтение|Запись|Переименование|Удаление)$/;
    const choices=(await screen(labels)).filter(n=>labels.test(n[1]));
    assert.equal(choices.length,8);
    for(const n of choices){tap([n],labels);await sleep(150)}
    await click(/^Доступ к папке телефона$/);
    assert.deepEqual((await tool("list",{side})).entries,[]);
    await tool("mkdir",{side,path:"temporary"});
    await tool("rename",{side,path:"temporary",name:"renamed"});
    await tool("delete",{side,path:"renamed",confirm:true});
    console.log("MCP directory operations verified");
    await click(/^ПК$/);
    await click(/^tiny\.txt$/);
    await click(/^На телефон · 1$/);
    await screen(/Копирование завершено/);
    assert.equal(Buffer.from((await tool("read",{side,path:"tiny.txt"})).data,"base64").toString(),"Test");
    console.log("Android initiated copy verified");
    await copy({side:"local",paths:["folder","tiny.txt"]});
    assert.ok((await tool("list",{side,path:"folder"})).entries.some(e=>e.dir&&e.name==="empty"));
    mkdirSync(join(local,"back"));
    await copy({side,paths:["folder"],destination:"back"});
    assert.ok(readFileSync(join(local,"back","folder","binary.bin")).equals(data));
    console.log("MCP folder round trip verified",data.length);
    call("shell","input","swipe","360","350","360","1170","350");
    await click(/^Телефон$/);
    await screen(/^tiny\.txt$/);
    await click(/^Закрыть$/);
    await click(/^Отключить ПК$/);
    await next("closed");
  }finally{await agent.close()}
}
