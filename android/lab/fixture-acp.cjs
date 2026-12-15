// Standalone synthetic ACP peer used only by the isolated emulator test.
const { createInterface } = process.getBuiltinModule("node:readline");
const send = data => process.stdout.write(JSON.stringify({jsonrpc:"2.0",...data}) + "\n");
const sessionId = "test-session";
let prompt;
createInterface({input:process.stdin}).on("line", line => {
  const {id,method,params,result} = JSON.parse(line);
  if (method === "initialize") send({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{list:{}}}}});
  if (method === "session/list") send({id,result:{sessions:[{title:"Fixture session",sessionId,cwd:params.cwd}]}});
  if (method === "session/load" && params.sessionId === sessionId) send({id,result:{}});
  if (method === "session/prompt" && params.sessionId === sessionId && params.prompt[0].text === "TunnelFixture") {
    prompt = id;
    send({id:"check",method:"session/request_permission",params:{sessionId,toolCall:{title:"demo-action"},
      options:[{kind:"allow_once",optionId:"once"}]}});
  }
  if (id === "check" && result?.outcome?.outcome === "cancelled") {
    send({method:"session/update",params:{sessionId,update:{sessionUpdate:"agent_message_chunk",
      content:{type:"text",text:"Fixture declined on Windows"}}}});
    send({id:prompt,result:{stopReason:"end_turn"}});
  }
});
