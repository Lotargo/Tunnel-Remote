// Synthetic Codex app-server for the attended Android lab. No model or account.
if (process.argv.includes("proxy")) process.exit(1);
const { createInterface } = process.getBuiltinModule("node:readline");
const {existsSync, readFileSync} = process.getBuiltinModule("node:fs");
const deviceReply = process.env.TR_LAB_DEVICE_REPLY;
const thread = {id:"f4f82321-6dc4-45f1-b174-7910c1627733",name:"Lab queue",cwd:process.cwd()};
let clientId, polls = 0;
createInterface({input:process.stdin}).on("line", line => {
  const {id,method,params} = JSON.parse(line);
  const reply = result => process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,result}) + "\n");
  if (method === "initialize") return reply({});
  if (method === "initialized") return;
  if (method === "thread/list") return reply({data:[thread]});
  if (params.threadId !== thread.id) process.exit(2);
  if (method === "thread/read") return reply({thread});
  if (method === "thread/queue/list") return reply({data:clientId ? [{clientUserMessageId:clientId}] : []});
  if (method === "thread/queue/add" && !clientId && params.input[0].text === "TunnelFixture") {
    clientId = params.clientUserMessageId;
    return reply({queuedSubmission:{...params,id:"queued"}});
  }
  if (method === "thread/turns/list" && clientId) {
    const own = ++polls > 1;
    const status = deviceReply && !existsSync(deviceReply) ? "inProgress" : "completed";
    return reply({data:[{id:own ? "mine" : "other",status,items:[
      {type:"userMessage",id:"start",clientId:own ? clientId : "other"},
    ]}]});
  }
  if (method === "thread/items/list" && params.turnId === "mine" && params.cursor?.itemId === "start") {
    if (deviceReply && !existsSync(deviceReply)) return reply({data:[]});
    const text = "Queue fixture delivered" + (deviceReply ? " · " + readFileSync(deviceReply,"utf8") : "");
    return reply({data:[{turnId:"mine",item:{type:"agentMessage",id:"answer",phase:"final_answer",text}}]});
  }
  process.exit(3);
});
