import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";

// Uses only the dedicated AVD selected by check.mjs. Save a random binary
// through DocumentsUI, then select that same document and send it back.
export async function checkFiles({home,call,send,next,screen,tap}){
  const name="Tunnel"+randomBytes(4).toString("hex")+".bin";
  const path=join(home,name), bytes=randomBytes(98431);
  writeFileSync(path,bytes);
  const click=async pattern=>tap(await screen(pattern,6),pattern);
  const command=command=>send("file",{command});
  const phase=async expected=>{
    for(;;){
      const {transfer:t}=await next("transfer");
      if(t.phase===expected)return t;
      assert.ok(["waiting","progress","checking"].includes(t.phase),t.phase+" instead of "+expected);
    }
  };
  const doc=async re=>{
    for(let i=0;i<5;i++){
      await sleep(600);
      const focused=()=>call("shell","dumpsys","window").split("\n").some(l=>l.includes("mCurrentFocus=")&&l.includes("com.android.documentsui/"));
      if(!focused())continue;
      const xml=call("exec-out","uiautomator","dump","/dev/tty");
      if(!xml.includes('text="Downloads"') || !xml.includes(name))continue;
      const node=xml.match(/<node [^>]+>/g).find(x=>re.test(x)&&x.includes('package="com.android.documentsui"'));
      if(!node || !focused())continue;
      const [x,y,r,b]=node.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/).slice(1).map(Number);
      call("shell","input","tap",String((x+r)>>1),String((y+b)>>1));
      await sleep(1600);
      return;
    }
    throw new Error("Missing Android document picker");
  };
  command({op:"policy",send:true,receive:true,agentSend:true,agentReceive:true,folder:home});
  const {mcp}=await next("filePolicy");
  const agent=new Client({name:"transfer-test",version:"1"});
  const tool=async(op,args={})=>{
    const result=await agent.callTool({name:"transfer_"+op,arguments:args});
    assert.ok(!result.isError);
    return JSON.parse(result.content[0].text);
  };
  try{
    await agent.connect(new StdioClientTransport({...mcp,env:{...process.env,...mcp.env}}));
    command({op:"send",path});
    await phase("cancelled");
    console.log("Default denial retained the session");
    await click(/^Файлы$/);
    await click(/^Приём$/);
    await click(/^Отправка$/);
    const large=join(home,"cancel.bin");
    writeFileSync(large,randomBytes(4*1024*1024));
    command({op:"send",path:large});
    await phase("waiting");
    await click(/^Принять файл$/);
    const first=await phase("progress");
    command({op:"cancel",id:first.id});
    await phase("cancelled");
    await screen(/Передача отклонена или отменена/);
    console.log("In-flight cancellation retained the session");
    await tool("send",{name});
    await phase("waiting");
    await click(/^Принять файл$/);
    const sent=await phase("complete");
    assert.equal(sent.bytes,bytes.length);
    await click(/^Сохранить файл$/);
    await doc(/resource-id="android:id\/button1"|text="SAVE"|text="Save"/);
    await screen(/Файл сохранён/);
    await click(/^Выбрать файл$/);
    await doc(new RegExp('text="'+name+'"'));
    await click(/^Отправить файл$/);
    const offer=await phase("offer");
    assert.equal(offer.name,name);
    assert.equal((await tool("status")).id,offer.id);
    await tool("accept",{id:offer.id,name:"returned.bin"});
    const got=await phase("complete");
    assert.equal(got.sha256,sent.sha256);
    assert.ok(readFileSync(join(home,"returned.bin")).equals(bytes));
    await screen(/Доставлен на ПК/);
    console.log("MCP -> Android -> MCP, verified",bytes.length,sent.sha256);
    await click(/^Отключить ПК$/);
    await next("closed");
  }finally{await agent.close()}
}
