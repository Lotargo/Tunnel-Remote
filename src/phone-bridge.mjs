import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import { connectHarness } from "../android/harness.mjs";
import { startTransport } from "../android/transport.mjs";
import { relayOnce } from "../android/relay.mjs";
import { listSessions } from "./phone-sessions.mjs";
import { connectObserver } from "./codex-observer.mjs";
import { connectQueue } from "./codex-queue.mjs";
import { publishDevice } from "./phone-tools.mjs";
import packageInfo from "../package.json" with { type: "json" };

// The in-window bridge owns the already verified WebRTC peer. Only approved
// device operations can be requested over the optional local session pipe.
export function phoneTransport(peer) {
  const reader = new ReadBuffer({maxBufferSize:131072});
  let closed = false;
  const receive = chunk => {
    try {
      reader.append(chunk);
      for (let frame; (frame = reader.readMessage());) {
        if ("method" in frame) throw new Error("Unexpected request from phone");
        transport.onmessage?.(frame);
      }
    } catch (error) {
      transport.onerror?.(error);
      void transport.close();
    }
  };
  const transport = {
    async start() {
      peer.stdout.on("data",receive);
      peer.stdin.on("error",transport.close);
      peer.once("close",transport.close);
    },
    async send(message) {
      if (closed) throw new Error("Канал закрыт.");
      peer.stdin.write(serializeMessage(message));
    },
    async close() {
      if (closed) return;
      closed = true;
      peer.stdout.off("data",receive);
      reader.clear();
      transport.onclose?.();
    },
  };
  return transport;
}

const usable = async cwd => isAbsolute(cwd) && (await stat(cwd)).isDirectory();

