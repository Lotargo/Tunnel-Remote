"use strict";

const $ = id => document.getElementById(id);
const input = $("input"), ticket = $("ticket"), pairAction = $("pairAction");
const native = (task, value = "") => Phone.request(task, value);
const rings = $("rings");
for (let i = 0; i <= 20; i++) {
  const t = i / 20, r = 85 - 46 * Math.sin(Math.PI * t);
  const el = document.createElementNS(rings.namespaceURI, "ellipse");
  el.setAttribute("rx", r * .55);
  el.setAttribute("ry", r);
  el.setAttribute("transform", "translate(" + (62 + t * 318) + " 90) rotate(" + (22 * (1 - 2 * t)) + ")");
  rings.append(el);
}

let connection, pending = null, lastAnswer = "", noticeTimer;
function notice(message) {
  $("notice").textContent = message;
  $("notice").hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { $("notice").hidden = true; }, 6500);
}
function display(id) {
  if (["screen", "settings", "pairing"].includes(id)) $("notice").hidden = true;
  for (const article of document.querySelectorAll("article")) article.hidden = article.id !== id;
  document.querySelector("footer").hidden = ["settings", "pairing", "screen"].includes(id);
  $("more").disabled = id === "pairing";
  $("pc").disabled = id === "pairing";
  if (id !== "conversation") scrollTo(0, 0);
}
function back() { display($("history").childElementCount ? "conversation" : "home"); }
function update() {
  const linked = !!connection?.approved;
  $("pc").textContent = linked ? "Отключить ПК" : "Подключить ПК";
  $("status").textContent = !linked ? "На устройстве" : routeName(connection) + (connection.device ?
    " · Запросы к устройству включены" : " · Запросы к устройству выключены");
  $("stopAuto").hidden = !linked || !connection.auto;
  $("stopAuto").textContent = linked && connection.auto ? "Включить подтверждения · " + connection.auto : "";
  renderActivity();
  $("send").hidden = !linked;
  $("send").disabled = !!pending;
  $("cancel").hidden = !pending;
  $("clear").hidden = !!pending;
  for (const id of ["speak", "save", "share"]) $(id).hidden = !lastAnswer || !!pending;
}
function message(label, text) {
  display("conversation");
  const history = $("history");
  if (label) {
    const title = document.createElement("small");
    title.textContent = label;
    history.append(title);
    lastAnswer = text;
    $("suggest").hidden = true;
  }
  const p = document.createElement("p");
  p.textContent = text;
  if (!label) p.className = "user";
  history.append(p);
  while (history.childElementCount > 40) history.firstChild.remove();
  update();
  requestAnimationFrame(() => scrollTo(0, document.body.scrollHeight));
}

function run(text) {
  if (!text) return input.focus();
  const item = command(text);
  if (!item) return notice(connection?.approved ? "Нажмите «На ПК», чтобы спросить агента." :
    "Не узнал команду. Примеры есть в настройках. Для свободного вопроса подключите ПК.");
  input.blur();
  if (item.text) return notice(item.text);
  if (item.kind === "screen") return display("screen");
  if (["date", "time", "battery"].includes(item.kind)) {
    message("", text);
    input.value = "";
  }
  if (item.kind === "time") return message("На устройстве", new Date().toLocaleTimeString("ru-RU", { hour:"2-digit", minute:"2-digit" }));
  if (item.kind === "date") return message("На устройстве", new Date().toLocaleDateString("ru-RU", { weekday:"long", day:"numeric", month:"long" }));
  native(item.kind, item.value);
}

$("more").onclick = () => $("settings").hidden ? display("settings") : back();
for (const el of document.querySelectorAll("[data-back]")) el.onclick = back;
for (const el of document.querySelectorAll("[data-tool]")) el.onclick = () => {
  if (el.dataset.tool === "screen") display("screen");
  else native(el.dataset.tool);
};
$("screenRole").onclick = () => native("role");
$("analyze").onclick = () => native("analyze", input.value);
$("share").onclick = () => native("share", lastAnswer);
$("role").onclick = () => native("role");
$("file").onclick = () => native("file");
$("voice").onclick = () => native("voice");
$("speak").onclick = () => native("speak", lastAnswer);
$("save").onclick = () => native("save", lastAnswer);
$("download").onclick = saveAttachment;
$("run").onclick = () => run(input.value.trim());
$("clear").onclick = () => {
  $("history").replaceChildren();
  lastAnswer = "";
  showFile(null);
  $("suggest").hidden = true;
  display("home");
  update();
};
for (const button of $("examples").children) button.onclick = () => run(button.textContent);

