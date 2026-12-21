import { spawn } from "node:child_process";
import { createHash, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { Devices } from "./devices.mjs";
import { WorkspaceRuntimes } from "./agent-workspace-runtimes.mjs";
import { workspaceDirectory } from "./agent-workspace-link.mjs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, networkInterfaces } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { loadProfile } from "./workspace.mjs";
import { dialRtc, listenRtc, peerLine, validateStun } from "./rtc.mjs";
import { lanEndpoint, readPairKey, serverOrigin } from "./rtc-signal.mjs";
import { publishClient } from "./paired.mjs";
import { notebookStream, noteText } from "./notebook.mjs";
import { FileManager, errorText } from "./file-manager.mjs";
import { desktopStore } from "./manager-storage.mjs";
import { Transfers, fileAction } from "./transfers.mjs";
import { publishFiles } from "./transfer-agent.mjs";
import { PhoneBridge } from "./phone-bridge.mjs";
import { dialInternet, hostInternet, parseInternet } from "./internet.mjs";
import { startFullDesktop } from "./full-access.mjs";
import { RemoteDesktopClient, RemoteDesktopHost } from "./remote-desktop.mjs";
import { WorkspaceLinkServer, workspaceHello } from "./agent-workspace-link.mjs";
import { WorkspaceUi } from "./agent-workspace-ui.mjs";
import { isShortCode, publishShortCode, resolveShortCode } from "./short-code.mjs";
import { Updates } from "./updates.mjs";
import packageInfo from "../package.json" with { type: "json" };

const ttl = 5 * 60000;
const cli = isSea() ? [] : [fileURLToPath(new URL("cli.mjs", import.meta.url))];
const path = z.string().min(1).max(2048);
const request = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("updateCheck"), manual: z.boolean().optional() }),
  z.strictObject({ action: z.literal("updateDownload") }),
  z.strictObject({ action: z.literal("updateInstall") }),
  z.strictObject({ action: z.literal("updateDiscard") }),
  z.strictObject({action:z.literal("manager"),command:z.unknown(),request:z.number().int().optional()}),
  z.strictObject({ action:z.literal("file"), command:z.unknown() }),
  z.strictObject({ action: z.literal("host"), full: z.boolean().optional(), folder: path.optional(), profile: path.optional(),
    bind: z.string().optional(), endpoint: z.string().max(512).optional(), hostKey: path.optional(),
    stun: z.string().max(255).optional(), internet: z.boolean().optional(), workspace: z.boolean().optional() }),
  z.strictObject({ action: z.literal("client"), invite: z.string().trim().max(1200), remember:z.boolean().optional(), phone:z.boolean().optional(), workspace: z.boolean().optional() }),
  z.strictObject({action:z.literal("devices"), command:z.record(z.string(),z.unknown()), preset:z.record(z.string(),z.unknown()).optional()}),
  z.strictObject({ action: z.literal("phoneInvite") }),
  z.strictObject({ action:z.literal("sessions"), provider:z.enum(["codex","opencode","agy"]),
    folder:path.optional(), revision:z.number().int().positive() }),
  z.strictObject({ action:z.literal("bridge"), token:z.uuid() }),
  z.strictObject({ action:z.literal("observe"), token:z.uuid(), expectedThreadId:z.uuid().optional() }),
  z.strictObject({ action:z.literal("queue"), token:z.uuid(), expectedThreadId:z.uuid().optional() }),
  z.strictObject({ action:z.literal("decision"), token:z.uuid(), allow:z.boolean() }),
  z.strictObject({ action: z.literal("confirm"), notebookAgent: z.boolean().optional(), remember:z.boolean().optional() }),
  z.strictObject({ action: z.literal("revokeNotebook") }),
  z.strictObject({ action: z.literal("note"), text: noteText }),
  z.strictObject({ action: z.literal("stop") }),
]);

