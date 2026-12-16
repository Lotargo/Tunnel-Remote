import {FileManager,errorText} from "../../src/file-manager.mjs";

const el=id=>document.getElementById("fm"+id);
const dialog=el("Window");
const grantBoxes=Array.from(dialog.querySelectorAll("input[type=checkbox]"));
const grants=group=>grantBoxes.filter(box=>box.checked&&box.dataset.group===group).map(box=>box.value);
const selected=new Set();
let manager,root,side="local",sequence=0,view=0;
let dirs,requests=new Map(),outbox=[];
const status=text=>el("Status").textContent=text;
const label={queued:"В очереди",running:"Передача",scanning:"Проверка",paused:"Пауза",
  complete:"Готово",failed:"Ошибка",cancelled:"Отменено"};
const bytes=n=>n<0?"?":n<1024?n+" Б":n<1048576?(n/1024).toFixed(1)+" КиБ":(n/1048576).toFixed(1)+" МиБ";
function element(tag,text){
  const node=document.createElement(tag);
  node.textContent=text;
  return node;
}
function button(text,action){
  const b=element("button",text);
  b.onclick=()=>run(action);
  return b;
}
async function run(fn){
  try{await fn()}catch(error){status(errorText(error))}
}
function nativeCall(q){
  return new Promise((resolve,reject)=>{
    const key=String(++sequence);
    requests.set(key,{resolve,reject});
    DirectoryIO.request(key,JSON.stringify(q));
  });
}
const icons={
  folder:"M1 6 Q1 3 4 3 H9 L12 6 H20 Q23 6 23 9 V18 Q23 21 20 21 H4 Q1 21 1 18 Z M1 9 H23",
  image:"M2 4 H22 V20 H2 Z M2 17 L9 10 15 16 18 13 22 17 M18 8 A2 2 0 1 1 14 8 A2 2 0 1 1 18 8",
  archive:"M5 2 H19 V22 H5 Z M10 3 H13 V6 H10 V9 H13 V12 H10 M10 14 H14 V18 H10 Z",
  file:"M5 2 H14 L20 8 V22 H5 Z M14 2 V8 H20 M8 12 H16 M8 16 H14"
};
function fileIcon({name,dir}){
  const type=dir?"folder":/\.(png|svg|jpe?g|gif|webp)$/i.test(name)?"image":
    /\.(zip|7z|rar|tar|gz)$/i.test(name)?"archive":/\.pdf$/i.test(name)?"pdf":"file";
  const ns="http://www.w3.org/2000/svg";
  const icon=document.createElementNS(ns,"svg"),shape=document.createElementNS(ns,"path");
  icon.setAttribute("viewBox","0 0 24 24");
  icon.setAttribute("aria-hidden","true");
  icon.classList.add(type);
  shape.setAttribute("d",icons[type]||icons.file);
  icon.append(shape);
  return icon;
}
function renderJobs({jobs}){
  const list=el("Jobs");
  list.replaceChildren();
  for(const j of jobs){
    const row=element("div","");
    const line=element("strong",j.source+" · "+label[j.phase]);
    row.append(line);
    if(j.error)row.append(element("p",j.error));
    const progress=element("progress","");
    progress.max=Math.max(1,j.size);
    progress.value=j.phase==="complete"?progress.max:j.bytes;
    row.append(progress,element("small",bytes(j.bytes)+" / "+bytes(j.size)+
      (j.speed?" · "+bytes(j.speed)+"/с":"")+(j.eta!=null?" · ≈ "+j.eta+" с":"")+
      (j.resumed?" · продолжено с "+bytes(j.resumed):"")));
    if(["queued","running","paused","scanning"].includes(j.phase)){
      const pause=j.phase==="paused";
      row.append(button(pause?"Продолжить":"Пауза",()=>manager.action({op:pause?"resume":"pause",id:j.id})),
        button("Отменить",()=>manager.action({op:"cancel",id:j.id})));
    }
    list.append(row);
  }
  el("Count").textContent="Очередь · "+jobs.length;
  if(jobs[0]?.phase==="complete")status("Копирование завершено. Обновите папку назначения.");
}
function reset(){
  manager?.close();
  manager=null;
  root=null;
  view++;
  side="local";
  dirs={local:{path:"",start:0},remote:{path:"",start:0}};
  for(const item of requests.values())item.reject(new Error("closed"));
  requests.clear();
  outbox=[];
  grantBoxes.forEach(b=>b.checked=false);
  selected.clear();
  DirectoryIO.reset();
  el("Form").hidden=true;
  el("Name").value="";
  el("Queue").open=false;
  el("Open").hidden=dialog.hidden=true;
  el("Folder").textContent="Выбрать папку";
  el("List").replaceChildren();
  renderJobs({jobs:[]});
}
function start(enabled){
  reset();
  if(!enabled)return;
  el("Open").hidden=false;
  manager=new FileManager({store:nativeCall,send:m=>outbox.push(m),report:renderJobs});
}
function controls(){
  dialog.dataset.side=side;
  el("Local").classList.toggle("primary",side==="local");
  el("Remote").classList.toggle("primary",side==="remote");
  el("Path").textContent=dirs[side].path?"/"+dirs[side].path:"Корневая папка";
  el("Up").disabled=!dirs[side].path;
  el("Copy").textContent=(side==="local"?"На ПК":"На телефон")+" · "+selected.size;
  el("Copy").disabled=selected.size===0 || !root;
  el("Rename").disabled=el("Delete").disabled=selected.size!==1;
  const dest=dirs[side==="local"?"remote":"local"].path;
  el("Target").textContent="Куда · "+(side==="local"?"ПК":"Телефон")+" /"+dest;
}
async function refresh(){
  const rev=++view;
  selected.clear();
  controls();
  const here=dirs[side];
  el("List").replaceChildren();
  el("Prev").hidden=el("Next").hidden=true;
  el("All").disabled=true;
  if(!root && side==="local")return status("Выберите папку на телефоне.");
  status("Открываю папку…");
  const page=await manager.list(side,here.path,here.start);
  if(rev!==view)return;
  el("Prev").hidden=el("Next").hidden=!page.start&&page.next===null;
  el("All").disabled=page.entries.length===0;
  el("Prev").disabled=!page.start;
  el("Next").disabled=page.next===null;
  status(page.entries.length?"Выберите файлы или откройте папку.":"Папка пуста");
  for(const entry of page.entries){
    const row=element("div","");
    const path=(here.path?here.path+"/":"")+entry.name;
    const box=element("input","");
    box.type="checkbox";
    box.setAttribute("aria-label","Выбрать "+entry.name);
    box.onchange=()=>{
      row.classList.toggle("selected",box.checked);
      if(box.checked)selected.add(path);else selected.delete(path);
      controls();
    };
    const title=button(entry.name,()=>{
      if(entry.dir){here.path=path;here.start=0;return refresh()}
      box.click();
    });
    title.prepend(fileIcon(entry));
    row.append(box,title,element("small",entry.dir?"Папка ›":bytes(entry.size)));
    el("List").append(row);
  }
}
function change(){
  outbox=[];
  manager.configure(grants("peer"),grants("agent"));
  DirectoryIO.revokePending();
  status("Разрешения обновлены. Предыдущая очередь остановлена.");
}
grantBoxes.forEach(box=>box.onchange=change);
el("Root").onclick=()=>{
  // Drop the previous grants before Android can deliver another tree URI.
  grantBoxes.forEach(box=>box.checked=false);
  change();
  DirectoryIO.choose();
};
el("Open").onclick=()=>{dialog.hidden=false;run(refresh)};
el("Close").onclick=()=>dialog.hidden=true;
for(const name of ["Local","Remote"])el(name).onclick=()=>{side=name.toLowerCase();run(refresh)};
el("Reload").onclick=()=>run(refresh);
el("Up").onclick=()=>{
  dirs[side]={path:dirs[side].path.split("/").slice(0,-1).join("/"),start:0};
  run(refresh);
};
for(const name of ["Prev","Next"])el(name).onclick=()=>{
  dirs[side].start+=name==="Next"?24:-24;run(refresh);
};
el("All").onclick=()=>{
  const boxes=Array.from(el("List").querySelectorAll("input"));
  const value=boxes.some(b=>!b.checked);
  for(const b of boxes)if(b.checked!==value)b.click();
};
el("Copy").onclick=()=>run(async()=>{
  await manager.action({op:"copy",side,paths:Array.from(selected),destination:dirs[side==="local"?"remote":"local"].path});
  el("Queue").open=true;
  el("Queue").scrollIntoView({block:"nearest"});
});
for(const op of ["Mkdir","Rename","Delete"]){
  el(op).onclick=()=>{
    const item=Array.from(selected)[0];
    const path=dirs[side].path;
    const text=op==="Delete"?"Удалить /"+item+"?":op==="Rename"?"Новое имя":"Название папки";
    el("FormTitle").textContent=text;
    el("Name").hidden=op==="Delete";
    el("Name").value=op==="Rename"?item.split("/").at(-1):"";
    el("Form").hidden=false;
    const original=side;
    el("Confirm").onclick=()=>run(async()=>{
      el("Form").hidden=true;
      const name=el("Name").value;
      if(op==="Mkdir")await manager.action({op:"mkdir",side:original,path:(path?path+"/":"")+name});
      else if(op==="Rename")await manager.action({op:"rename",side:original,path:item,name});
      else await manager.action({op:"delete",side:original,path:item,confirm:true});
      await refresh();
    });
    if(!el("Name").hidden)el("Name").focus();
  };
}
el("Reject").onclick=()=>el("Form").hidden=true;
globalThis.FolderManager={
  reset,start,
  event(event,data){
    if(!manager)return;
    if(event==="managerRoot"){
      root=data||"Папка";
      el("Folder").textContent=root;
      dirs.local={path:"",start:0};
      side="local";
      grantBoxes.forEach(box=>box.checked=false);
      change();
      run(refresh);
    }else{
      const answer=JSON.parse(data), p=requests.get(answer.key);
      requests.delete(answer.key);
      if(p)answer.error?p.reject(new Error(answer.error)):p.resolve(answer.value);
    }
  },
  async incoming(packet){
    const session=manager;
    await session?.incoming(packet);
    return session===manager ? outbox.shift()||null : null;
  },
  take:()=>outbox.shift()
};