function renderAuto() {
  const pkg = connection?.auto;
  $("chooseAuto").hidden = $("autoHelp").hidden = !$("allowDevice").checked;
  $("chooseAuto").textContent = pkg ? "Вернуть подтверждения" : "Без подтверждений";
  $("autoHelp").textContent = pkg ? pkg + " · Запуск, команды панели и заряд до отключения ПК. Вызовите помощника жестом после запуска." : "Выберите одно приложение до отключения ПК.";
}
function revokeAuto() {
  Phone.revokeAuto();
  if (connection) connection.auto = "";
  renderAuto();
  update();
}
$("allowDevice").onchange = () => {
  if (!$("allowDevice").checked) revokeAuto();
  else renderAuto();
};
$("chooseAuto").onclick = () => {
  if (!connection || connection.approved || !$("allowDevice").checked) return;
  if (connection.auto) revokeAuto();
  else native("chooseAuto");
};
$("stopAuto").onclick = revokeAuto;

function disconnect(reason) {
  FolderManager.reset();
  resetFiles();
  cancelDevice();
  incoming = null;
  const c = connection;
  connection = null;
  if (pending) {
    endActivity("Связь прервана");
    if (!input.value) input.value = pending.text;
    pending = null;
    message("На устройстве", "Связь прервана. Задача на ПК могла продолжиться.");
  }
  pending = null;
  ticket.textContent = "";
  $("pcInvite").value = "";
  $("suggest").hidden = true;
  c?.pc?.close();
  Phone.disconnect();
  back();
  update();
  if (reason) notice(reason);
}

$("pc").onclick = () => {
  if (connection) return disconnect("ПК отключён.");
  display("pairing");
  $("deviceOption").hidden = $("deviceHelp").hidden = true;
  $("allowDevice").checked = false;
  renderAuto();
  $("pairTitle").textContent = "Подключение к ПК";
  $("pairHint").textContent = "На ПК откройте Tunnel Remote → Телефон → Создать приглашение. Вставьте строку сюда. Общая сеть Wi-Fi не нужна.";
  const field = $("pcInvite");
  field.hidden = $("localPair").hidden = false;
  ticket.className = "";
  $("cancelPair").textContent = "Отмена";
  pairAction.textContent = "Подключиться через интернет";
  pairAction.hidden = false;
  pairAction.onclick = () => {
    const invite = field.value.trim();
    if (!invite.startsWith("TRP1|")) return notice("Вставьте приглашение из вкладки «Телефон» на ПК.");
    field.blur();
    field.value = "";
    field.hidden = $("localPair").hidden = pairAction.hidden = true;
    connection = {internet:true, decoder:new TextDecoder(), buffer:""};
    $("pairTitle").textContent = "Подключаем ПК";
    $("pairHint").textContent = "Проверяем WebRTC. Если прямой канал недоступен, подключимся через OpenTunnel.";
    native("internet", invite);
  };
  $("localPair").onclick = () => native("pair");
};
$("cancelPair").onclick = () => disconnect();

function routeName(c) { return c.route === "relay" ? "Ретранслятор OpenTunnel" : "Напрямую через WebRTC"; }

function verify(c) {
  if (connection !== c || !c.code || c.dc?.readyState !== "open" || c.approved) return;
  $("pairTitle").textContent = "Сверьте код";
  $("pairHint").textContent = routeName(c) + ". Если код на вашем ПК совпадает, подтвердите обмен сообщениями на обоих устройствах. Доступ действует до 15 минут.";
  ticket.className = "code";
  ticket.textContent = c.code.slice(0, 3) + " " + c.code.slice(3);
  $("cancelPair").textContent = "Отклонить";
  $("deviceOption").hidden = $("deviceHelp").hidden = false;
  pairAction.hidden = false;
  pairAction.textContent = "Разрешить обмен";
  pairAction.onclick = () => {
    if (connection !== c || c.approved || c.dc.readyState !== "open") return;
    c.device = $("allowDevice").checked;
    if (!c.device) c.auto = "";
    Phone.sealAccess(!!c.auto);
    c.approved = true;
    try { c.dc.send("APPROVED\n"); }
    catch { return disconnect("Соединение с ПК закрыто."); }
    ticket.textContent = "";
    back();
    update();
    notice(c.device ? "Запросы устройства включены до отключения ПК." : "Введите вопрос и нажмите «На ПК».");
  };
}