function addresses() {
  const values = Object.values(networkInterfaces()).flat().filter(item => {
    try { return !item.internal && item.family === "IPv4" && lanEndpoint(item.address + ":1"); }
    catch { return false; }
  });
  return [...new Set(values.map(i => i.address)), "127.0.0.1"];
}

// The invitation carries a fresh secret, never the owner's server key.
export function invitation(address, stun, expires = Date.now() + ttl) {
  const nonce = randomBytes(16).toString("base64url");
  return ["TR1", nonce, Math.floor(expires / 1000).toString(36), address, stun || ""].join("|");
}

export function parseInvitation(value) {
  if (value.startsWith("TR2|")) return parseInternet(value);
  const [version, nonce, time, address, stun, ...rest] = value.split("|");
  const expiry = parseInt(time, 36) * 1000;
  if (version !== "TR1" || !/^[a-zA-Z0-9_-]{22}$/.test(nonce ?? "") ||
      !/^[0-9a-z]{6,9}$/.test(time ?? "") || expiry <= Date.now() || expiry > Date.now() + ttl + 60000 ||
      !address || address.length > 512 || stun === undefined || rest.length || /[\s\x00-\x1f]/.test(value)) {
    throw new Error("Недействительное приглашение.");
  }
  const route = {};
  if (address.startsWith("https://")) {
    if (serverOrigin(address) !== address) throw new Error("Проверьте сервер.");
    route.endpoint = address;
  } else {
    lanEndpoint(address);
    route.lan = address;
  }
  if (stun) route.stun = validateStun(stun);
  return { ...route, expiry, key: inviteKey(nonce, time, stun) };
}

function inviteKey(nonce, time, stun) {
  return Buffer.from(hkdfSync("sha256", nonce, "tunnel-remote/attended/v1", time + "|" + stun, 32));
}

const fingerprint = (offer, answer) => String(createHash("sha256").update(offer).update("\0")
  .update(answer).digest().readUInt32BE() % 1000000).padStart(6, "0");

async function prepare(options, session) {
  const sources = [!!options.full, !!options.folder, !!options.profile].filter(Boolean).length;
  if (sources !== 1) throw new Error("Выберите один источник разрешений.");
  let file = options.profile;
  if (options.full || options.folder) {
    const dir = join(homedir(), ".tunnel-remote");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    file = join(dir, randomBytes(16).toString("hex") + ".pair-session");
    const payload = options.full ? { access: "full" } : {
      access: "agent", files: { workspace: options.folder, mode: "read" },
      permissions: { default: "deny", rules: [
        { tool: "remote_list", effect: "allow" }, { tool: "remote_read", effect: "allow" },
      ] },
    };
    await writeFile(file, JSON.stringify(payload), { flag: "wx", mode: 0o600 });
    if (session.closed) { await rm(file, { force: true }); throw new Error("Сеанс закрыт."); }
    session.temp = file;
  }
  const config = await loadProfile(file);
  const allowed = config.access === "full" || (config.access === "agent" && config.permissions?.default === "deny");
  if (!allowed) {
    throw new Error("Выберите профиль agent с отказом по умолчанию.");
  }
  session.full = config.access === "full";
  if (options.workspace) session.workspaceDisplay = {
    access: session.full ? "Полный доступ" : options.folder ? "Только чтение" : "По профилю",
    project: options.folder ? basename(options.folder) : session.full ? "Этот компьютер" : basename(config.profilePath),
    ...(process.platform === "android" && session.full && { project: basename(process.cwd()), projectPath: process.cwd() }),
  };
  session.file = config.profilePath;
  session.hash = createHash("sha256").update(JSON.stringify(config)).digest("hex");
  if (options.workspace) {
    const key = process.platform === "android"
      ? (options.full ? "android-full:" + process.cwd() : "android-read:" + (options.folder || config.profilePath))
      : options.full ? "full" : options.folder ? "folder:" + join(options.folder).toLowerCase() : "profile:" + config.profilePath.toLowerCase();
    session.workspaceScope = createHash("sha256").update(key).digest("hex");
  }
  if (session.full) return "Полный доступ к ПК";
  return options.folder ? "Чтение файлов" : Object.keys(config)
    .filter(k => ["files", "window", "browser", "computer", "opencode", "vm"].includes(k)).join(", ");
}

