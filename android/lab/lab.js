"use strict";

const get = id => document.getElementById(id);
const value = get("value"), action = get("action"), stop = get("stop");
const rings = document.querySelector("svg");
for (let i = 0; i <= 20; i++) {
  const t = i / 20, r = 85 - 46 * Math.sin(Math.PI * t);
  const ring = document.createElementNS(rings.namespaceURI, "ellipse");
  ring.setAttribute("rx", r * .55);
  ring.setAttribute("ry", r);
  ring.setAttribute("transform", "translate(" + (62 + t * 318) + " 90) rotate(" + (22 * (1 - 2 * t)) + ")");
  rings.append(ring);
}

let pc, channel, code, approved = false, ended = false, taps = 0, pendingFrame;
function show(title, hint, status, content, label, style = "") {
  document.querySelector("h1").textContent = title;
  document.querySelector("p").textContent = hint;
  get("status").textContent = status;
  value.textContent = content;
  value.className = style;
  action.textContent = label;
  action.hidden = !label;
  action.disabled = false;
}

function end(error) {
  if (ended) return;
  ended = true;
  approved = false;
  pc?.close();
  show(error ? "Нет соединения" : "Сеанс завершён",
    "Для нового подключения откройте приложение ещё раз.", "Отключено", "", "");
  stop.textContent = "Закрыть";
}
stop.onclick = () => { end(false); Lab.stopSession(); };
action.onclick = () => { action.disabled = true; Lab.startSession(); };

function verify() {
  if (!code || channel?.readyState !== "open" || approved || ended) return;
  show("Сверьте код", "Если на ПК те же шесть цифр, разрешите доступ к тестовой странице.",
    "Проверка пары", code.slice(0, 3) + " " + code.slice(3), "Разрешить доступ", "code");
  stop.textContent = "Отклонить";
  action.onclick = () => {
    if (ended || channel.readyState !== "open") return;
    approved = true;
    show("ПК подключён", "Агент видит только эту страницу и может нажать одну кнопку.",
      "WebRTC · MCP", "Нажатий: 0", "Тестовая кнопка", "result");
    stop.textContent = "Отключить";
    action.onclick = () => { value.textContent = "Нажатий: " + ++taps; };
    channel.send("APPROVED\n");
  };
}

function answer(offer) {
  return acceptOffer(offer, true, {
    created: peer => { pc = peer; },
    open: dc => { channel = dc; verify(); },
    answer: sdp => Lab.answer(sdp), message: onBytes, end,
  });
}

function receive(event, data) {
  if (ended) return;
  if (event === "invitation") {
    show("Приглашение", "Передайте строку клиенту на ПК. Приглашение действует до пяти минут.",
      "Ждём клиента", data, "");
  } else if (event === "offer") {
    show("Подключаем ПК", "Устанавливаем соединение WebRTC.", "Подключение", "", "");
    answer(data).catch(e => Lab.failed(e.name));
  } else if (event === "code") {
    code = data;
    verify();
  } else if (event === "frame" && approved && pendingFrame !== undefined) {
    respond(pendingFrame, { content: [{ type: "image", mimeType: "image/png", data }] });
    pendingFrame = undefined;
  } else if (event === "failed") end(true);
}

const encoder = new TextEncoder(), decoder = new TextDecoder();
let buffer = "";
function onBytes(event) {
  if (!approved || ended || !event.data.byteLength) return end(false);
  try {
    buffer += decoder.decode(event.data, { stream: true });
    if (buffer.length > 65536) return end(true);
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) if (line.trim()) rpc(JSON.parse(line));
  } catch { end(true); }
}

function respond(id, result, error) {
  if (!approved || ended || channel.readyState !== "open") return;
  const bytes = encoder.encode(JSON.stringify({ jsonrpc: "2.0", id, result, error }) + "\n");
  if (channel.bufferedAmount > 1024 * 1024) return end(true);
  for (let i = 0; i < bytes.length; i += 12000) channel.send(bytes.subarray(i, i + 12000));
}

const tools = [
  ["android_lab_state", "Read the demo button counter."],
  ["android_lab_view", "Capture this demo view only."],
  ["android_lab_press", "Press the demo button once."],
].map(([name, description]) => ({
  name, description, inputSchema: { type: "object", properties: {}, additionalProperties: false },
}));

function rpc({ jsonrpc, id, method, params }) {
  if (jsonrpc !== "2.0" || id === undefined) return;
  if (method === "initialize") return respond(id, { protocolVersion: "2025-06-18",
    capabilities: { tools: {} }, serverInfo: { name: "android-lab", version: "1.0.0" } });
  if (method === "ping") return respond(id, {});
  if (method === "tools/list") return respond(id, { tools });
  if (method !== "tools/call") return respond(id, undefined, { code: -32601, message: "Unknown method" });
  if (!tools.some(t => t.name === params?.name) || Object.keys(params.arguments || {}).length) {
    return respond(id, undefined, { code: -32602, message: "Only the lab view and button are available" });
  }
  if (params.name === "android_lab_view") {
    if (pendingFrame !== undefined) return respond(id, undefined, { code: -32603, message: "Busy" });
    pendingFrame = id;
    return Lab.frame();
  }
  if (params.name === "android_lab_press") action.click();
  respond(id, { content: [{ type: "text", text: JSON.stringify({ taps }) }] });
}