export class PhoneBridge {
  entries = new Map();
  constructor(session, start = startTransport, list = listSessions) {
    this.session = session;
    this.start = start;
    this.list = list;
    this.signal = session.controller.signal;
    this.signal.addEventListener("abort",() => {
      this.scan?.abort();
      this.approval?.resolve(false);
      this.entries.clear();
      void this.client?.close().catch(()=>{});
      this.rpc?.close();
    },{once:true});
  }
  async open(peer) {
    const client = this.client = new Client({name:"tunnel-remote-panel",version:packageInfo.version});
    client.onclose = () => this.session.stop();
    await client.connect(phoneTransport(peer),{timeout:8000,signal:this.signal});
    if (client.getServerVersion()?.name !== "tunnel-assistant") throw new Error("Expected Tunnel Assistant");
    const {tools} = await client.listTools(undefined,{timeout:8000,signal:this.signal});
    const files = tools.some(t=>t.name==="file_exchange");
    const names = tools.filter(t=>t.name!=="file_exchange").map(t=>t.name).sort().join();
    const base = "assistant_answer,assistant_file,assistant_next,assistant_progress";
    this.device = names === "android_request,"+base;
    if (!this.device && names !== base)
      throw new Error("Incompatible phone protocol");
    this.ready = true;
    this.session.hasManager=files && this.client.getServerCapabilities()?.experimental?.manager?.version===1;
    if(files)void this.exchange();
    this.session.emit("phoneReady",{transfers:files,manager:!!this.session.manager});
  }
  // Phone is the MCP server. Exchange at most one acknowledged block per RPC,
  // independently of the selected chat, its queue and the device-control ACL.
  async exchange(){
    const queue=[];
    const channel=this.session.startFiles(packet=>queue.push(packet));
    while(!this.signal.aborted){
      try{
        const outgoing=queue.shift();
        const reply=await this.client.callTool({name:"file_exchange",
          arguments:outgoing?{packet:outgoing}:{}},undefined,{signal:this.signal,timeout:outgoing?.op==="fm"?90000:15000});
        if(reply.isError)throw new Error();
        const incoming=JSON.parse(reply.content[0].text);
        if(incoming)await this.session.receiveFile(incoming);
        if(!outgoing && !incoming && !queue.length)await sleep(this.session.manager?.pending.size ? 20 : 350,undefined,{signal:this.signal});
      }catch{
        if(this.signal.aborted)return;
        queue.length=0;
        await channel.serial(()=>channel.finish("failed"));
        await sleep(900);
      }
    }
  }
  handle(action) {
    if (!this.ready || this.signal.aborted) return;
    if (action.action === "decision" && this.approval?.token === action.token) {
      this.approval.resolve(action.allow);
    } else if (action.action === "sessions" && !this.busy) {
      void this.refresh(action);
    } else if (["bridge","observe","queue"].includes(action.action) && !this.busy && !this.scan) {
      const entry = this.entries.get(action.token);
      if (!entry || (action.action !== "bridge" && (entry.provider !== "codex" ||
          (action.expectedThreadId && entry.id !== action.expectedThreadId))))
        return this.session.emit("bridgeError",{info:"Обновите список и выберите сессию заново."});
      this.busy = true;
      void this.run(entry,action.action);
    }
  }
  async refresh({provider,folder,revision}) {
    this.entries.clear();
    this.scan?.abort();
    const scan = this.scan = new AbortController();
    const timer = setTimeout(()=>scan.abort(),35000);
    try {
      if (folder && (provider !== "opencode" || !await usable(folder))) throw new Error();
      const {sessions,rows,info} = await this.list(provider,folder,scan.signal,this.start);
      if (this.scan !== scan) return;
      scan.signal.throwIfAborted();
      this.entries = sessions;
      this.session.emit("sessions",{revision,rows,info});
    } catch {
      if (this.scan === scan) this.session.emit("sessions",{revision,rows:[],
        info:"Не удалось получить сессии. Проверьте установку CLI, вход в аккаунт и папку проекта."});
    } finally {
      clearTimeout(timer);
      if (this.scan === scan) this.scan = null;
    }
  }
  async confirm(title, details, signal) {
    if (this.approval || signal.aborted || this.signal.aborted) return false;
    const token = randomUUID();
    const text = JSON.stringify(details,null,2)?.replace(/\p{Cf}/gu,"");
    if (!text || text.length > 5000) return false;
    const answer = Promise.withResolvers();
    this.approval = {token,resolve:answer.resolve};
    const reject = () => answer.resolve(false);
    const timer = setTimeout(reject,90000);
    signal.addEventListener("abort",reject,{once:true});
    this.session.emit("approval",{token,title,details:text});
    try {
      const allowed = await answer.promise;
      return allowed && !signal.aborted && !this.signal.aborted;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort",reject);
      this.approval = null;
      this.session.emit("resolved",{token});
    }
  }
  async run(entry,mode) {
    const observe = mode === "observe";
    const {provider,id,cwd} = entry;
    this.session.emit("bridgeStarting");
    const device = !!this.device && !observe;
    const stopTools = new AbortController();
    let serving, mcp;
    let linked = false;
    try {
      if (mode === "bridge" && !await usable(cwd)) throw new Error();
      this.signal.throwIfAborted();
      const rpc = this.rpc = this.start(provider,provider.startsWith("codex") ? homedir() : cwd);
      rpc.onclose = () => { if (linked) this.session.stop("bridgeLost"); };
      const generate = observe ? await connectObserver(rpc,id) :
        mode === "queue" ? await connectQueue(rpc,id) :
        await connectHarness(rpc,provider,id,cwd,this.confirm.bind(this),{ requireLoaded:provider === "codex-live" });
      this.signal.throwIfAborted();
      if (device) {
        const ready = Promise.withResolvers();
        serving = publishDevice(this.client,id,AbortSignal.any([this.signal,stopTools.signal]),ready.resolve)
          .catch(error=>{ if (linked) this.session.stop("bridgeLost"); else ready.reject(error); });
        const scope = await ready.promise;
        const args = isSea() ? [] : [fileURLToPath(new URL("cli.mjs",import.meta.url))];
        mcp = {command:process.execPath,args:[...args,"phone-mcp"],env:{TR_PHONE_SCOPE:scope}};
        this.signal.throwIfAborted();
      }
      linked = true;
      this.entries.clear();
      this.session.emit("bridgeActive",{device,mcp});
      while (!this.signal.aborted) {
        // Android 0.3.0 exposes its watch button under the codex-live capability.
        await relayOnce(this.client,generate,this.signal,observe ? "codex-live" : provider);
        await sleep(900,undefined,{signal:this.signal});
      }
    } catch {
      if (linked) this.session.stop("bridgeLost");
      else this.session.emit("bridgeError",{info:mode === "queue" ? "Очередь чата недоступна. Проверьте версию Codex CLI." :
        observe ? "Нет доступной задачи. Обновите список и проверьте версию Codex CLI." :
        "Сессия недоступна. Проверьте папку проекта и обновите список."});
    } finally {
      stopTools.abort();
      await serving;
      this.rpc?.close();
      this.rpc = null;
      this.busy = false;
    }
  }
}