export class PairSession {
  controller = new AbortController();
  get closed() { return this.controller.signal.aborted; }
  constructor(send,devices,link) {
    this.send = send;
    this.devices = devices;
    this.link = link;
    if (link) link.pair = this;
  }
  emit(state, fields = {}) {
    if (this.closed) return;
    if (state==="waiting" && this.waiting) return;
    this.waiting=state==="waiting";
    if (state === "inviting" && this.link) return this.devices.announce(fields.invite);
    if (state === "connected") this.devices?.connected();
    this.send({ state, ...fields, ...(this.link && state==="starting" && {
      savedRole:this.role, savedWorkspace:this.workspaceMode, savedAccess:this.devices.data.contacts[this.link.id]?.peer.name || this.link.id,
    }) });
  }
  timer(ms) {
    clearTimeout(this.timeout);
    this.timeout = setTimeout(() => this.stop("expired"), ms);
  }
  setInvitationExpiry(expiry) {
    this.invitationExpiry = expiry;
    this.invitationDeadline = performance.now() + Math.min(ttl, expiry - Date.now());
  }
  invitationRemaining() {
    return Math.min(this.invitationExpiry - Date.now(), this.invitationDeadline - performance.now());
  }
  stop(state = "closed") {
    if (this.closed) return;
    this.desktopHost?.close();
    this.desktopClient?.close();
    this.fullHelper?.close();
    this.agentFiles?.abort();
    this.agentManager?.abort();
    this.manager?.close();
    this.controller.abort();
    if (this.child?.connected) this.child.disconnect();
    clearTimeout(this.timeout);
    this.listener?.close(this.peer);
    if (this.peer) {
      this.book?.stdout.unpipe();
      this.peer.stdout.unpipe();
      this.child?.stdout.unpipe();
      this.peer.stdin.end();
      setTimeout(() => this.peer.kill(), 3500).unref();
    }
    this.child?.stdin.end();
    if (this.child) setTimeout(() => this.child.kill(), 2500).unref();
    if (this.temp) void rm(this.temp, { force: true }).catch(() => {});
    this.send({ state });
    if (this.devices?.link?.pair === this) this.devices.ended(this.lost);
    else this.devices?.refreshStatus();
  }
  async start(options) {
    this.options=options;
    this.role = options.action;
    this.workspaceMode = !!options.workspace;
    if (this.workspaceMode && options.phone) throw new Error("Рабочая область доступна между ПК.");
    const internet = options.action === "phoneInvite" || !!options.internet ||
      !!options.invite?.startsWith("TR2|") || (!options.phone && isShortCode(options.invite));
    this.emit("starting", { internet });
    this.timer(ttl);
    if (options.action === "phoneInvite") {
      // The PC publishes the route but remains the MCP client. No host profile
      // or paired adapter is exposed to the phone.
      this.role = "client";
      this.phone = new PhoneBridge(this);
      return this.inviteInternet("Tunnel Assistant для Android");
    }
    if (this.role === "client") {
      if (options.phone) this.phone = new PhoneBridge(this);
      const rawInvite = !this.phone && isShortCode(options.invite)
        ? await resolveShortCode(options.invite, this.controller.signal)
        : options.invite;
      const details = parseInvitation(rawInvite);
      if (this.phone && details.hostname) throw new Error("Нужно приглашение с телефона.");
      this.setInvitationExpiry(details.expiry);
      this.timer(this.invitationRemaining());
      const { peer, offer, answer, transport } = details.hostname ?
        await dialInternet(details, this.controller.signal, this.workspaceMode, options.remember) : await dialRtc(details.key, {
        remember:options.remember,
        ...details, invitation: true, notebook: !options.phone, workspace: this.workspaceMode, cancel: this.controller.signal,
      });
      this.attach(peer, offer, answer, transport);
      return this.waitForApproval();
    }
    const scope = await prepare(options, this);
    const { endpoint, hostKey, bind, stun } = options;
    if (options.internet) {
      if (endpoint || hostKey || bind || stun) throw new Error("Выберите один режим сети.");
      return this.inviteInternet(scope);
    }
    if (endpoint ? (!hostKey || bind) : (hostKey || !bind || !addresses().includes(bind))) {
      throw new Error("Проверьте параметры сети.");
    }
    if (endpoint && serverOrigin(endpoint) !== endpoint) throw new Error("Проверьте сервер.");
    validateStun(stun);
    const credential = endpoint && await readPairKey(hostKey);
    this.controller.signal.throwIfAborted();
    const expiry = Math.floor((Date.now() + ttl) / 1000) * 1000;
    this.setInvitationExpiry(expiry);
    this.timer(this.invitationRemaining());
    const template = invitation(endpoint || "lan", stun, expiry);
    const [, random, time] = template.split("|");
    const key = inviteKey(random, time, stun || "");
    const report = status => {
      if (this.peer || this.closed) return;
      if (status === "ready") this.emit("inviting", { invite: template, scope, expiry });
      else if (status === "offline") this.emit("offline");
      else this.stop(status);
    };
    this.listener = await listenRtc(null, key, {
      bind, endpoint, hostKey: credential, stun, report,
      onChannel: (peer, offer, answer) => this.attach(peer, offer, answer),
    });
    if (this.closed) return this.listener.close();
    if (bind) this.emit("inviting", { invite: template.replace("|lan|", "|" + this.listener.target + "|"), scope, expiry });
  }
  inviteInternet(scope) {
    const renew = this.role === "host" && !this.phone && !this.link;
    const usedCodes = new Set();
    return hostInternet(this.controller.signal, (invite, expiry) => {
      const renewing = this.invitationExpiry !== undefined;
      this.setInvitationExpiry(expiry);
      this.pendingInvitation = invite;
      if (renew) {
        // The listener rotates the invitation without releasing its OpenTunnel route.
        clearTimeout(this.timeout);
        if (renewing) this.emit("starting", { internet: true, renewing: true });
      } else this.timer(this.invitationRemaining());
      if (this.phone || this.link) {
        this.emit("inviting", { invite, scope, expiry });
        return;
      }
      const show = shortCode => {
        if (!this.closed && !this.peer && this.pendingInvitation === invite && this.invitationRemaining() > 0) {
          this.emit("inviting", { invite, shortCode, scope, expiry });
        }
      };
      void publishShortCode(invite, this.controller.signal, usedCodes).then(
        show, () => show(undefined),
      );
    }, ({ peer, offer, answer, transport }) => {
      this.attach(peer, offer, answer, transport);
      if (this.phone) void this.waitForApproval().catch(() => this.stop("phoneError"));
    }, { phone: !!this.phone, renew, onAccept: () => {
      this.pendingInvitation = undefined;
      if (renew) this.timer(this.invitationRemaining());
    } })
      .catch(() => { if (!this.peer || this.transport === "relay") this.stop("internetError"); });
  }
  async waitForApproval() {
    if (this.closed) return;
    let approval = await peerLine(this.peer).catch(() => null);
    if (approval === "SAVE_PAIR_V1" && this.options.remember && this.devices?.data && !this.link) {
      if (!this.confirmed) await new Promise(resolve => {
        this.onConfirmed = resolve;
        this.controller.signal.addEventListener("abort",resolve,{once:true});
      });
      if (this.closed) return;
      this.peer.stdin.write(JSON.stringify(this.devices.data.self)+"\n");
      const {peer,key,sid}=JSON.parse(await peerLine(this.peer));
      this.devices.remember(peer,key,this.options,sid,this);
      this.peer.stdin.write("SAVED_V1\n");
      approval = await peerLine(this.peer);
    }
    if (this.workspaceMode) {
      if (approval !== "APPROVED_WORKSPACE_V1") return this.stop("workspaceMismatch");
      this.approved = true;
      return this.join();
    }
    this.hasDesktop = !this.phone && /^APPROVED_NOTES(_AGENT)?_FILES_MANAGER_DESKTOP_V1$/.test(approval);
    if (this.hasDesktop) approval = approval.replace("_DESKTOP", "");
    this.hasManager=!this.phone && /^APPROVED_NOTES(_AGENT)?_FILES_MANAGER_V1$/.test(approval);
    if(this.hasManager)approval=approval.replace("_MANAGER","");
    this.hasFiles = !this.phone && ["APPROVED_NOTES_FILES_V1","APPROVED_NOTES_AGENT_FILES_V1"].includes(approval);
    this.notebookAgent = !this.phone && ["APPROVED_NOTES_AGENT_V1","APPROVED_NOTES_AGENT_FILES_V1"].includes(approval);
    this.withBook = this.hasFiles || this.notebookAgent || (!this.phone && approval === "APPROVED_NOTES_V1");
    if (!this.withBook && approval !== "APPROVED") return this.stop();
    this.approved = true;
    this.join();
  }
  attach(peer, offer, answer, transport) {
    if (this.closed || this.peer) return peer.kill();
    if (this.invitationRemaining() <= 0) {
      peer.kill();
      return this.stop("expired");
    }
    this.listener?.seal();
    this.peer = peer;
    this.transport = transport;
    this.workspaceBinding = createHash("sha256").update(offer).update("\0").update(answer).digest("hex");
    if (this.role === "host") {
      const features = JSON.parse(offer);
      this.canRemember=!!this.devices?.data && !this.link && !this.phone && !this.options.endpoint && features.savePair===1;
      if (!!this.workspaceMode !== (features.agentWorkspace === 1)) return this.stop("workspaceMismatch");
      this.withBook = features.notebook === 1;
      this.hasFiles = this.withBook && features.files === 1;
      this.hasManager = this.hasFiles && features.manager === 1;
      this.hasDesktop = this.hasManager && features.desktop === 1 && !!this.full && process.platform === "win32";
      this.canGrantNotebook = !this.workspaceMode && this.withBook && features.notebookAgent === 1;
    }
    peer.stdout.once("end",()=>{ this.lost=true; });
    peer.once("close", () => { this.lost=true; this.stop(); });
    if (peer.exitCode !== null || peer.signalCode) return this.stop();
    if (this.link && !this.link.ask && !this.devices.data.ask) {
      void this.confirm().catch(()=>this.stop("failed"));
      return;
    }
    this.emit("verify", { code: fingerprint(offer, answer), canGrantNotebook: this.canGrantNotebook, transport,
      canRemember:!!this.canRemember });
  }
  async confirm(grantNotebook = false, remember = false) {
    if (this.closed || !this.peer || this.confirmed) return;
    if (this.invitationRemaining() <= 0) return this.stop("expired");
    this.confirmed = true;
    this.onConfirmed?.();
    if (this.role === "client") return this.join();
    if (remember && this.canRemember) {
      this.emit("waiting");
      this.peer.stdin.write("SAVE_PAIR_V1\n");
      const peer=JSON.parse(await peerLine(this.peer));
      const key=randomBytes(32).toString("base64url"), sid=randomUUID();
      this.peer.stdin.write(JSON.stringify({peer:this.devices.data.self,key,sid})+"\n");
      if (await peerLine(this.peer)!=="SAVED_V1" || this.closed) return this.stop("failed");
      this.devices.remember(peer,key,this.options,sid,this);
    }
    this.notebookAgent = this.canGrantNotebook && grantNotebook;
    const env = { ...process.env };
    if (this.workspaceMode && this.full) env.TR_WORKSPACE_CLIENT = "1";
    else delete env.TR_WORKSPACE_CLIENT;
    if (this.full && !this.workspaceMode && process.platform === "win32") {
      try {
        this.fullHelper = await startFullDesktop();
        if (this.closed) { this.fullHelper?.close(); return; }
        if (this.fullHelper) env.TR_FULL_DESKTOP_PIPE = this.fullHelper.pipe;
        else this.hasDesktop = false;
      } catch {
        this.hasDesktop = false;
      }
    }
    // Only the local host can create this session's private IPC channel.
    const stdio = ["pipe", "pipe", "pipe"];
    const browserPanel = this.workspaceMode && this.full && process.platform !== "android";
    if (this.notebookAgent || browserPanel) stdio.push("ipc");
    // Fixed MCP entry point, no shell, SSH forwarding or command supplied by the peer.
    const child = this.child = spawn(process.execPath, [...cli, "mcp", "--config", this.file, "--pair-hash", this.hash],
      { stdio, env, windowsHide: true });
    if (this.notebookAgent) {
      child.on("message", ({ text, requestId }) => {
        if (!this.closed && this.notebookAgent && noteText.safeParse(text).success) {
          this.book?.postAgent(text, requestId);
        }
      });
      child.once("disconnect", () => this.revokeNotebook());
    }
    child.stdin.on("error", () => this.stop());
    child.once("error", () => this.stop("failed"));
    child.once("close", code => this.stop(code ? "failed" : "closed"));
    const status = createInterface({ input: child.stderr });
    status.once("line", async line => {
      if (line !== "MCP_READY") return this.stop("failed");
      if (this.closed) return child.kill();
      if (this.workspaceMode) {
        this.peer.stdin.write("APPROVED_WORKSPACE_V1\n");
        this.emit("waiting");
        const ready = await peerLine(this.peer).catch(() => null);
        if (this.closed || ready !== "WORKSPACE_READY") return this.stop("workspaceMismatch");
        const channel = this.workspaceChannel(message => this.workspaceUi?.receive(message));
        channel.stdout.pipe(child.stdin); child.stdout.pipe(channel.stdin);
        this.workspaceUi = new WorkspaceUi({ channel, signal: this.controller.signal, display: this.workspaceDisplay,
          full: this.full, browser: browserPanel ? child : undefined, localControls: this.localControls });
        try {
          const url = await this.workspaceUi.start();
          const hello = await workspaceHello(this.workspaceBinding, this.workspaceScope);
          this.controller.signal.throwIfAborted();
          channel.sendWorkspace(hello);
          this.timer((this.full ? 12 * 60 : 60) * 60000);
          this.emit("connected", { workspace: true, workspaceUrl: url, full: !!this.full, transport: this.transport });
        } catch { this.stop("failed"); }
        return;
      }
      if (this.withBook) {
        this.peer.stdin.write("APPROVED_NOTES"+(this.notebookAgent?"_AGENT":"")+(this.hasFiles?"_FILES":"")+(this.hasManager?"_MANAGER":"")+(this.hasDesktop?"_DESKTOP":"")+"_V1\n");
        this.emit("waiting");
        const ready = await peerLine(this.peer).catch(() => null);
        if (this.closed || ready !== "NOTES_READY") return this.stop();
      } else this.peer.stdin.write("APPROVED\n");
      const channel = this.channel();
      channel.stdout.pipe(child.stdin);
      child.stdout.pipe(channel.stdin);
      this.timer((this.full ? 12 * 60 : 60) * 60000);
      this.emit("connected", {
        manager:!!this.manager, transfers:!!this.files, desktop: !!this.hasDesktop, full: !!this.full,
        notebook: this.withBook, notebookAgent: this.notebookAgent, transport: this.transport,
      });
    });
  }
  workspaceChannel(receive) {
    this.book = notebookStream(this.peer, this.role, () => {}, () => this.stop("failed"), false, undefined, undefined, undefined, receive);
    return this.book;
  }
  channel() {
    if (!this.withBook) return this.peer;
    if (this.hasFiles) this.startFiles(packet=>this.book.sendFile(packet));
    this.book = notebookStream(this.peer, this.role, (author, text, requestId) => {
      this.emit("note", { author, text });
      if (this.notebookAgent && this.child?.connected) {
        this.child.send({ author, text, requestId }, error => { if (error) this.revokeNotebook(); });
      }
    }, () => this.stop("failed"), this.notebookAgent, () => {
      this.notebookAgent = false;
      this.emit("notebookRevoked");
    }, this.files ? packet=>this.receiveFile(packet) : undefined,
    this.hasDesktop ? packet=>this.receiveDesktop(packet) : undefined);
    if (this.hasDesktop) {
      if (this.role === "host" && this.fullHelper) {
        this.desktopHost = new RemoteDesktopHost({
          helper: this.fullHelper,
          send: packet => this.book.sendDesktop(packet),
          writableLength: () => this.book.writableLength(),
        });
      } else if (this.role === "client") {
        this.desktopClient = new RemoteDesktopClient({
          send: packet => this.book.sendDesktop(packet),
          writableLength: () => this.book.writableLength(),
        });
      }
    }
    return this.book;
  }
  receiveDesktop(packet) {
    if (this.role === "host") this.desktopHost?.incoming(packet);
    else this.desktopClient?.incoming(packet);
  }
  receiveFile(packet){
    if(packet?.op==="fm")return this.manager?.incoming(packet);
    return this.files.receive(packet);
  }
  startFiles(send) {
    if(this.hasManager)this.manager=new FileManager({
      send, store:async()=>{throw new Error("denied")},
      report:result=>this.emit("managerEvent",{result})
    });
    this.files=new Transfers(send,transfer=>this.emit("transfer",{transfer}),this.controller.signal);
    return this.files;
  }
  async manage(command,request) {
    const manager=this.manager;
    if(!manager || this.closed)return;
    try{
      if(command.op==="share"){
        const rights=z.array(z.enum(["read","write","rename","delete"])).max(4);
        const {folder,peer,agent}=z.strictObject({op:z.literal("share"),folder:z.string().max(2048),peer:rights,agent:rights}).parse(command);
        this.agentManager?.abort();
        const scope=this.agentManager=new AbortController();
        manager.configure([],[]);
        manager.store=async()=>{throw new Error("denied")};
        let mcp;
        if(folder){
          const store=await desktopStore(folder);
          scope.signal.throwIfAborted();
          manager.store=store;
          manager.configure(peer,agent);
          if(agent.length){
            const key=await publishFiles(manager,scope.signal);
            mcp={command:process.execPath,args:[...cli,"manager-mcp"],env:{TR_TRANSFER_KEY:key}};
          }
        }
        if(!scope.signal.aborted)this.emit("managerResult",{request,mcp,result:{shared:true}});
        return;
      }
      const result=await manager.action(command);
      this.emit("managerResult",{request,result});
    }catch(error){this.emit("managerResult",{request,info:errorText(error)})}
  }
  async fileCommand(command) {
    if (!this.files || this.closed) return;
    try {
      const action=fileAction.parse(command);
      if(action.op!=="policy")return await this.files.action(action);
      this.agentFiles?.abort();
      const session=this.agentFiles=new AbortController();
      const policy=await this.files.configure(action);
      let mcp;
      if(policy.folder){
        const key=await publishFiles(this.files,session.signal);
        mcp={command:process.execPath,args:[...cli,"transfer-mcp"],env:{TR_TRANSFER_KEY:key}};
      }
      if(!session.signal.aborted)this.emit("filePolicy",{mcp});
    } catch {
      this.emit("fileError",{info:"Проверьте права, имя, доступ к папке и размер до 256 МиБ. Выберите новое имя для сохранения."});
    }
  }
  revokeNotebook() {
    if (this.closed || this.role !== "host" || !this.notebookAgent) return;
    this.notebookAgent = false;
    this.book?.revoke();
    if (this.child.connected) this.child.disconnect();
    this.emit("notebookRevoked");
  }
  post(text) {
    if (!this.closed) this.book?.post(text);
  }
  async join() {
    if (this.closed || !this.confirmed) return;
    if (!this.approved) return this.emit("waiting");
    if (this.phone) {
      this.timer(15 * 60000);
      void this.phone.open(this.peer).catch(() => this.stop("phoneError"));
      return;
    }
    if (this.workspaceMode) {
      this.timer(12 * 60 * 60000);
      const channel = this.workspaceChannel(message => { void this.workspaceServer?.receive(message); });
      this.workspaceServer = new WorkspaceLinkServer({ channel, binding: this.workspaceBinding, signal: this.controller.signal, fail: () => this.stop("failed") });
      this.peer.stdin.write("WORKSPACE_READY\n");
      this.emit("connected", { workspace: true, transport: this.transport });
      return;
    }
    this.timer((this.hasDesktop ? 12 * 60 : 60) * 60000);
    const ch = this.channel();
    let desktopInfo = null;
    if (this.desktopClient) {
      desktopInfo = await this.desktopClient.start().catch(() => null);
      if (this.closed) return;
    }
    void publishClient(ch, this.controller.signal, state => {
      if (this.withBook && state === "connected") this.peer.stdin.write("NOTES_READY\n");
      this.emit(state, {
        manager:!!this.manager, transfers:!!this.files,
        desktop: !!desktopInfo, desktopPort: desktopInfo?.port, desktopToken: desktopInfo?.token,
        notebook: this.withBook, notebookAgent: this.notebookAgent, transport: this.transport,
      });
    })
      .catch(() => this.stop("failed"));
  }
}

