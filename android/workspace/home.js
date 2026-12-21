const $ = id => document.getElementById(id);
const send = (action, fields) => device.send(JSON.stringify({ action, ...fields }));
function show(id) {
  for (const main of document.querySelectorAll("main")) main.hidden = main.id !== id;
  $("message").textContent = "";
  scrollTo(0, 0);
}
function goBack() {
  if (!$("pair").hidden) send("stop");
  else if (!$("book").hidden) {
    deviceCommand("visible",{visible:false});
    for (const id of ["peerPassword","ownPassword"]) $(id).value="";
    show("home");
  }
  else if (!$("editor").hidden) {
    if ($("source").value !== original) { $("unsaved").hidden = false; scrollTo(0, 0); }
    else list(directory);
  }
  else if (!$("files").hidden) {
    if (directory) list(directory.split("/").slice(0, -1).join("/"));
    else show("home");
  }
  else if (!$("console").hidden) show("home");
  else if (!$("create").hidden) $("create").hidden = true;
  else return false;
  return true;
}
$("new").onclick = () => {
  $("create").hidden = !$("create").hidden;
  if (!$("create").hidden) $("name").focus();
};
$("create").onsubmit = e => { e.preventDefault(); send("create", { name: $("name").value.trim() }); };
$("projects").onchange = e => send("open", { name: e.target.value });
$("terminal").onclick = () => show("console");
$("back").onclick = goBack;
$("connect").onclick = () => send("host", { full: $("full").checked });
$("confirm").onclick = () => { $("confirm").disabled = true; send("confirm",{remember:$("remember").checked}); };
$("cancel").onclick = () => send("stop");

let directory, version, original, newline;
const list = path => send("list", { path });
const inFolder = name => directory ? directory + "/" + name : name;
$("browse").onclick = () => list("");
$("up").onclick = $("leave").onclick = goBack;
$("discard").onclick = () => list(directory);
$("add").onsubmit = e => {
  e.preventDefault();
  send("save", { path: inFolder($("filename").value.trim()), text: "", version: null });
};
$("source").oninput = () => {
  $("unsaved").hidden = true;
  $("message").textContent = "";
  $("save").disabled = $("source").value === original;
};
$("save").onclick = () => {
  $("source").readOnly = $("save").disabled = true;
  send("save", { path: $("path").textContent, text: $("source").value.replaceAll("\n", newline), version });
};

function busy(value) {
  for (const id of ["test","git","command","back","connect","new","projects","browse","name"])
    $(id).disabled = value;
  $("run").querySelector("button").disabled = value;
}
function execute(text) {
  if (!text.trim() || $("command").disabled) return;
  busy(true);
  $("result").textContent = "$ " + text + "\n";
  send("shell", { text });
}
$("run").onsubmit = e => { e.preventDefault(); execute($("command").value); };
$("test").onclick = () => execute("node --test");
$("git").onclick = () => execute("git status --short --branch");

