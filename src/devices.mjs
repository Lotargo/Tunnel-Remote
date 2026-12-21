import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync, realpathSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import * as opaque from "@serenity-kit/opaque";
import { DeviceNetwork } from "./device-network.mjs";

const idPattern = /^\d{12}$/;
const keyPattern = /^[\w-]{43}$/;
const device = z.strictObject({
  id: z.string().regex(idPattern),
  name: z
    .string()
    .trim()
    .min(1)
    .max(48)
    .regex(/^[^\p{C}]+$/u),
  os: z.enum(["Windows", "Android", "Linux"]),
});
const random = () => randomBytes(32).toString("base64url");
const hash = (data) => createHash("sha256").update(data).digest("hex");
const mode = (p) => [p.action, !!p.workspace].join("/");
const opposite = (p) => mode({ ...p, action: p.action === "host" ? "client" : "host" });
const keyOf = (session, kind) =>
  createHash("sha256")
    .update(kind === "pair" ? "tr-devices-pairing-v1" : "tr-devices-password-v1")
    .update(session)
    .digest("base64url");
const life = 60000;
const pairErrors = {
  disabled: "Нужно разрешить сопряжение по постоянному паролю на устройстве с паролем",
  ask: "Для сопряжения по паролю отключите обязательное ручное подтверждение на обоих устройствах",
  role: "Выберите совместимые роли и режим. Для взаимного доступа к ПК выберите «Хост» в обычном режиме на обоих ПК",
  grant: "Проверьте выбранные права и сохранённый проект или профиль",
  storage: "Не удалось сохранить доверенное устройство. Повторите сопряжение",
};

function mutualAccess(preset, peerRole) {
  if (peerRole === opposite(preset)) return false;
  // Two independently authorized desktop host grants allow either PC to initiate as a client.
  if (mode(preset) === "host/false" && peerRole === "host/false") return true;
}

function crypt(key, meta, payload, open = false) {
  const raw = open ? Buffer.from(payload, "base64url") : null;
  const iv = open ? raw.subarray(0, 12) : randomBytes(12);
  const cipher = (open ? createDecipheriv : createCipheriv)("aes-256-gcm", Buffer.from(key, "base64url"), iv);
  cipher.setAAD(Buffer.from(JSON.stringify(meta)));
  if (open) {
    cipher.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()]).toString());
  }
  const bytes = cipher.update(JSON.stringify(payload));
  return Buffer.concat([iv, cipher.final(), cipher.getAuthTag(), bytes]).toString("base64url");
}

// A grant is always selected locally. Never accept a path, project or privilege from a contact.
export function grant(options) {
  const workspace = !!options.workspace;
  if (options.action === "client") return { action: "client", workspace };
  if (options.action !== "host" || options.endpoint || options.hostKey || options.phone) throw Error();
  const result = { action: "host", workspace, ...(options.bind ? { bind: options.bind } : { internet: true }) };
  if (options.project) result.project = realpathSync(options.project);
  if (options.folder) result.folder = realpathSync(options.folder);
  else if (options.profile) {
    result.profile = realpathSync(options.profile);
    result.digest = hash(readFileSync(result.profile));
  } else if (options.full === true) result.full = true;
  else throw Error();
  return result;
}
function sameGrant(preset) {
  return (
    JSON.stringify(grant(preset)) === JSON.stringify(preset) &&
    (!preset.project || preset.project === realpathSync(process.cwd()))
  );
}
function grantAvailable(preset) {
  try {
    return sameGrant(preset);
  } catch {
    return false;
  }
}
function description(p) {
  if (!p) return "";
  const access =
    p.action === "client"
      ? p.workspace
        ? "Предоставление агентов"
        : "Клиент ПК"
      : p.folder
        ? "Чтение · " + p.folder
        : p.profile
          ? "MCP · " + p.profile
          : p.project
            ? "Файлы и команды"
            : "Полный доступ";
  if (p.project) return (p.full ? "Файлы и команды" : "Чтение") + " · " + p.project.split("/").pop();
  return access + (p.action === "host" && p.workspace ? " · ИИ" : "");
}
function register(password, id) {
  const serverSetup = opaque.server.createSetup();
  const a = opaque.client.startRegistration({ password });
  const b = opaque.server.createRegistrationResponse({ ...a, serverSetup, userIdentifier: id });
  const { registrationRecord } = opaque.client.finishRegistration({ ...a, ...b, password });
  return { serverSetup, registrationRecord };
}

