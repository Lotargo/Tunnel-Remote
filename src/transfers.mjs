import {createHash, randomUUID} from "node:crypto";
import {link, lstat, open, realpath, unlink} from "node:fs/promises";
import {basename, dirname, isAbsolute, join, resolve} from "node:path";
import {z} from "zod";

// One half-duplex stream per verified pair. Paths never appear on the wire.
export const maxFile = 256 * 1024 * 1024;
export const block = 30720;
export const filename = z.string().min(1).max(180).refine(name =>
  name.isWellFormed() && name === name.trim() && !/[. ]$/.test(name) &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>:"/\\|?*]/u.test(name) &&
  !/^(?:con|nul|prn|aux|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$) *(?:\.|$)/i.test(name));
const id = z.uuid();
const size = z.number().int().min(0).max(maxFile);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const packet = z.discriminatedUnion("op",[
  z.strictObject({op:z.literal("offer"),id,name:filename,size,agent:z.boolean()}),
  z.strictObject({op:z.literal("data"),id,offset:size,data:z.string().min(4).max(block*4/3)}),
  z.strictObject({op:z.literal("ack"),id,offset:size}),
  z.strictObject({op:z.literal("end"),id,sha256:digest}),
  z.strictObject({op:z.literal("done"),id,sha256:digest}),
  z.strictObject({op:z.literal("cancel"),id}),
]);
const path=z.string().min(1).max(2048).refine(isAbsolute);
export const fileAction=z.discriminatedUnion("op",[
  z.strictObject({op:z.literal("policy"),send:z.boolean(),receive:z.boolean(),
    agentSend:z.boolean(),agentReceive:z.boolean(),folder:path.optional()}),
  z.strictObject({op:z.literal("send"),path}),
  z.strictObject({op:z.literal("accept"),id,path}),
  z.strictObject({op:z.literal("cancel"),id}),
]);
export const agentAction=z.discriminatedUnion("op",[
  z.strictObject({op:z.literal("status")}),
  z.strictObject({op:z.literal("send"),name:filename}),
  z.strictObject({op:z.literal("accept"),id,name:filename}),
  z.strictObject({op:z.literal("cancel"),id}),
]);
function check(ok){if(!ok)throw new Error("Transfer unavailable");}
async function folderAt(path){
  const dir=await realpath(path);
  check(resolve(path)===dir && (await lstat(dir)).isDirectory());
  return dir;
}
export class Transfers {
  policy={};
  chain=Promise.resolve();
  constructor(send,report,signal){
    this.send=send;
    this.report=report;
    this.signal=signal;
    signal.addEventListener("abort",()=>this.serial(()=>this.finish("cancelled",false)),{once:true});
  }
  serial(fn){
    const pending=this.chain.then(fn);
    this.chain=pending.catch(()=>{});
    return pending;
  }
  view(t=this.current,phase=t?.phase ?? "idle"){
    if(!t)return {phase};
    return {phase,id:t.id,name:t.name,size:t.size,bytes:t.offset,direction:t.direction,
      agent:t.agent,remoteAgent:t.remoteAgent,sha256:t.sha256};
  }
  show(phase){
    const t=this.current;
    this.signal.throwIfAborted();
    t.phase=phase;
    clearTimeout(t.timer);
    t.timer=setTimeout(()=>this.serial(()=>this.current===t && this.finish("expired")),120000);
    t.timer.unref();
    if(phase==="progress" && Date.now()-t.tick<100 && t.offset!==t.size)return;
    t.tick=Date.now();
    this.report(this.view());
  }
  async finish(phase,notify=true){
    const t=this.current;
    if(!t)return;
    this.current=undefined;
    clearTimeout(t.timer);
    if(notify&&!this.signal.aborted)this.send({op:"cancel",id:t.id});
    if(t.handle)await t.handle.close().catch(()=>{});
    if(t.temp)await unlink(t.temp).catch(()=>{});
    this.last=this.view(t,phase);
    if(!this.signal.aborted)this.report(this.last);
  }
  configure(options){
    return this.serial(async()=>{
      this.signal.throwIfAborted();
      this.policy={};
      await this.finish("cancelled");
      const {send,receive,agentSend,agentReceive}=options;
      const folder=agentSend||agentReceive ? await folderAt(options.folder) : undefined;
      this.policy={send,receive,agentSend,agentReceive,folder};
      this.last=null;
      return this.policy;
    });
  }
  action(input,agent=false){
    return this.serial(async()=>{
      this.signal.throwIfAborted();
      const p=this.policy, t=this.current;
      const a=agent ? agentAction.parse(input) : fileAction.parse(input);
      if(agent){
        check(p.folder && (p.agentSend||p.agentReceive));
        const visible=x=>x && (x.direction==="receive"?p.agentReceive:p.agentSend&&x.agent);
        if(a.op==="status"){
          const item=t?this.view():this.last;
          return visible(item)?item:{phase:t?"busy":"idle"};
        }
        if(a.op==="cancel")check(t && visible(t) && t.agent);
        else {
          check(a.op==="send"?p.agentSend:p.agentReceive);
          check(await folderAt(p.folder)===p.folder);
          a.path=join(p.folder,a.name);
        }
      }
      if(a.op==="send"){
        check(p.send&&!t);
        const name=filename.parse(basename(a.path));
        const stat=await lstat(a.path);
        check(stat.isFile() && stat.nlink===1 && stat.size<=maxFile);
        const handle=await open(a.path,"r");
        try{
          const opened=await handle.stat();
          check(opened.isFile() && opened.ino===stat.ino && opened.dev===stat.dev && opened.nlink===1);
          this.signal.throwIfAborted();
          this.current={id:randomUUID(),name,size:stat.size,offset:0,direction:"send",handle,agent,hash:createHash("sha256")};
          const {id}=this.current;
          this.show("waiting");
          this.send({op:"offer",id,name,size:stat.size,agent});
        }catch(e){await handle.close();this.current=undefined;throw e}
      }else{
        check(t && a.id===t.id);
        if(a.op==="cancel"){await this.finish("cancelled");return this.last}
        check(a.op==="accept"&&p.receive&&t.phase==="offer");
        filename.parse(basename(a.path));
        const dir=await folderAt(dirname(a.path));
        const target=join(dir,basename(a.path));
        await lstat(target).then(()=>check(false),e=>check(e.code==="ENOENT"));
        const temp=join(dir,".tunnel-"+randomUUID()+".part");
        t.handle=await open(temp,"wx",0o600);
        Object.assign(t,{temp,target,agent,hash:createHash("sha256")});
        this.show("progress");
        this.send({op:"ack",id:t.id,offset:0});
      }
      return this.view();
    });
  }
  receive(raw){
    return this.serial(async()=>{
      if(this.signal.aborted)return;
      const t=this.current;
      try{
        const m=packet.parse(raw);
        if(m.op==="offer"){
          if(t||!this.policy.receive)return this.send({op:"cancel",id:m.id});
          this.current={id:m.id,name:m.name,size:m.size,offset:0,direction:"receive",remoteAgent:m.agent};
          return this.show("offer");
        }
        if(!t || t.id!==m.id)return;
        if(m.op==="cancel")return this.finish("cancelled",false);
        if(t.direction==="send"){
          if(m.op==="done"){
            check(t.phase==="checking" && t.sha256===m.sha256);
            return this.finish("complete",false);
          }
          check(m.op==="ack" && t.offset===m.offset && t.phase!=="checking");
          if(t.offset===t.size){
            t.sha256=t.hash.digest("hex");
            this.show("checking");
            this.send({op:"end",id:t.id,sha256:t.sha256});
          }else{
            const bytes=Buffer.alloc(Math.min(t.size-t.offset,block));
            check((await t.handle.read(bytes)).bytesRead===bytes.length);
            t.hash.update(bytes);
            const offset=t.offset;
            t.offset+=bytes.length;
            this.show("progress");
            this.send({op:"data",id:t.id,offset,data:bytes.toString("base64")});
          }
        }else{
          check(t.phase==="progress");
          if(m.op==="data"){
            const bytes=Buffer.from(m.data,"base64");
            check(m.offset===t.offset && bytes.length===Math.min(block,t.size-t.offset) &&
              bytes.length>0 && bytes.toString("base64")===m.data);
            check((await t.handle.write(bytes)).bytesWritten===bytes.length);
            t.hash.update(bytes);
            t.offset+=bytes.length;
            this.show("progress");
            this.send({op:"ack",id:t.id,offset:t.offset});
          }else{
            check(m.op==="end" && t.offset===t.size && t.hash.digest("hex")===m.sha256);
            await t.handle.close();
            this.signal.throwIfAborted();
            // Atomic create-if-absent. Never replace a file or publish a partial download.
            await link(t.temp,t.target);
            t.sha256=m.sha256;
            this.send({op:"done",id:t.id,sha256:m.sha256});
            await this.finish("complete",false);
          }
        }
      }catch{
        if(t && t.id===raw?.id)await this.finish("failed");
        else if(id.safeParse(raw?.id).success)this.send({op:"cancel",id:raw.id});
      }
    });
  }
}