function receive(event) {
  const { state, invite, shortCode, code } = event;
  if (state==="devices") return renderBook(event.book);
  if (state === "files") {
    show("files");
    directory = event.path;
    $("dir").textContent = $("projects").value + "/" + directory;
    $("filename").value = "";
    $("entries").replaceChildren(...event.items.map(item => {
      const button = document.createElement("button");
      button.textContent = item.name + (item.folder ? "/" : "");
      if (item.folder) button.className = "folder";
      button.onclick = () => send(item.folder ? "list" : "read", { path: inFolder(item.name) });
      return button;
    }));
    return;
  }
  if (state === "file") {
    show("editor");
    version = event.version;
    $("path").textContent = event.path;
    newline = event.text.includes("\r\n") ? "\r\n" : "\n";
    $("source").value = event.text;
    original = $("source").value;
    $("source").readOnly = false;
    $("unsaved").hidden = $("save").disabled = true;
    if (event.saved) $("message").textContent = "Сохранено на устройстве";
    return;
  }
  if (state === "fileError") {
    $("source").readOnly = $("save").disabled = false;
    $("message").textContent = event.action === "save"
      ? "Не удалось сохранить. Проверьте имя и размер файла. Если файл изменился, откройте его заново."
      : "Доступны текстовые файлы UTF-8 до 128 КиБ внутри проекта.";
    $("message").scrollIntoView();
    return;
  }
  if (state === "ready") {
    deviceCommand("open");
    $("projects").replaceChildren(...event.projects.map(name => new Option(name, name)));
    $("projects").value = $("current").textContent = event.name;
    $("versions").textContent = "Node.js " + event.node + "   ·   Git " + event.git.split(" ").pop();
    $("status").textContent = "●  Локально";
    $("name").value = $("command").value = "";
    $("create").hidden = true;
    $("result").textContent = "Каждая команда запускается в папке проекта в новом процессе sh. Лимит 60 секунд.";
    return show("home");
  }
  if (state === "output") {
    busy(false);
    $("result").textContent += event.text + "\nКод выхода " + event.exit;
    return;
  }
  if (state === "invalid") {
    $("projects").value = $("current").textContent;
    $("message").textContent = "Проверьте название. Используйте буквы, цифры, пробелы, точку, дефис или подчёркивание. Выберите свободное имя.";
    return;
  }
  const descriptions = {
    starting: ["Создаю приглашение…", "Оставьте приложение открытым."],
    inviting: ["Приглашение", "На ПК откройте Tunnel Remote, выберите «Клиент», включите рабочую область с ИИ-агентами и введите код в течение 5 минут."],
    verify: ["Сверьте код", "Подтвердите соединение на обоих устройствах, только если видите одинаковые цифры."],
    waiting: ["Жду подтверждения", "Подтвердите соединение на ПК."]
  };
  if (descriptions[state]) {
    show("pair");
    $("status").textContent = "Сопряжение";
    [$("title").textContent, $("help").textContent] = descriptions[state];
    $("code").hidden = !(code || invite);
    $("code").textContent = code || shortCode || invite || "";
    $("code").classList.toggle("long", !!invite && !shortCode);
    $("copy").hidden = !invite;
    $("copy").textContent = "Скопировать приглашение";
    $("copy").onclick = () => { device.copyCode(shortCode || invite); $("copy").textContent = "Скопировано"; };
    $("confirm").disabled = false;
    $("rememberLabel").hidden = !event.canRemember;
    $("remember").checked = false;
    $("confirm").hidden = state !== "verify";
    return;
  }
  show("home");
  $("status").textContent = "●  Локально";
  $("code").textContent = "";
  $("copy").onclick = null;
  $("full").checked = false;
  document.querySelector("input[name=access]").checked = true;
  $("message").textContent = ({
    closed: "Соединение закрыто.", expired: "Время подключения истекло.",
    workspaceMismatch: "Включите рабочую область с ИИ-агентами на ПК.",
    internetError: "Нет связи с сервером. Проверьте интернет и повторите попытку."
  })[state] || "Не удалось подключиться. Создайте новое приглашение.";
}

