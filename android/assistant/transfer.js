"use strict";

const exchangeTool = {
  name:"file_exchange",
  description:"Exchange one ordered file packet with an approved panel",
  inputSchema:{type:"object",properties:{packet:{type:"object"}},additionalProperties:false}
};
const fileUi = id => document.getElementById("ft"+id);
let transfer, packets = [], fileTimer;
const validName = name => typeof name==="string" && name.length>0 && name.length<=180 &&
  name.trim()===name && !/[. ]$/.test(name) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>:"/\\|?*]/u.test(name) &&
  !/^(?:con|nul|prn|aux|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$) *(?:\.|$)/i.test(name);
function drawFile(label){
  const t=transfer;
  fileUi("Pick").disabled=!!t || !fileUi("Send").checked;
  fileUi("Accept").hidden=t?.phase!=="offer";
  fileUi("Start").hidden=t?.phase!=="selected";
  fileUi("Save").hidden=t?.phase!=="saved";
  fileUi("Cancel").hidden=!t;
  fileUi("Cancel").textContent=t?.phase==="saved"?"Убрать":"Отменить передачу";
  fileUi("Progress").hidden=!t;
  fileUi("Progress").value=t?.size?t.offset/t.size:t?.phase==="saved"?1:0;
  fileUi("State").textContent=t ? (t.out?"На ПК":t.agent?"От агента":"С ПК")+" · "+t.name+"\n"+
    label+" · "+t.offset.toLocaleString()+" / "+t.size.toLocaleString()+" Б" : label;
  fileUi("Title").textContent=t ? "Файлы · "+(t.phase==="offer"?"Входящий файл":
    Math.floor(fileUi("Progress").value*100)+" %"):"Файлы";
  clearTimeout(fileTimer);
  if(t && !["saved","selected"].includes(t.phase))
    fileTimer=setTimeout(()=>stopFile("Истекло время ожидания"),120000);
}
function stopFile(message,send=true){
  if(transfer){
    const t=transfer;
    packets=packets.filter(p=>p.id!==t.id);
    if(send && !["saved","selected"].includes(t.phase))packets.push({op:"cancel",id:t.id});
    transfer=null;
  }
  TransferIO.drop();
  drawFile(message);
}
function resetFiles(){
  fileUi("Panel").hidden=true;
  fileUi("Panel").open=false;
  fileUi("Send").checked=fileUi("Receive").checked=false;
  packets=[];
  stopFile("",false);
}
function pickedFile({name,size}){
  if(!connection?.files || transfer || !fileUi("Send").checked || !validName(name)){
    if(!transfer)stopFile("Проверьте имя и разрешение на отправку.");
    return;
  }
  const id="xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c=>{
    const v=crypto.getRandomValues(new Uint8Array(1))[0]&15;
    return (c==="x"?v:(v&3)|8).toString(16);
  });
  transfer={id,name,size,offset:0,out:true,phase:"selected"};
  drawFile("Готов к отправке");
}
fileUi("Send").onchange=()=>{
  if(transfer?.out && !fileUi("Send").checked)stopFile("Отправка выключена");
  else if(!transfer)drawFile("");
};
fileUi("Receive").onchange=()=>{
  if(transfer && !transfer.out && !fileUi("Receive").checked)stopFile("Приём выключен");
};
fileUi("Pick").onclick=()=>{if(!transfer && fileUi("Send").checked)TransferIO.pick()};
fileUi("Start").onclick=()=>{
  if(transfer?.phase!=="selected" || !fileUi("Send").checked)return;
  const {name,size,id}=transfer;
  transfer.phase="waiting";
  packets.push({op:"offer",name,size,id,agent:false});
  drawFile("Жду согласия");
};
fileUi("Accept").onclick=()=>{
  if(transfer?.phase!=="offer" || !fileUi("Receive").checked)return;
  const {id,name,size}=transfer;
  if(!TransferIO.start(name,size))return stopFile("Не удалось создать файл");
  transfer.phase="progress";
  packets.push({op:"ack",id,offset:0});
  drawFile("Получение");
};
fileUi("Cancel").onclick=()=>stopFile(transfer?.phase==="saved"?"Файл убран":"Передача отменена");
fileUi("Save").onclick=()=>{if(transfer?.phase==="saved")TransferIO.save()};
function exchange(packet){
  if(!packet)return packets.shift()||null;
  const {op,id}=packet;
  if(typeof id!=="string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id))return null;
  if(op==="offer"){
    const {name,size,agent}=packet;
    if(transfer || !fileUi("Receive").checked || !validName(name) ||
       !Number.isSafeInteger(size) || size<0 || size>268435456 || typeof agent!=="boolean")
      return {op:"cancel",id};
    transfer={id,name,size,offset:0,agent,phase:"offer"};
    fileUi("Panel").open=true;
    drawFile("Принять файл?");
    return null;
  }
  const t=transfer;
  if(!t || t.id!==id || t.phase==="saved" || t.phase==="selected")return packets.shift()||null;
  if(op==="cancel"){
    stopFile("Передача отклонена или отменена",false);
    return null;
  }
  if(t.out){
    if(op==="ack" && t.offset===packet.offset && ["progress","waiting"].includes(t.phase)){
      if(t.offset<t.size){
        const data=TransferIO.read();
        if(data){
          const offset=t.offset;
          t.offset+=Math.min(30720,t.size-offset);
          t.phase="progress";
          drawFile("Отправка");
          return {op:"data",id,offset,data};
        }
      }else{
        t.sum=TransferIO.finish("");
        if(t.sum){
          t.phase="checking";
          drawFile("Проверка SHA-256");
          return {op:"end",id,sha256:t.sum};
        }
      }
    }else if(op==="done" && t.phase==="checking" && packet.sha256===t.sum){
      stopFile("Доставлен на ПК · "+t.name,false);
      return null;
    }
  }else if(t.phase==="progress"){
    if(op==="data" && packet.offset===t.offset && typeof packet.data==="string" && TransferIO.write(packet.data)){
      t.offset+=Math.min(30720,t.size-t.offset);
      drawFile("Получение");
      return {op:"ack",id,offset:t.offset};
    }
    if(op==="end" && t.offset===t.size && /^[a-f0-9]{64}$/.test(packet.sha256) &&
       TransferIO.finish(packet.sha256)===packet.sha256){
      t.phase="saved";
      drawFile("Проверен · Сохраните до отключения");
      return {op:"done",id,sha256:packet.sha256};
    }
  }
  stopFile("Ошибка передачи. Файл не сохранён.",false);
  return {op:"cancel",id};
}