function receive(event, data) {
  switch (event) {
    case "managerRoot": case "managerData": return FolderManager.event(event,data);
    case "filePicked": return pickedFile(JSON.parse(data));
    case "fileSaved":
      if(data==="ok")stopFile("Файл сохранён",false);
      else notice("Не удалось записать файл. Выберите другое место.");
      return;
    case "fileNotice": return notice(data);
    case "auto":
      if (!connection || (data && (connection.approved || !$("allowDevice").checked))) return;
      connection.auto = data;
      renderAuto();
      update();
      return;
    case "device": return deviceReply(data);
    case "screenMode":
      $("screenRole").hidden = data === "text";
      $("screenRole").textContent = data === "active" ? "Настройки ассистента" : "Выбрать ассистента";
      $("screenHelp").textContent = data === "text" ? "На этой версии Android доступен разбор выделенного текста." :
        (data === "active" ? "" : data === "upgrade" ?
          "Для обновления роли выберите «Нет», затем снова Tunnel Assistant. " :
          "Выберите Tunnel Assistant системным помощником. ") +
        "Откройте нужное приложение, вызовите помощника системным жестом и нажмите «Разобрать экран». Разрешите использование текста экрана в настройках ассистента. Некоторые окна скрывают данные.";
      return;
    case "role":
      $("role").textContent = data === "held" ? "Системный ассистент выбран" : "Выбрать ассистента";
      return;
    case "voice":
      input.value = data.slice(0, 8000);
      return run(input.value.trim());
    case "draft":
      back();
      input.value = data.slice(0, 8000);
      return notice("Черновик готов. Проверьте текст перед отправкой.");
    case "result": return message("На устройстве", data);
    case "notice": return notice(data);
    case "stop": return disconnect("Связь с ПК завершена.");
    case "invitation":
      $("pcInvite").value = "";
      $("pcInvite").hidden = $("localPair").hidden = true;
      connection = { emulator: data.includes("|127.0.0.1:"), decoder: new TextDecoder(), buffer: "" };
      $("pairTitle").textContent = "Приглашение";
      $("pairHint").textContent = "Передайте строку на свой ПК и вернитесь для сверки кода. Приглашение действует пять минут.";
      ticket.textContent = data;
      pairAction.textContent = "Копировать";
      pairAction.onclick = () => native("copy");
      return;
  }
  const c = connection;
  if (!c) return;
  if (c.internet) {
    if (event === "internetClosed") return disconnect(c.approved ? "Соединение с ПК закрыто." :
      "Проверьте срок приглашения и доступ к OpenTunnel. Попробуйте подключиться ещё раз.");
    if (event === "internetOffer") return tryDirect(c, JSON.parse(data));
    if (event === "direct" || event === "relay") return c.selected(event, data);
    if (event === "relayBytes" && c.route === "relay")
      return onBytes(c, {data: Uint8Array.from(atob(data), ch => ch.charCodeAt(0))});
    return;
  }
  if (event === "code") {
    c.code = data;
    verify(c);
  } else if (event === "offer") {
    pairAction.hidden = true;
    ticket.textContent = "";
    $("pairTitle").textContent = "Подключаем ПК";
    $("pairHint").textContent = "Устанавливаем соединение WebRTC.";
    const end = () => { if (connection === c) disconnect("Соединение с ПК закрыто."); };
    acceptOffer(data, c.emulator, {
      created: pc => { c.pc = pc; },
      answer: sdp => { if (connection === c) Phone.answer(sdp); },
      open: dc => { c.dc = dc; verify(c); },
      message: e => onBytes(c, e), end,
    }).catch(end);
  }
}

$("send").onclick = () => submit(false);
$("watch").onclick = () => submit(true);
function submit(watch) {
  const text = watch ? "" : input.value.trim();
  if (!text && !watch) return input.focus();
  if (!connection?.approved || pending || text.length > 8000) return;
  const id = Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, "0")).join("");
  pending = watch ? { id, text, watch:true } : { id, text };
  incoming = null;
  showFile(null);
  if (!watch) input.value = "";
  input.blur();
  $("suggest").hidden = true;
  beginActivity();
  message("", watch ? "Показать текущую задачу Codex" : text);
  update();
}
$("cancel").onclick = () => {
  if (!pending) return;
  cancelDevice();
  const watch = pending.watch;
  if (!input.value) input.value = pending.text;
  endActivity(watch ? "Просмотр завершён" : "Отменено на телефоне");
  pending = null;
  message("На устройстве", watch ? "Просмотр завершён. Задача продолжается на ПК." :
    "Ожидание отменено. Остановка задачи на ПК пока не подтверждена.");
};

function reply(c,response) {
  if (!response || c !== connection || !c.approved) return;
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(response) + "\n");
    if (c.dc.bufferedAmount > 262144) throw new Error();
    for (let i = 0; i < bytes.length; i += 12000) c.dc.send(bytes.subarray(i, i + 12000));
  } catch { disconnect("Ошибка обмена с ПК."); }
}