const deviceCommand = (op,fields={}) => send("devices",{full:$("full").checked,command:{op,...fields}});
let settingsDirty=false;
$("devices").onclick=()=>{
  show("book");
  settingsDirty=false;
  $("grantScope").textContent=$("projects").value+" · "+($("full").checked?"Файлы и команды":"Только чтение")+
    ". Постоянный пароль позволяет сохранить доверенную связь с этими правами.";
  deviceCommand("visible",{visible:true});
};
$("bookBack").onclick=goBack;
$("refreshBook").onclick=()=>deviceCommand("refresh");
$("cancelLink").onclick=()=>deviceCommand("cancel");
$("isTemp").onchange=()=>{ $("pairPassword").disabled=$("isTemp").checked; };
$("loginForm").onsubmit=e=>{
  e.preventDefault();
  const temporary=$("isTemp").checked;
  const op=!temporary && e.submitter!==$("loginOnce")?"pair":"login";
  deviceCommand(op,{id:$("peerId").value.replace(/\s/g,""),password:$("peerPassword").value,temporary});
  $("peerPassword").value="";
};
$("settingsForm").oninput=()=>{ settingsDirty=true; };
$("settingsForm").onsubmit=e=>{
  e.preventDefault();
  settingsDirty=false;
  deviceCommand("settings",{name:$("deviceName").value,...Object.fromEntries(["enabled","ask","notify","reconnect"].map(k=>[k,$(k).checked]))});
};
$("passwordForm").onsubmit=e=>{
  e.preventDefault(); deviceCommand("password",{password:$("ownPassword").value}); $("ownPassword").value="";
};
$("passwordPairing").onchange=()=>deviceCommand("passwordPairing",{enabled:$("passwordPairing").checked});
$("makeTemp").onclick=()=>deviceCommand("temp");
for (const op of ["clearPassword","clearTemp"]) $(op).onclick=()=>deviceCommand(op);
function renderBook(book) {
  const date=t=>new Date(t).toLocaleString("ru-RU");
  $("myId").textContent="ID   "+book.id.match(/.{4}/g).join("  ")+"    ·    Копировать";
  $("myId").onclick=()=>device.copyCode(book.id);
  $("presence").textContent=book.name+" · "+(book.enabled?(book.online?"Интернет и локальная сеть":book.local?"Локальная сеть":"Подключение…"):"Приём отключён");
  if (book.info || !book.pending && $("bookInfo").textContent.startsWith("Подключение к ")) $("bookInfo").textContent=book.info || "";
  $("passwordScope").textContent=(book.permanent?"Постоянный пароль · "+book.permission:"Постоянный пароль не задан")+
    (book.temporary?"\nРазовый · "+book.temporaryScope+" · до "+date(book.temporary):"");
  $("clearPassword").hidden=!book.permanent;
  $("passwordPairingLabel").hidden=!book.permanent;
  $("passwordPairing").checked=book.passwordPairing;
  $("clearTemp").hidden=!book.temporary;
  if (book.code) {
    $("tempCode").textContent=book.code+" · Скопировать";
    $("tempCode").onclick=()=>device.copyCode(book.code);
  }
  if (!book.temporary) { $("tempCode").textContent=""; $("tempCode").onclick=null; }
  $("tempCode").hidden=!book.temporary;
  $("cancelLink").hidden=!book.pending;
  if (!settingsDirty) {
    $("deviceName").value=book.name;
    for (const k of ["enabled","ask","notify","reconnect"]) $(k).checked=book[k];
  }
  $("contacts").replaceChildren(...book.contacts.map(row=>{
    const tile=document.createElement("section"), name=document.createElement("strong"), info=document.createElement("p");
    name.textContent=row.name+"  ·  "+row.status;
    info.textContent=[row.os+" · "+row.id,row.access,row.agents.join(" · "),row.last?"Последняя связь "+date(row.last):""].filter(Boolean).join("\n");
    const open=document.createElement("button"),forget=document.createElement("button");
    open.textContent="Подключиться"; open.className="primary"; open.disabled=book.pending || !book.enabled;
    open.onclick=()=>deviceCommand("connect",{id:row.id});
    forget.textContent="Забыть устройство";
    forget.onclick=()=>{forget.textContent="Подтвердить отзыв доступа";forget.onclick=()=>deviceCommand("forget",{id:row.id});};
    tile.append(name,info,open,forget);
    return tile;
  }));
  if (!book.contacts.length) $("contacts").textContent="Добавьте ПК по ID и постоянному паролю или сохраните связь при подключении по приглашению.";
  $("deviceLog").textContent=book.history.map(e=>date(e.time)+" · "+e.id+"\n"+e.event).join("\n\n") || "Пока нет подключений";
}
