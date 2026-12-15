// The PC operator selects one harness and existing session before accepting text.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startTransport } from "./transport.mjs";
import { connectHarness } from "./harness.mjs";
import { relayOnce } from "./relay.mjs";

const system = [
  "Ты помощник на телефоне. Отвечай на языке запроса, коротко и по существу.",
  "Ты не управляешь системой напрямую. Не утверждай, что действие уже выполнено.",
  "Если пользователь явно просит действие, закончи ответ отдельной строкой ДЕЙСТВИЕ: и одной командой из списка.",
  "Команды: Открой Wi-Fi, Открой настройки, Открой камеру, Заряд батареи, Таймер на 5 минут, Будильник на 07:30, Найди на карте парк, Добавь в календарь Концерт. Можно менять числа и названия.",
].join("\n");

export async function localModel(model, request = fetch) {
  if (!model || /cloud/i.test(model)) throw new Error("Укажите имя установленной локальной модели Ollama.");
  const url = "http://127.0.0.1:11434/api/";
  const list = await request(url + "tags", { signal: AbortSignal.timeout(4000), redirect: "error" });
  if (!list.ok || !(await list.json()).models.some(item => item.name === model && !item.remote_host && !item.remote_model)) {
    throw new Error("Эта локальная модель не найдена в Ollama.");
  }
  return async (text, signal, report) => {
    const response = await request(url + "chat", {
      method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
      body: JSON.stringify({ model, stream: !!report, messages: [
        { role: "system", content: system }, { role: "user", content: text },
      ], options: { num_predict: 1000 } }),
    });
    if (!response.ok) throw new Error("Не удалось получить ответ от Ollama.");
    const content = report ? await readOllama(response, report) : (await response.json()).message?.content;
    if (typeof content !== "string" || !content.trim()) throw new Error("Пустой ответ.");
    const match = content.trim().match(/^([\s\S]+?)\nДЕЙСТВИЕ: *([^\r\n]{1,240})$/iu);
    return match ? { text: match[1].trim().slice(0, 8000), suggestion: match[2].trim() }
      : { text: content.trim().slice(0, 8000) };
  };
}

async function readOllama(response, report) {
  let buffer = "", answer = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    if (buffer.length > 1048576) throw new Error("Слишком большой ответ.");
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const part = JSON.parse(line);
      if (part.error) throw new Error("Ошибка модели.");
      answer = (answer + (part.message?.content || "")).slice(0,8000);
      if (answer.trim()) report("preview",answer);
      if (part.done) return answer;
    }
  }
  if (buffer.trim()) {
    const last = JSON.parse(buffer);
    if (last.done && !last.error) {
      answer = (answer + (last.message?.content || "")).slice(0,8000);
      if (answer.trim()) report("preview",answer);
      return answer;
    }
  }
  throw new Error("Поток оборвался.");
}

export async function respondOnce(client, generate, signal) {
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 8000, signal });
    return JSON.parse(result.content[0].text);
  };
  const message = await call("assistant_next");
  if (message === null) return false;
  if (!/^[\da-f]{32}$/.test(message.id) || typeof message.text !== "string" || message.text.length > 8000) {
    throw new Error("Некорректный запрос.");
  }
  let answer;
  try { answer = await generate(message.text, signal); }
  catch {
    signal.throwIfAborted();
    answer = { text: "Не удалось получить ответ локальной модели. Проверьте Ollama на ПК." };
  }
  if ((await call("assistant_next"))?.id !== message.id) return false;
  try { await call("assistant_answer", { id: message.id, ...answer }); }
  catch (error) {
    if (error.code !== -32602) throw error;
    if (answer.suggestion && (await call("assistant_next"))?.id === message.id) {
      await call("assistant_answer", { id: message.id, text: answer.text });
    }
  }
  return true;
}

async function start() {
  const [option,sessionId] = process.argv.slice(2);
  const provider = option?.startsWith("--") ? option.slice(2) : "ollama";
  if (!option || !["codex","codex-live","opencode","agy","ollama"].includes(provider) ||
      (provider !== "ollama" && !sessionId)) {
    throw new Error("Укажите --codex, --codex-live, --opencode или --agy и ID сессии. Для Ollama укажите имя модели.");
  }
  const stop = new AbortController();
  const client = new Client({ name: "tunnel-assistant-pc", version: "0.3.0" });
  client.onclose = () => stop.abort();
  process.once("SIGINT", () => stop.abort());
  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  let rpc;
  try {
    if (provider !== "ollama") {
      rpc = startTransport(provider);
      rpc.onclose = () => stop.abort(new Error("Канал агента закрыт."));
    }
    const generate = rpc ? await connectHarness(rpc,provider,sessionId) : await localModel(option === "--ollama" ? sessionId : option);
    await client.connect(new StdioClientTransport({
      command: process.env.TR_EXE || process.execPath, args: process.env.TR_EXE ? ["paired"] : [cli, "paired"],
      env: process.env, stderr: "ignore",
    }), { timeout: 10000 });
    const names = (await client.listTools()).tools.map(t => t.name).sort().join(",");
    const legacy = names === "assistant_answer,assistant_next" && provider === "ollama";
    if (!legacy && names.replace(/^android_request,/,"") !== "assistant_answer,assistant_file,assistant_next,assistant_progress")
      throw new Error("Нужен Tunnel Assistant 0.3.0 или новее.");
    console.log("Подключено · " + provider + ". Телефон может отправлять поручения в выбранную сессию. Для завершения нажмите Ctrl+C.");
    while (!stop.signal.aborted) {
      if (legacy) await respondOnce(client,generate,stop.signal);
      else await relayOnce(client,generate,stop.signal,provider);
      await sleep(900, undefined, { signal: stop.signal });
    }
  } catch (error) {
    if (provider === "codex-live" && stop.signal.aborted && stop.signal.reason?.name !== "AbortError")
      throw new Error("Связь с общим сервером Codex недоступна. Проверьте локальный сокет. Для сохранённого чата используйте --codex после завершения работы в другом клиенте.");
    if (!stop.signal.aborted || stop.signal.reason?.name !== "AbortError") throw error;
  } finally { rpc?.close(); await client.close(); }
}

if (import.meta.main) {
  start().catch(error => {
    console.error(error.message || "Проверьте подключение и выбор сессии на ПК.");
    process.exitCode = 1;
  });
}
