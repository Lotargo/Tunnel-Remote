// Shared by the Windows panel, MCP adapter and Android WebView. Neither end
// receives a native path from its peer. Only the local picker sets the root.
export const chunkSize = 24576;
export const pageSize = 24;
export const maximum = 256 * 1024 * 1024;
const rights = {list:"read",stat:"read",read:"read",mkdir:"write",begin:"write",
  append:"write",commit:"write",discard:"write",rename:"rename",delete:"delete"};
export function check(value, message="Недопустимый запрос") {
  if (!value) throw new Error(message);
}
export function validLeaf(s) {
  return typeof s==="string" && s.length>0 && s.length<=180 && s.trim()===s &&
    !/[. ]$|^\.tunnel-|[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>:"/\\|?*]/iu.test(s) &&
    !/^(?:con|nul|prn|aux|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$) *(?:\.|$)/i.test(s);
}
export function relativePath(path, root=false) {
  if (root && path==="") return path;
  check(typeof path==="string" && path.length<=1024 && path.split("/").length<=32 &&
    path.split("/").every(validLeaf),"Проверьте относительный путь и имя");
  return path;
}
const join=(dir,name)=>relativePath(dir ? dir+"/"+name : name);
const leaf=path=>path.split("/").at(-1);
const number=(n,max=maximum)=>Number.isSafeInteger(n) && n>=0 && n<=max;
const digest=h=>typeof h==="string" && /^[a-f0-9]{64}$/.test(h);
const randomId=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,"0")).join("");
const validId=id=>typeof id==="string" && /^[a-f0-9]{32}$/.test(id);
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const errors={
  denied:"Нет разрешения на это действие",missing:"Файл или папка недоступны",
  exists:"Имя занято. Перезапись запрещена",large:"Файл больше 256 МиБ или размер неизвестен",
  invalid:"Недопустимое имя или ссылка",changed:"Файл изменился или контрольная сумма не совпала",
  notEmpty:"Можно удалить только пустую папку",io:"Не удалось выполнить операцию",
  closed:"Соединение прервано",timeout:"Нет ответа от второго устройства"
};
export function errorText(error){
  return Object.hasOwn(errors,error?.message)?errors[error.message]:"Проверьте права, имя и доступность папки";
}
function validate(q){
  check(q && typeof q.kind==="string" && Object.hasOwn(rights,q.kind));
  relativePath(q.path,q.kind==="list");
  if(q.kind==="list")check(number(q.start,1000000));
  if(q.kind==="rename")check(validLeaf(q.name));
  if(["begin","append","commit","discard"].includes(q.kind))check(digest(q.hash)&&number(q.size));
  if(["read","append"].includes(q.kind))check(number(q.offset));
  if(q.kind==="append")check(typeof q.data==="string" && q.data.length<=chunkSize*4/3 &&
    q.data.length%4===0 && /^[a-z0-9+/]+={0,2}$/i.test(q.data));
}
const active=job=>["queued","scanning","running","paused"].includes(job.phase);
export class FileManager {
  pending=new Map();
  jobs=[];
  grants={peer:[],agent:[]};
  revision=0;
  processing=0;
  constructor({store,send,report=()=>{}}){
    this.store=store;
    this.send=send;
    this.report=report;
  }
  close(){
    this.closed=true;
    this.configure([],[]);
  }
  configure(peer,agent){
    this.revision++;
    for(const cancel of this.pending.values())cancel({error:"closed"});
    this.pending.clear();
    this.grants={peer:[...peer],agent:[...agent]};
    for(const job of this.jobs)if(active(job))job.phase="cancelled";
    this.jobs=[];
    this.update();
  }
  async local(q,who){
    validate(q);
    const rule=rights[q.kind];
    if(who!=="owner"){
      if(who!=="agent")check(this.grants.peer.includes(rule),"denied");
      if(who!=="peer")check(this.grants.agent.includes(rule),"denied");
    }
    const rev=this.revision;
    const verify=()=>check(!this.closed && rev===this.revision,"closed");
    const value=await this.store(q,who,verify);
    verify();
    return value;
  }
  async incoming(m){
    if(this.closed || !validId(m?.key))return;
    if(m.reply===true){
      this.pending.get(m.key)?.(m);
      return;
    }
    const reply={op:"fm",key:m.key,reply:true};
    if(this.processing>=8)return this.send({...reply,error:"denied"});
    this.processing++;
    try{
      reply.value=await this.local(m.request,m.agent===true?"peerAgent":"peer");
    }catch(e){reply.error=Object.hasOwn(errors,e.message)?e.message:"io"}
    finally{this.processing--}
    if(!this.closed)this.send(reply);
  }
  async call(side,q,agent){
    check(!this.closed,"closed");
    check(side==="local" || side==="remote");
    validate(q);
    if(side==="local")return this.local(q,agent?"agent":"owner");
    if(agent)check(this.grants.agent.includes(rights[q.kind]),"denied");
    check(this.pending.size<12,"denied");
    const key=randomId(),rev=this.revision;
    let timer;
    try{
      const answer=await new Promise((resolve,reject)=>{
        timer=setTimeout(()=>reject(new Error("timeout")),90000);
        this.pending.set(key,resolve);
        this.send({op:"fm",key,request:q,agent});
      });
      check(!this.closed && rev===this.revision,"closed");
      if(answer.error)throw new Error(Object.hasOwn(errors,answer.error)?answer.error:"io");
      return answer.value;
    }finally{clearTimeout(timer);this.pending.delete(key)}
  }
  async list(side,path,start=0,agent=false){
    const page=await this.call(side,{kind:"list",path,start},agent);
    check(Array.isArray(page.entries) && page.entries.length<=pageSize);
    const entries=page.entries.map(({name,dir,size,modified})=>{
      check(validLeaf(name) && typeof dir==="boolean" && Number.isSafeInteger(size) && Number.isSafeInteger(modified));
      return {name,dir,size,modified};
    });
    return {path,start,entries,next:page.more && entries.length?start+entries.length:null};
  }
  async action(a,agent=false){
    check(!this.closed,"closed");
    const {op,side,path="",start=0}=a;
    if(op==="list")return this.list(side,path,start,agent);
    if(["mkdir","rename","delete"].includes(op)){
      if(op==="delete")check(a.confirm===true,"denied");
      await this.call(side,{kind:op,path,...(op==="rename"?{name:a.name}:{})},agent);
      return {ok:true};
    }
    if(op==="read" && agent){
      const offset=a.offset??0;
      const {data}=await this.call(side,{kind:"read",path,offset},true);
      check(typeof data==="string" && data.length<=chunkSize*4/3);
      return {data,offset,encoding:"base64",bytes:atob(data).length};
    }
    if(op==="queue")return this.snapshot(agent);
    if(op==="copy"){
      check(["local","remote"].includes(side) && Array.isArray(a.paths) && a.paths.length && a.paths.length<=100);
      const destination=relativePath(a.destination??"",true);
      const paths=[...new Set(a.paths.map(p=>relativePath(p)))];
      check(this.jobs.filter(active).length+paths.length<=100);
      const added=paths.map(source=>({
        id:randomId(),side,source,destination,agent,phase:"queued",bytes:0,size:0,files:0,resumed:0,
        revision:this.revision
      }));
      this.jobs.push(...added);
      this.jobs=this.jobs.filter(j=>active(j)).concat(this.jobs.filter(j=>!active(j)).slice(0,30));
      this.update();
      void this.run();
      return {ids:added.map(j=>j.id)};
    }
    const job=this.jobs.find(j=>j.id===a.id && (!agent||j.agent));
    check(job && active(job),"missing");
    if(op==="cancel")job.phase="cancelled";
    else if(op==="pause" && job.phase!=="paused"){
      job.previous=job.phase;
      job.phase="paused";
    }else if(op==="resume" && job.phase==="paused"){
      job.phase=job.previous;
      job.tick=Date.now();
      job.baseline=job.bytes;
      void this.run();
    }else throw new Error("invalid");
    this.update();
    return {ok:true};
  }
  snapshot(agent=false){
    return {jobs:this.jobs.filter(j=>!agent||j.agent).map(j=>{
      const {id,side,source,destination,phase,bytes,size,files,resumed,error,current}=j;
      const speed=phase==="running"?Math.round((bytes-j.baseline)*1000/Math.max(1,Date.now()-j.tick)):0;
      return {id,side,source,destination,phase,bytes,size,files,resumed,error,current,agent:j.agent,
        speed,eta:speed>0?Math.ceil((size-bytes)/speed):null};
    })};
  }
  update(lazy=false){
    if(this.closed || (lazy && Date.now()-this.updated<150))return;
    this.updated=Date.now();
    this.report(this.snapshot());
  }
  async run(){
    if(this.running)return;
    this.running=true;
    try{
      for(;;){
        const j=this.jobs.find(item=>item.phase==="queued");
        if(!j)return;
        try{
          await this.copy(j);
          await this.guard(j);
          j.phase="complete";
        }catch(e){
          if(j.phase!=="cancelled"){j.phase="failed";j.error=errorText(e)}
        }
        this.update();
      }
    }finally{this.running=false}
  }
  async guard(j){
    while(j.phase==="paused" && !this.closed)await sleep(100);
    check(!this.closed && j.revision===this.revision && active(j),"closed");
  }
  async copy(j){
    const dest=j.side==="local"?"remote":"local";
    j.phase="scanning";
    this.update();
    const items=[];
    const scan=async path=>{
      await this.guard(j);
      const to=join(j.destination,path.slice(j.source.lastIndexOf("/")+1));
      const info=await this.call(j.side,{kind:"stat",path},j.agent);
      check(items.length<10000 && typeof info.dir==="boolean","large");
      if(!info.dir){
        check(number(info.size) && digest(info.hash),"large");
        j.size+=info.size;
      }
      items.push({path,to,dir:info.dir,size:info.size,hash:info.hash});
      if(info.dir){
        let start=0;
        do{
          await this.guard(j);
          const page=await this.list(j.side,path,start,j.agent);
          for(const row of page.entries)await scan(join(path,row.name));
          start=page.next;
        }while(start!==null);
      }
    };
    await scan(j.source);
    await this.guard(j);
    j.phase="running";
    j.tick=Date.now();
    j.baseline=0;
    for(const item of items){
      await this.guard(j);
      const {path,to,dir,size,hash}=item;
      j.current=path;
      this.update();
      if(dir){
        await this.call(dest,{kind:"mkdir",path:to},j.agent);
        continue;
      }
      const target={path:to,size,hash};
      const state=await this.call(dest,{kind:"begin",...target},j.agent);
      check(number(state.offset,size),"changed");
      let offset=state.offset;
      j.resumed+=offset;
      j.bytes+=offset;
      j.baseline+=offset;
      try{
        while(offset<size){
          await this.guard(j);
          const {data}=await this.call(j.side,{kind:"read",path,offset},j.agent);
          check(typeof data==="string" && atob(data).length===Math.min(chunkSize,size-offset),"changed");
          await this.guard(j);
          const result=await this.call(dest,{kind:"append",...target,offset,data},j.agent);
          check(result.offset===offset+atob(data).length,"changed");
          j.bytes+=result.offset-offset;
          offset=result.offset;
          this.update(true);
        }
        await this.guard(j);
        if(!state.complete)await this.call(dest,{kind:"commit",...target},j.agent);
        j.files++;
      }catch(e){
        if(!this.closed && j.revision===this.revision && j.phase==="cancelled")
          await this.call(dest,{kind:"discard",...target},j.agent).catch(()=>{});
        throw e;
      }
    }
  }
}