export async function panelEngine() {
  const lines = createInterface({ input: process.stdin });
  const send = data => process.stdout.write(JSON.stringify(data) + "\n");
  let session;
  const updates = new Updates(send);
  const devices = new Devices({ send, busy:()=>updates.preserve || (session && !session.closed), providers:()=>{
    const r=new WorkspaceRuntimes(workspaceDirectory());
    return ["Codex","OpenCode","Antigravity"].filter((_,i)=>r.available(["codex","opencode","agy"][i]));
  },start:(options,link)=>{
    const current=session=new PairSession(send,devices,link);
    void current.start(options).catch(()=>current.stop("failed"));
  }});
  const stop = () => { updates.close(); devices.close(); session?.stop(); lines.close(); process.stdin.pause(); };
  process.stdout.on("error", stop);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  send({ state: "ready", version: packageInfo.version, addresses: addresses(), mcp: { command: process.execPath, args: [...cli, "paired"] } });
  try {
    for await (const line of lines) {
      let action;
      try {
        if (line.length > 150000) throw new Error();
        action = request.parse(JSON.parse(line));
      } catch { session?.stop(); send({ state: "failed" }); continue; }
      if (action.action === "updateCheck") void updates.check(action.manual);
      else if (action.action === "updateDownload") void updates.download();
      else if (action.action === "updateInstall") {
        if (session && !session.closed || devices.link) updates.report("busy", { updateVersion: updates.staged?.version });
        else updates.install();
      }
      else if (action.action === "updateDiscard") void updates.discard();
      else if (updates.preserve) continue;
      else if (action.action==="devices") {
        await devices.ready;
        devices.command(action.command,action.preset);
      }
      else if (action.action === "stop") { devices.stop(); session?.stop(); }
      else if (action.action === "manager") void session?.manage(action.command,action.request);
      else if (action.action === "file") void session?.fileCommand(action.command);
      else if (action.action === "note") session?.post(action.text);
      else if (action.action === "confirm") void session?.confirm(action.notebookAgent,action.remember).catch(() => session?.stop("failed"));
      else if (action.action === "revokeNotebook") session?.revokeNotebook();
      else if (["sessions","bridge","observe","queue","decision"].includes(action.action)) session?.phone?.handle(action);
      else if ((!session || session.closed) && !devices.link) {
        devices.retry=null;
        const current = session = new PairSession(send,devices);
        void current.start(action).catch(() => current.stop(action.invite?.startsWith("TR2|") ? "internetError" : "failed"));
      }
    }
  } finally { stop(); }
}