function onBytes(c, event) {
  if (connection !== c) return;
  if (!c.approved || !event.data.byteLength) return disconnect("Соединение с ПК закрыто.");
  try {
    c.buffer += c.decoder.decode(event.data, { stream: true });
    if (c.buffer.length > 65536) throw new Error();
    const lines = c.buffer.split("\n");
    c.buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const request = JSON.parse(line);
      if (request?.method === "notifications/cancelled" && request.params?.requestId === deviceRequest?.id)
        cancelDevice();
      else reply(c,rpc(request));
    }
  } catch { disconnect("Ошибка обмена с ПК."); }
}

const tools = [
  { name: "assistant_next", description: "Read the pending message explicitly submitted by the phone owner. Returns null when idle.",
    inputSchema: { type:"object", properties:{ provider:{type:"string",enum:Object.keys(providers)} }, additionalProperties:false } },
  progressTool,
  fileTool,
  { name: "assistant_answer", description: "Answer an active message once. Optional short Russian command is a local suggestion only.",
    inputSchema: { type:"object", required:["id","text"], additionalProperties:false,
      properties: { id:{type:"string"}, text:{type:"string",maxLength:8000}, suggestion:{type:"string",maxLength:240} } } },
];
function rpc({ jsonrpc, id, method, params }) {
  if (id === undefined) return;
  const ok = result => ({ jsonrpc:"2.0", id, result });
  const fail = code => ({ jsonrpc:"2.0", id, error:{code, message:"Unsupported request or expired message"} });
  const content = data => ok({ content:[{type:"text", text:JSON.stringify(data)}] });
  if (jsonrpc !== "2.0" || !(typeof id === "string" || Number.isSafeInteger(id))) return fail(-32600);
  if (method === "initialize") {
    const client=params?.clientInfo;
    connection.files=client?.name==="tunnel-remote-panel" &&
      (/^0\.(\d+)\./.exec(client.version)?.[1]>=24 || /^[1-9]\d*\./.test(client.version));
    fileUi("Panel").hidden=!connection.files;
    connection.manager=connection.files && (/^0\.(\d+)\./.exec(client.version)?.[1]>=25 || /^[1-9]\d*\./.test(client.version));
    FolderManager.start(connection.manager);
    return ok({ protocolVersion:"2025-06-18", capabilities:{tools:{},experimental:connection.manager?{manager:{version:1}}:{}},
      serverInfo:{name:"tunnel-assistant",version:"0.9.0"} });
  }
  if (method === "ping") return ok({});
  if (method === "tools/list") {
    const list=connection.device ? [...tools,deviceTool] : [...tools];
    if(connection.files)list.push(exchangeTool);
    return ok({tools:list});
  }
  if (method !== "tools/call") return fail(-32601);
  const args = params?.arguments || {};
  if (params?.name === "file_exchange" && connection.files && connection.approved) {
    if(connection.manager && args.packet?.op==="fm"){
      const c=connection;
      FolderManager.incoming(args.packet).then(packet=>reply(c,content(packet)),()=>reply(c,fail(-32602)));
      return;
    }
    return content(exchange(args.packet) || (connection.manager?FolderManager.take():null) || null);
  }
  if (params?.name === deviceTool.name && connection.device) {
    if (!deviceArgs(args)) return fail(-32602);
    if (deviceRequest) return content({status:"busy"});
    beginDevice(connection,id,args,content);
    return;
  }
  if (params?.name === "assistant_next" && Object.keys(args).every(k => k === "provider")) {
    if (args.provider !== undefined) {
      if (typeof args.provider !== "string" || !Object.prototype.hasOwnProperty.call(providers, args.provider)) return fail(-32602);
      connection.provider = args.provider;
      connection.seen = performance.now();
      renderActivity();
    }
    return content(pending);
  }
  if (params?.name === "assistant_progress") {
    if (!pending || args.id !== pending.id || !acceptProgress(args)) return fail(-32602);
    return content({ delivered:true });
  }
  if (params?.name === "assistant_file") {
    if (!pending || args.id !== pending.id || !receiveFile(args)) return fail(-32602);
    connection.seen = performance.now();
    if (activity) activity.last = connection.seen;
    return content({ delivered:true });
  }
  if (params?.name !== "assistant_answer" || !pending || args.id !== pending.id ||
      typeof args.text !== "string" || !args.text.trim() || args.text.length > 8000 ||
      Object.keys(args).some(k => !["id","text","suggestion"].includes(k))) return fail(-32602);
  const suggestion = args.suggestion;
  if (suggestion !== undefined && (typeof suggestion !== "string" || suggestion.length > 240 ||
      !canSuggest(suggestion))) return fail(-32602);
  endActivity("Готово");
  pending = null;
  message(providers[connection.provider] || "Агент на ПК", args.text);
  showFile(incoming);
  incoming = null;
  if (suggestion) {
    $("suggest").textContent = suggestion;
    $("suggest").hidden = false;
    $("suggest").onclick = () => run(suggestion);
  }
  return content({ delivered:true });
}
update();