export class Devices {
  constructor({ send, start, busy, providers = () => [], directory, network = DeviceNetwork, mobile = false }) {
    Object.assign(this, { send, start, busy, providers, network, mobile });
    this.dir = resolve(directory || process.env.TUNNEL_REMOTE_DATA_DIR || join(homedir(), ".tunnel-remote"));
    this.file = join(this.dir, "devices-v1.json");
    this.live = new Map();
    this.link = null;
    this.seen = new Map();
    this.auth = new Map();
    this.attempts = [];
    this.ready = opaque.ready;
  }
  open() {
    if (this.data) return;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try {
      this.data = JSON.parse(readFileSync(this.file, "utf8"));
      device.parse(this.data.self);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      const os = this.mobile ? "Android" : process.platform === "win32" ? "Windows" : "Linux";
      this.data = {
        self: {
          id: String(randomInt(100000000000, 1000000000000)),
          name: this.mobile ? "Android" : hostname().slice(0, 48),
          os,
        },
        contacts: {},
        history: [],
        enabled: false,
        ask: false,
        notify: true,
        reconnect: true,
      };
      this.save();
    }
    this.timer = setInterval(() => this.tick(), 3000);
    if (this.data.enabled) this.listen();
    this.show();
  }
  save(data = this.data) {
    const temp = this.file + "." + randomUUID();
    writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
    renameSync(temp, this.file);
  }
  log(id, event) {
    this.data.history.unshift({ id, event, time: Date.now() });
    this.data.history.length = Math.min(40, this.data.history.length);
    this.save();
  }
  listen() {
    if (this.net) return;
    this.net = new this.network(
      this.data.self.id,
      (packet, source) => this.receive(packet, source),
      () => {
        this.show();
        if (this.net?.connected) this.refresh();
      },
    );
    this.refresh();
  }
  show(info, extra = {}) {
    if (!this.data || this.closed) return;
    const d = this.data;
    const rows = Object.values(d.contacts).map(({ peer, preset, last, mutual }) => {
      const current = this.live.get(peer.id);
      const state =
        this.link?.id === peer.id
          ? this.link.connected
            ? "Подключено"
            : "Подключение"
          : this.retry?.id === peer.id
            ? "Переподключение"
            : current?.busy
              ? "Занято"
              : current
                ? "В сети"
                : "Не в сети";
      return {
        ...peer,
        status: state,
        last: current?.time || last || 0,
        access: (mutual ? "Взаимный доступ · Права на этом ПК · " : "") + description(preset),
        agents: current?.agents || [],
      };
    });
    this.send({
      state: "devices",
      book: {
        ...d.self,
        enabled: d.enabled,
        ask: d.ask,
        notify: d.notify,
        reconnect: d.reconnect,
        online: !!this.net?.connected,
        local: !!this.net?.local,
        permanent: !!d.password,
        passwordPairing: d.password?.pairing === true,
        temporaryScope: description(this.temp?.preset),
        permission: description(d.password?.preset),
        temporary: this.temp?.expires || 0,
        contacts: rows,
        history: d.history.slice(0, 12),
        pending: !!this.link || !!this.retry,
        info,
        ...extra,
      },
    });
  }
  command(msg, options) {
    try {
      this.open();
      const d = this.data;
      const { op, id, password } = msg;
      if (op === "visible") {
        this.visible = !!msg.visible;
        if (this.visible) {
          this.cloudPing = Date.now();
          this.refresh();
        }
        return;
      }
      if (op === "open") return;
      if (op === "refresh") return this.refresh();
      if (op === "settings") {
        d.self = device.parse({ ...d.self, name: msg.name });
        for (const k of ["ask", "notify", "reconnect", "enabled"]) if (typeof msg[k] === "boolean") d[k] = msg[k];
        if (!d.reconnect) this.retry = null;
        if (d.ask && this.link?.kind === "pair" && !this.link.enrollment?.saved) {
          this.stop(pairErrors.ask);
        }
        if (d.enabled) this.listen();
        else {
          this.stop();
          this.net?.close();
          this.net = null;
          this.live.clear();
          this.temp = null;
          this.auth.clear();
        }
        this.save();
        return this.show("Настройки сохранены");
      }
      if (op === "cancel") {
        if (this.link?.kind === "pair" && this.link.enrollment?.saved) {
          this.tell(this.link.id, "revoked");
          this.rollbackPair(this.link);
        }
        this.stop();
        return this.show("Отключено");
      }
      if (op === "passwordPairing") {
        if (!d.password || typeof msg.enabled !== "boolean") throw Error();
        const password = { ...d.password, pairing: msg.enabled };
        this.save({ ...d, password });
        d.password = password;
        this.auth.clear();
        const link = this.link;
        if (!msg.enabled && link?.kind === "pair" && !link.initiator && !link.enrollment?.saved) this.stop();
        return this.show(msg.enabled ? "Сопряжение по постоянному паролю разрешено" : "Сопряжение по паролю отключено");
      }
      if (op === "clearPassword" || op === "clearTemp") {
        const kind = op === "clearTemp" ? "temp" : "password";
        const link = this.link;
        if (
          link?.kind === kind ||
          (kind === "password" && link?.kind === "pair" && !link.initiator && !link.enrollment?.saved)
        ) this.stop();
        if (kind === "temp") this.temp = null;
        else delete d.password;
        this.auth.clear();
        this.save();
        return this.show("Пароль отключён");
      }
      if (op === "password" || op === "temp") {
        if (this.busy() || this.link) throw Error();
        const preset = grant(options);
        const value =
          op === "temp" ? randomBytes(9).toString("base64url") : z.string().min(12).max(128).parse(password);
        const record = { preset, ...register(value, d.self.id) };
        this.auth.clear();
        if (op === "temp") this.temp = { ...record, expires: Date.now() + 600000 };
        else d.password = { ...record, pairing: true };
        d.enabled = true;
        this.save();
        this.listen();
        return this.show("Доступ · " + description(preset), op === "temp" ? { code: value } : {});
      }
      if (typeof id !== "string" || !idPattern.test(id) || id === d.self.id) throw Error();
      const entry = d.contacts[id];
      if (op === "forget" && entry) {
        if (this.link?.id === id || this.retry?.id === id) this.stop();
        this.tell(id, "revoked");
        delete d.contacts[id];
        this.live.delete(id);
        this.log(id, "Доверие отозвано");
        return this.show("Устройство удалено");
      }
      if (this.link || this.busy()) return this.show("Сначала завершите текущую сессию");
      this.retry = null;
      if (op === "connect" && entry && d.enabled) return this.dial(id, entry);
      if (op === "login" || op === "pair") {
        const preset = grant(options);
        const value = z.string().min(1).max(128).parse(password);
        const kind = op === "pair" ? "pair" : msg.temporary === true ? "temp" : "password";
        if (kind === "pair") {
          if (msg.temporary === true) return this.show("Для сопряжения нужен постоянный пароль");
          if (d.ask) return this.show(pairErrors.ask);
          if (!grantAvailable(preset)) return this.show(pairErrors.grant);
        }
        const login = opaque.client.startLogin({ password: value });
        this.listen();
        const link = this.begin(id, randomUUID(), preset, null, kind, true);
        link.login = { ...login, password: value };
        this.transmit(id, "login", link.sid, { kind, request: login.startLoginRequest });
        return;
      }
      throw Error();
    } catch {
      this.show("Проверьте ID, настройки, пароль (от 12 символов) и выбранный доступ.");
    }
  }
  remember(peer, key, options, sid, pair) {
    if (!z.uuid().safeParse(sid).success) throw Error();
    const preset = grant(options);
    this.saveContact(peer, key, preset);
    this.link = {
      id: peer.id,
      key,
      preset,
      sid,
      kind: "saved",
      pair,
      initiator: options.action === "client",
      until: Date.now() + life,
    };
    this.listen();
    this.show();
  }
  saveContact(peer, key, preset, mutual = false) {
    const d = this.data;
    peer = device.parse(peer);
    if (peer.id === d.self.id || typeof key !== "string" || !keyPattern.test(key)) throw Error();
    const now = Date.now();
    const contact = { peer, key, preset, last: now, ...(mutual ? { mutual: true } : {}) };
    const next = {
      ...d,
      enabled: true,
      contacts: { ...d.contacts, [peer.id]: contact },
      history: [{ id: peer.id, event: "Сопряжение · " + description(preset), time: now }, ...d.history.slice(0, 39)],
    };
    this.save(next);
    Object.assign(d, next);
    this.live.delete(peer.id);
  }
  transmit(to, type, sid, data, key, local = false) {
    const from = this.data.self.id,
      at = Date.now(),
      nonce = randomUUID();
    const payload = key ? crypt(key, [from, to, type, sid, at, nonce], data) : data;
    this.net?.send({ from, to, type, sid, at, nonce, payload }, local);
  }
  tell(id, op, local = false) {
    const entry = this.data.contacts[id];
    if (!entry || !this.data.enabled) return;
    const agents = entry.preset.action === "client" && entry.preset.workspace ? this.providers() : [];
    this.transmit(
      id,
      "status",
      randomUUID(),
      { op, busy: !!this.link || this.busy(), agents, name: this.data.self.name },
      entry.key,
      local,
    );
  }
  refresh() {
    if (this.data.enabled) for (const id of Object.keys(this.data.contacts)) this.tell(id, "ping");
    this.show();
  }
  begin(id, sid, preset, key, kind, initiator) {
    this.link = { id, sid, preset, key, kind, initiator, until: Date.now() + 120000 };
    this.show("Подключение к " + id + "…");
    return this.link;
  }
  dial(id, entry) {
    this.listen();
    const preset = entry.mutual ? { action: "client", workspace: false } : entry.preset;
    const l = this.begin(id, randomUUID(), preset, entry.key, "saved", true);
    this.transmit(id, "knock", l.sid, { role: mode(preset) }, entry.key);
  }
  sendPair(link, type, payload) {
    link.pairPacket = { type, payload, next: Date.now() + 6000, retries: 0 };
    this.transmit(link.id, type, link.sid, payload, link.key);
  }
  finishPair(link) {
    this.link = null;
    this.tell(link.id, "ping");
    this.show("Устройство добавлено · " + this.data.contacts[link.id].peer.name);
  }
  rejectPair(link, reason) {
    this.transmit(link.id, "deny", link.sid, { reason }, link.key);
    this.stop(pairErrors[reason], false);
  }
  pairingPolicy(preset, incoming) {
    const d = this.data;
    if (incoming && (d.password?.pairing !== true || d.password.preset !== preset)) return "disabled";
    if (d.ask) return "ask";
    if (!grantAvailable(preset)) return "grant";
  }
  rollbackPair(link) {
    const d = this.data;
    const enrollment = link.enrollment;
    if (!enrollment?.saved || d.contacts[link.id]?.key !== enrollment.key) return;
    const contacts = { ...d.contacts };
    if (enrollment.previous) contacts[link.id] = enrollment.previous;
    else delete contacts[link.id];
    const next = {
      ...d,
      contacts,
      history: [{ id: link.id, event: "Сопряжение отменено", time: Date.now() }, ...d.history.slice(0, 39)],
    };
    this.save(next);
    Object.assign(d, next);
    this.live.delete(link.id);
  }
  pairStep(link, type, msg) {
    const d = this.data;
    if (link.enrollment?.saved) return;
    const reason = this.pairingPolicy(link.preset, !link.initiator);
    if (reason) return this.rejectPair(link, reason);
    if (type === "pair-offer" && link.initiator && !link.enrollment) {
      const peer = device.parse(msg.peer);
      if (
        peer.id !== link.id || typeof msg.key !== "string" || !keyPattern.test(msg.key) ||
        typeof msg.challenge !== "string" || !keyPattern.test(msg.challenge)
      ) return;
      const mutual = mutualAccess(link.preset, msg.role);
      if (mutual === undefined) return this.rejectPair(link, "role");
      link.enrollment = { peer, mutual, key: msg.key, challenge: msg.challenge };
      this.sendPair(link, "pair-ready", { peer: d.self, role: mode(link.preset), challenge: msg.challenge });
      return;
    }
    const enrollment = link.enrollment;
    if (!enrollment || msg.challenge !== enrollment.challenge) return;
    if (type === "pair-ready" && !link.initiator) {
      const peer = device.parse(msg.peer);
      if (peer.id !== link.id) return;
      const mutual = mutualAccess(link.preset, msg.role);
      if (mutual === undefined) return this.rejectPair(link, "role");
      enrollment.previous = d.contacts[link.id];
      try {
        this.saveContact(peer, enrollment.key, link.preset, mutual);
      } catch {
        return this.rejectPair(link, "storage");
      }
      enrollment.saved = true;
      this.sendPair(link, "pair-saved", { challenge: enrollment.challenge });
      return this.show("Устройство сохранено. Ждём завершения сопряжения");
    }
    if (type === "pair-saved" && link.initiator) {
      try {
        this.saveContact(enrollment.peer, enrollment.key, link.preset, enrollment.mutual);
      } catch {
        return this.rejectPair(link, "storage");
      }
      this.finishPair(link);
    }
  }
  receive(packet, source) {
    try {
      const { from, to, type, sid, nonce, at, payload } = packet,
        d = this.data;
      if (
        this.closed ||
        to !== d.self.id ||
        typeof from !== "string" ||
        !idPattern.test(from) ||
        from === to ||
        !Number.isSafeInteger(at) ||
        Math.abs(Date.now() - at) > life ||
        this.seen.has(nonce) ||
        !z.uuid().safeParse(nonce).success ||
        !z.uuid().safeParse(sid).success
      )
        return;
      const link = this.link;
      const matched = link?.id === from && link.sid === sid;
      if (type === "login" || type === "response" || type === "finish") {
        this.passwordStep(from, sid, type, payload, matched);
        return;
      }
      const entry = d.enabled && d.contacts[from];
      const lateStop = type === "bye" && this.retry?.id === from && this.retry.sid === sid;
      const key = type === "status" || type === "knock" || lateStop ? entry?.key : matched && link.key;
      if (!key || typeof payload !== "string") return;
      const msg = crypt(key, [from, to, type, sid, at, nonce], payload, true);
      this.seen.set(nonce, Date.now());
      if (lateStop) {
        this.retry = null;
        this.show("Соединение завершено");
        return;
      }
      if (source) this.net.routes.set(from, source);
      // The new key also allows the initiator to resume immediately if the final status packet is lost.
      if (
        link?.kind === "pair" && link.id === from && link.enrollment?.saved && entry?.key === link.enrollment.key &&
        (type === "knock" || (type === "status" && ["ping", "pong", "update"].includes(msg.op)))
      ) {
        this.finishPair(link);
      }
      if (type === "status") {
        if (msg.op === "revoked") {
          if (matched || this.link?.id === from || this.retry?.id === from) this.stop();
          delete d.contacts[from];
          this.live.delete(from);
          this.log(from, "Доверие отозвано на другом устройстве");
          return this.show();
        }
        if (!["pong", "ping", "off", "update"].includes(msg.op)) return;
        const old = this.live.get(from);
        if (msg.op === "off") {
          this.live.delete(from);
          this.net.routes.delete(from);
        } else {
          const peer = device.parse({ ...entry.peer, name: msg.name });
          const agents = z
            .array(z.enum(["Codex", "OpenCode", "Antigravity"]))
            .max(3)
            .parse(msg.agents);
          this.live.set(from, { agents, time: Date.now(), busy: msg.busy === true, local: !!source });
          entry.peer = peer;
          if (!entry.last || Date.now() - entry.last > 60000) {
            entry.last = Date.now();
            this.save();
          }
          if (msg.op === "ping") this.tell(from, "pong", !!source);
          if (!old && d.notify) return this.show(undefined, { alert: peer.name + " в сети" });
        }
        this.show();
        return;
      }
      if (type === "knock") {
        if (this.busy() || this.link || msg.role !== opposite(entry.preset)) {
          this.transmit(from, "deny", sid, {}, key);
          return;
        }
        const incoming = this.begin(from, sid, entry.preset, key, "saved", false);
        incoming.challenge = random();
        this.transmit(
          from,
          "accept",
          sid,
          { challenge: incoming.challenge, role: mode(entry.preset), ask: d.ask },
          key,
        );
        return;
      }
      if (!matched) return;
      if (link.kind === "pair" && (type === "deny" || type === "bye")) {
        if (link.enrollment?.saved) this.rollbackPair(link);
        const reason = type === "deny" && Object.hasOwn(pairErrors, msg.reason) ? pairErrors[msg.reason] : "Сопряжение отменено";
        return this.stop(reason, false);
      }
      if (type === "deny" || type === "bye")
        return this.stop(type === "deny" ? "Устройство занято или права изменены" : "Сеанс завершён", false);
      if (link.kind === "pair") return this.pairStep(link, type, msg);
      if (type === "accept" && link.initiator && !link.accepted) {
        if (msg.role !== opposite(link.preset)) return this.stop("Роли устройств не совпадают");
        link.accepted = true;
        link.ask = d.ask || msg.ask === true;
        this.transmit(from, "ready", sid, { challenge: msg.challenge, ask: link.ask }, key);
        this.launch(link);
      } else if (type === "ready" && !link.initiator && !link.accepted && msg.challenge === link.challenge) {
        link.accepted = true;
        link.ask = d.ask || msg.ask === true;
        this.launch(link, link.invite);
      } else if (
        type === "invite" &&
        link.preset.action === "client" &&
        typeof msg.invite === "string" &&
        /^TR[12]\|/.test(msg.invite)
      ) {
        link.invite = msg.invite;
        if (link.accepted) this.launch(link, msg.invite);
      }
    } catch {
      /* Invalid, expired or unauthenticated traffic has no authority. */
    }
  }
  passwordStep(id, sid, type, data, matched) {
    const d = this.data;
    const link = this.link;
    if (type === "response") {
      if (!matched || !link.login || link.key || typeof data !== "string") return;
      const result = opaque.client.finishLogin({ ...link.login, loginResponse: data });
      delete link.login;
      if (!result) return this.stop("Проверьте пароль и тип доступа");
      link.key = keyOf(result.sessionKey, link.kind);
      this.transmit(id, "finish", sid, result.finishLoginRequest);
      return;
    }
    if (!d.enabled || this.busy() || link) return;
    if (type === "login") {
      const { kind, request } = data;
      let record;
      if (kind === "password" || kind === "pair") record = d.password;
      else if (kind === "temp" && this.temp?.expires > Date.now()) record = this.temp;
      if (!record || typeof request !== "string" || this.auth.has(sid) || this.attempts.length >= 6) return;
      this.attempts.push(Date.now());
      const { loginResponse, serverLoginState } = opaque.server.startLogin({
        userIdentifier: d.self.id,
        serverSetup: record.serverSetup,
        registrationRecord: record.registrationRecord,
        startLoginRequest: request,
      });
      this.auth.set(sid, { id, kind, record, serverLoginState, expires: Date.now() + life });
      this.transmit(id, "response", sid, loginResponse);
    } else {
      const state = this.auth.get(sid);
      if (!state || state.id !== id || state.expires < Date.now() || typeof data !== "string") return;
      this.auth.delete(sid);
      if (state.kind === "temp" && (state.record !== this.temp || this.temp.expires <= Date.now())) return;
      if (state.kind !== "temp" && state.record !== d.password) return;
      const result = opaque.server.finishLogin({
        serverLoginState: state.serverLoginState,
        finishLoginRequest: data,
      });
      if (!result) return;
      if (state.kind === "temp") this.temp = null;
      this.auth.clear();
      const key = keyOf(result.sessionKey, state.kind);
      if (state.kind === "pair") {
        const reason = this.pairingPolicy(state.record.preset, true);
        if (reason) return this.transmit(id, "deny", sid, { reason }, key);
        const l = this.begin(id, sid, state.record.preset, key, state.kind, false);
        const enrollment = l.enrollment = { challenge: random(), key: random() };
        this.sendPair(l, "pair-offer", {
          peer: d.self, role: mode(l.preset), challenge: enrollment.challenge, key: enrollment.key,
        });
        return;
      }
      const l = this.begin(id, sid, state.record.preset, key, state.kind, false);
      l.challenge = random();
      this.transmit(id, "accept", sid, { role: mode(l.preset), challenge: l.challenge, ask: d.ask }, l.key);
    }
  }
  launch(link, invite) {
    if (link.started || (link.preset.action === "client" && !invite)) return;
    try {
      const p = link.preset;
      if (!sameGrant(p)) {
        return this.stop("Откройте сохранённый проект или выполните сопряжение заново");
      }
      link.started = true;
      this.start({ ...p, invite }, link);
    } catch {
      this.stop("Сохранённый профиль недоступен. Проверьте проект и права.");
    }
  }
  announce(invite) {
    const l = this.link;
    if (l?.accepted) this.transmit(l.id, "invite", l.sid, { invite }, l.key);
  }
  connected() {
    const l = this.link;
    if (l) {
      this.retry = null;
      l.connected = true;
      this.log(l.id, "Подключено · " + description(l.preset));
    }
    this.refreshStatus();
  }
  refreshStatus() {
    if (!this.data) return;
    for (const id of Object.keys(this.data.contacts)) this.tell(id, "update");
    this.show();
  }
  ended(unexpected) {
    const l = this.link;
    this.link = null;
    if (l) {
      if (
        unexpected &&
        l.initiator &&
        l.kind === "saved" &&
        this.data.reconnect &&
        this.data.enabled &&
        (l.connected || this.retry) &&
        this.data.contacts[l.id]
      ) {
        this.retry ??= { id: l.id, count: 0, sid: l.sid };
        this.retry.next = Date.now() + 5000;
      }
      this.log(l.id, unexpected ? "Связь потеряна" : "Отключено");
    }
    this.refreshStatus();
  }
  stop(message, notify = true) {
    this.retry = null;
    const link = this.link;
    if (notify && link?.key) this.transmit(link.id, "bye", link.sid, {}, link.key);
    if (link?.pair) link.pair.stop();
    else if (link?.kind === "pair") {
      this.link = null;
      this.refreshStatus();
    } else if (link) this.ended(false);
    this.show(message);
  }
  tick() {
    const now = Date.now();
    for (const [k, v] of this.seen) if (now - v > 2 * life) this.seen.delete(k);
    for (const [k, v] of this.auth) if (v.expires <= now) this.auth.delete(k);
    this.attempts = this.attempts.filter((t) => now - t < life);
    if (this.temp?.expires <= now) {
      this.temp = null;
      this.show("Временный пароль истёк");
    }
    const pairing = this.link?.kind === "pair" ? this.link : null;
    if (pairing?.pairPacket && now < pairing.until && pairing.pairPacket.next <= now && pairing.pairPacket.retries < 3) {
      const message = pairing.pairPacket;
      message.next = now + 6000;
      message.retries++;
      this.transmit(pairing.id, message.type, pairing.sid, message.payload, pairing.key);
      if (pairing.enrollment?.saved) this.tell(pairing.id, "ping");
    }
    if (this.link && !this.link.connected && this.link.until < now) {
      if (pairing?.enrollment?.saved) {
        // The peer may have saved the contact before losing its last status packet.
        this.link = null;
        this.refreshStatus();
        return this.show("Устройство сохранено. Проверьте связь на другом устройстве");
      }
      const retry = this.retry;
      this.stop("Устройство не ответило. Проверьте доступ и сеть.");
      if (retry) {
        this.retry = retry;
        retry.next = now + 4000;
      }
    }
    if (this.retry && !this.link && !this.busy() && now > this.retry.next) {
      const { id } = this.retry;
      if (++this.retry.count > 3 || !this.data.contacts[id]) {
        this.retry = null;
        this.show("Не удалось восстановить связь");
      } else this.dial(id, this.data.contacts[id]);
    }
    if (!this.data.enabled) return;
    for (const [id, live] of this.live)
      if (now - live.time > (live.local ? 32000 : 155000)) {
        this.live.delete(id);
        this.net?.routes.delete(id);
        this.show();
      }
    if (!this.localPing || now - this.localPing >= 12000) {
      this.localPing = now;
      for (const id of Object.keys(this.data.contacts)) this.tell(id, "ping", true);
    }
    if (this.visible && (!this.cloudPing || now - this.cloudPing >= 60000)) {
      this.cloudPing = now;
      for (const id of Object.keys(this.data.contacts)) if (!this.live.get(id)?.local) this.tell(id, "ping");
    }
  }
  close() {
    this.closed = true;
    clearInterval(this.timer);
    this.stop();
    this.net?.close();
  }
}
