import {createHash} from "node:crypto";
import {createReadStream} from "node:fs";
import {lstat,realpath,readdir,mkdir,rename,unlink,rmdir,open,link} from "node:fs/promises";
import {join,resolve,dirname} from "node:path";
import {check,validLeaf,relativePath,chunkSize,pageSize,maximum} from "./file-manager.mjs";

async function exact(path,dir){
  const stat=await lstat(path);
  check(!stat.isSymbolicLink() && (dir?stat.isDirectory():stat.isDirectory()||stat.isFile()&&stat.nlink===1),"invalid");
  check(await realpath(path)===path,"invalid");
  return stat;
}
async function exists(path){
  try{return await exact(path,false)}catch(e){if(e.code!=="ENOENT")throw e}
}
async function checksum(path){
  const h=createHash("sha256");
  let size=0;
  for await(const data of createReadStream(path)){
    size+=data.length;
    check(size<=maximum,"large");
    h.update(data);
  }
  return h.digest("hex");
}

export async function desktopStore(folder){
  const root=resolve(folder);
  const identity=await exact(root,true);
  async function access(q,verify){
    verify();
    const current=await exact(root,true);
    check(current.ino===identity.ino && current.dev===identity.dev,"invalid");
    const path=relativePath(q.path,q.kind==="list");
    const parents=path?path.split("/"):[];
    const name=parents.pop();
    let dir=root;
    for(const part of parents){dir=join(dir,part);await exact(dir,true)}
    const file=name?join(dir,name):dir;
    const stat=await exists(file);
    verify();
    if(q.kind==="list"){
      check(stat?.isDirectory(),"missing");
      const names=(await readdir(file)).filter(validLeaf).sort();
      const entries=[];
      for(const entry of names){
        let s;
        try{s=await exact(join(file,entry),false)}catch{continue}
        entries.push({name:entry,dir:s.isDirectory(),size:s.isDirectory()?0:s.size,modified:Math.trunc(s.mtimeMs)});
        if(entries.length>q.start+pageSize)break;
      }
      return {entries:entries.slice(q.start,q.start+pageSize),more:entries.length>q.start+pageSize};
    }
    if(q.kind==="mkdir"){
      if(stat)check(stat.isDirectory(),"exists");
      else await mkdir(file);
      return {};
    }
    if(["stat","read","delete","rename"].includes(q.kind))check(stat,"missing");
    if(q.kind==="delete"){
      if(stat.isDirectory())await rmdir(file);
      else await unlink(file);
      return {};
    }
    if(q.kind==="rename"){
      check(validLeaf(q.name),"invalid");
      const to=join(dir,q.name);
      check(!await exists(to),"exists");
      verify();
      if(stat.isDirectory())await rename(file,to);
      else {await link(file,to);await unlink(file)}
      return {};
    }
    if(q.kind==="stat"){
      if(stat.isDirectory())return {dir:true};
      check(stat.size<=maximum,"large");
      return {dir:false,size:stat.size,hash:await checksum(file)};
    }
    if(q.kind==="read"){
      check(stat.isFile() && stat.size<=maximum && q.offset<=stat.size,"invalid");
      const bytes=Buffer.alloc(Math.min(chunkSize,stat.size-q.offset));
      const handle=await open(file,"r");
      try{
        const s=await handle.stat();
        check(s.dev===stat.dev && s.ino===stat.ino && s.nlink===1,"invalid");
        check((await handle.read(bytes,0,bytes.length,q.offset)).bytesRead===bytes.length,"changed");
        return {data:bytes.toString("base64")};
      }finally{await handle.close()}
    }

    // Only the destination controls the staging name. A reconnect uses the
    // same name only for the same path, byte count and full source digest.
    const key=createHash("sha256").update(JSON.stringify([name,q.size,q.hash])).digest("hex");
    const partial=join(dirname(file),".tunnel-"+key+".part");
    const stage=await exists(partial);
    verify();
    if(stage)check(stage.isFile() && stage.size<=q.size,"invalid");
    if(q.kind==="discard"){
      if(stage)await unlink(partial);
      return {};
    }
    if(stat){
      check(q.kind==="begin" && stat.isFile() && stat.size===q.size && await checksum(file)===q.hash,"exists");
      return {offset:q.size,complete:true};
    }
    if(q.kind==="begin"){
      if(!stage)await (await open(partial,"wx",0o600)).close();
      return {offset:stage?.size??0};
    }
    check(stage,"missing");
    if(q.kind==="append"){
      const data=Buffer.from(q.data,"base64");
      check(stage.size===q.offset && data.length>0 && data.length===Math.min(q.size-q.offset,chunkSize),"changed");
      const handle=await open(partial,"r+");
      try{
        const s=await handle.stat();
        check(s.dev===stage.dev && s.ino===stage.ino && s.nlink===1 && s.size===q.offset,"invalid");
        verify();
        check((await handle.write(data,0,data.length,q.offset)).bytesWritten===data.length,"io");
      }finally{await handle.close()}
      return {offset:q.offset+data.length};
    }
    check(q.kind==="commit" && stage.size===q.size,"invalid");
    if(await checksum(partial)!==q.hash){await unlink(partial);throw new Error("changed")}
    verify();
    await link(partial,file);
    await unlink(partial);
    return {};
  }
  // Serialize mutations and recheck all ancestors for every chunk.
  let tail=Promise.resolve();
  return (q,who,verify=()=>{})=>{
    const op=tail.then(()=>access(q,verify)).catch(e=>{
      if(e.code==="ENOTEMPTY")throw new Error("notEmpty");
      if(e.code==="EEXIST")throw new Error("exists");
      if(e.code==="ENOENT")throw new Error("missing");
      throw e;
    });
    tail=op.catch(()=>{});
    return op;
  };
}
