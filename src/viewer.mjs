import RFB from "@novnc/novnc";

const byId = (id) => document.getElementById(id);
const screen = byId("screen");
const status = byId("status");
const session = byId("session");
const mode = byId("mode");
const credentials = byId("credentials");
const username = byId("username");
const password = byId("password");
const token = location.hash.slice(1);
let rfb;

function show(message, state) {
  status.textContent = message;
  status.dataset.state = state;
}

function setControl(enabled) {
  rfb.viewOnly = !enabled;
  mode.textContent = enabled ? "Вернуться к просмотру" : "Включить управление";
  mode.setAttribute("aria-pressed", String(enabled));
  show(enabled ? "Управление" : "Просмотр", enabled ? "control" : "online");
  if (enabled) rfb.focus();
  else rfb.blur();
}

function connect() {
  show("Подключаемся", "waiting");
  session.disabled = true;
  let failed = false;
  const connection = new RFB(screen, "ws://" + location.host + "/vnc/" + token, { shared: true });
  rfb = connection;
  rfb.viewOnly = true;
  rfb.scaleViewport = true;
  rfb.addEventListener("connect", () => {
    setControl(false);
    credentials.hidden = true;
    session.textContent = "Отключиться";
    session.disabled = false;
    mode.disabled = false;
  });
  rfb.addEventListener("credentialsrequired", (event) => {
    const types = event.detail.types;
    username.parentElement.hidden = !types.includes("username");
    password.parentElement.hidden = !types.includes("password");
    username.required = !username.parentElement.hidden;
    password.required = !password.parentElement.hidden;
    if (!username.required && !password.required) {
      failed = true;
      show("Этот способ входа VNC не поддерживается", "error");
      connection.disconnect();
      return;
    }
    show("Требуется вход в VNC", "waiting");
    credentials.hidden = false;
    session.textContent = "Отключиться";
    session.disabled = false;
    (username.required ? username : password).focus();
  });
  rfb.addEventListener("securityfailure", () => {
    failed = true;
    show("Сервер VNC отклонил вход", "error");
  });
  rfb.addEventListener("disconnect", (event) => {
    rfb = undefined;
    mode.disabled = true;
    mode.textContent = "Включить управление";
    mode.setAttribute("aria-pressed", "false");
    session.textContent = "Подключиться";
    session.disabled = false;
    credentials.reset();
    credentials.hidden = true;
    if (!failed) {
      show(event.detail.clean ? "Сеанс закрыт" : "Связь потеряна. Подробности в терминале", "offline");
    }
  });
}

mode.addEventListener("click", () => setControl(rfb.viewOnly));
session.addEventListener("click", () => {
  if (rfb) rfb.disconnect();
  else connect();
});
credentials.addEventListener("submit", (event) => {
  event.preventDefault();
  credentials.hidden = true;
  show("Подключаемся", "waiting");
  rfb?.sendCredentials({ username: username.value, password: password.value });
  credentials.reset();
});

if (/^[a-zA-Z0-9_-]{32}$/.test(token)) connect();
else show("Откройте ссылку из Tunnel Remote", "offline");
