"use strict";

// One in-memory attachment per reply. No filesystem paths, remote URLs or automatic opening.
const fileTool = {
  name:"assistant_file",
  description:"Offer one TXT, PDF, PNG or JPEG with a pending answer. Ordered base64 chunks, max 2 MiB. Owner picks where to save.",
  inputSchema:{type:"object",additionalProperties:false,required:["id","type","index","data","last"],
    properties:{id:{type:"string"}, type:{type:"string",enum:["txt","pdf","jpg","png"]},
      index:{type:"integer",minimum:0},data:{type:"string",maxLength:32000},last:{type:"boolean"}}},
};
let incoming, attachment;
function receiveFile(args) {
  const { type, index, data, last } = args;
  if (Object.keys(args).length !== 5 || !["txt","pdf","png","jpg"].includes(type) ||
      index !== (incoming?.next ?? 0) || index >= 100 || incoming?.last ||
      (incoming && incoming.type !== type) || typeof last !== "boolean" ||
      typeof data !== "string" || !data.length || data.length > 32000 ||
      data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || (!last && data.includes("="))) return false;
  const joined = (incoming?.data || "") + data;
  if (joined.length > 2796204) return false;
  if (last) {
    try {
      const binary = atob(joined);
      if (binary.length > 2097152 || (type === "pdf" && !binary.startsWith("%PDF-")) ||
          (type === "jpg" && !binary.startsWith("\xff\xd8\xff")) ||
          (type === "png" && !binary.startsWith("\x89PNG\r\n\x1a\n"))) return false;
    } catch { return false; }
  }
  incoming = {type,next:index+1,data:joined,last};
  return true;
}
function showFile(file) {
  attachment = file?.last ? file : null;
  $("download").hidden = !attachment;
  if (attachment) $("download").textContent = "Сохранить " + file.type.toUpperCase();
}
function saveAttachment() {
  if (attachment) Phone.saveAttachment(attachment.type,attachment.data);
}
