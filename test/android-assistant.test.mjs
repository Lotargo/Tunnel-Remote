import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { localModel, respondOnce } from "../android/pc.mjs";

const source = readFileSync(new URL("../android/assistant/commands.js", import.meta.url), "utf8");
const command = runInNewContext(source + "\ncommand", {});
test("Russian assistant matches whole commands and preserves user data", () => {
  for (const [phrase, kind, value = ""] of [
    ["Сколько времени?", "time"], ["Какой сегодня день?", "date"], ["Заряд батареи", "battery"],
    ["Пожалуйста, открой Wi-Fi", "wifi"], ["Открой Bluetooth", "bluetooth"],
    ["Открой настройки", "settings"], ["Запусти камеру", "camera"],
    ["Установи таймер на пять минут", "timer", "300"], ["Таймер на 1 час", "timer", "3600"],
    ["Поставь будильник на 7:05", "alarm", "07:05"], ["Будильник на 12", "alarm", "12:00"],
    ["Набери +1 (202) 555-0115", "dial", "+12025550115"],
    ["Выбери контакт", "contact"], ["Открой файл", "file"],
    ["Что на экране?", "screen"], ["Разбери экран", "screen"],
    ["Покажи уведомления", "inbox"], ["Уведомления", "inbox"],
    ["Открой приложения", "apps"], ["Настройки приложения Часы", "apps", "Часы"],
    ["Покажи будильники", "alarms"], ["Открой загрузки", "downloads"],
    ["Открой календарь на сегодня", "today"],
    ["СМС 12345 Привет", "sms", JSON.stringify({ number: "12345", body: "Привет" })],
    ["Добавь в календарь Концерт", "calendar", "Концерт"], ["Найди на карте Орёл", "map", "Орёл"],
    ["Открой приложение Telegram", "launch", "Telegram"], ["Найди Пётр", "search", "Пётр"],
  ]) {
    const action = command(phrase);
    assert.equal(action?.kind, kind, phrase);
    assert.equal(action.value, value, phrase);
  }
  for (const text of ["Я спросил который час", "Таймер на 0 минут", "Таймер на 72 часа",
    "Будильник на 24:00", "Будильник на 7:61", "Как мне открыть Wi-Fi?", "СМС 12345", "Позвони *123#"]) {
    assert.equal(command(text)?.kind, undefined, text);
  }
});

test("Private device menus are not agent suggestions", () => {
  const canSuggest = runInNewContext(source + "\ncanSuggest", {});
  for (const text of ["Разбери экран", "Уведомления", "Покажи мои приложения", "Настройки приложения Clock",
    "покажи мои уведомления", "shell", ""]) assert.equal(canSuggest(text), false, text);
  assert.equal(canSuggest("Открой Wi-Fi"), true);
});

const signal = new AbortController().signal;
const question = { id: "abcd".repeat(8), text: "Сколько осталось заряда?" };
function phone(queue, replies) {
  return {
    async callTool({ name, arguments: args }) {
      if (name === "assistant_next") return { content: [{ text: JSON.stringify(queue.shift()) }] };
      assert.equal(name, "assistant_answer");
      replies.push(args);
      return { content: [{ text: '{"delivered":true}' }] };
    },
  };
}

test("Ollama adapter sends a single message to loopback and returns a suggestion as data", async () => {
  const calls = [], replies = [];
  const generate = await localModel("example:tiny", async (url, opts) => {
    calls.push(url);
    assert.equal(opts.redirect, "error");
    if (url.endsWith("/tags")) return Response.json({ models: [{ name: "example:tiny" }] });
    const body = JSON.parse(opts.body);
    assert.equal(body.messages.length, 2);
    assert.deepEqual(body.messages[1], { role: "user", content: question.text });
    assert.equal(body.tools, undefined);
    return Response.json({ message: { content: "Проверим заряд.\nДЕЙСТВИЕ: Заряд батареи" } });
  });
  assert.ok(await respondOnce(phone([question, question], replies), generate, signal));
  assert.deepEqual(calls, ["http://127.0.0.1:11434/api/tags", "http://127.0.0.1:11434/api/chat"]);
  assert.deepEqual(replies, [{ id: question.id, text: "Проверим заряд.", suggestion: "Заряд батареи" }]);
});

test("Idle and cancelled requests do not receive replies, remote model entries are rejected", async () => {
  const replies = [];
  assert.equal(await respondOnce(phone([null], replies), () => assert.fail(), signal), false);
  assert.equal(await respondOnce(phone([question, null], replies), async () => ({ text: "late" }), signal), false);
  assert.deepEqual(replies, []);
  await assert.rejects(localModel("example:cloud", () => assert.fail()));
  await assert.rejects(localModel("example", async () => Response.json({
    models: [{ name: "example", remote_host: "example.invalid" }],
  })));
});
