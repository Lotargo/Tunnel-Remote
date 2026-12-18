import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { buffer } from "node:stream/consumers";
import test from "node:test";
import { notebookStream, noteText } from "../src/notebook.mjs";
import { registerNotebookTools } from "../src/notebook-tools.mjs";

test("workspace messages use a negotiated bounded channel separate from MCP", async () => {
  const left = { stdin: new PassThrough(), stdout: new PassThrough() };
  const right = { stdin: new PassThrough(), stdout: new PassThrough() };
  const received = Promise.withResolvers();
  const host = notebookStream(left, "host", () => {}, assert.fail, false, undefined, undefined, undefined, received.resolve);
  const client = notebookStream(right, "client", () => {}, assert.fail, false, undefined, undefined, undefined, () => {});
  const parts = [];
  host.stdout.on("data", chunk => parts.push(chunk));
  right.stdin.on("data", chunk => { for (let i = 0; i < chunk.length; i += 701) left.stdout.write(chunk.subarray(i, i + 701)); });
  const payload = { type: "event", event: "Тестовый ответ ".repeat(9000) };
  client.stdin.write(Buffer.from("mcp-before"));
  assert.ok(client.sendWorkspace(payload));
  await new Promise(resolve => client.stdin.write(Buffer.from("mcp-after"), resolve));
  assert.deepEqual(await received.promise, payload);
  assert.equal(Buffer.concat(parts).toString(), "mcp-beforemcp-after");
});

test("agent history is bounded, cancellation frees wait slots and revocation clears tools", async () => {
  const ipc = Object.assign(new EventEmitter(), { connected: true });
  const tools = new Map();
  const book = registerNotebookTools((name, _, schema, readOnly, run) => {
    tools.set(name, run);
    return { remove: () => tools.delete(name) };
  }, ipc);
  for (let i = 1; i <= 201; i++) ipc.emit("message", { author: "host", text: String(i) });
  const read = tools.get("notebook_read"), wait = tools.get("notebook_wait");
  const page = read({ after: 0, limit: 3 });
  assert.equal(page.truncated, true);
  assert.deepEqual(page.entries.map(e => e.id), [2, 3, 4]);
  assert.equal(page.nextAfter, 4);
  assert.deepEqual(read({ limit: 2 }).entries.map(e => e.id), [200, 201]);
  for (let i = 0; i < 10; i++) {
    const controller = new AbortController();
    const pending = wait({ timeoutMs: 10000 }, controller.signal);
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
  }
  const pending = wait({ timeoutMs: 10000 }, new AbortController().signal);
  ipc.emit("disconnect");
  await assert.rejects(pending, { code: "ERR_AGENT_REVOKED" });
  assert.equal(tools.size, 0);
  assert.equal(book.enabled(), false);
  assert.throws(() => read({ limit: 2 }), { code: "ERR_AGENT_REVOKED" });
});

test("notebook keeps fragmented notes separate from arbitrary MCP bytes", async () => {
  const peer = () => ({ stdin: new PassThrough(), stdout: new PassThrough() });
  const left = peer(), right = peer();
  const hostLog = [], clientLog = [];
  const host = notebookStream(left, "host", (author, text) => hostLog.push([author, text]), assert.fail);
  const client = notebookStream(right, "client", (...entry) => clientLog.push(entry), assert.fail);
  const received = [];
  host.stdout.on("data", data => received.push(data));
  const binary = Buffer.alloc(80000, 0xff);
  const bytes = buffer(right.stdin);
  const text = '{"method":"remote_read"}\nЗапись 📒';
  client.post(text);
  client.stdin.end(binary);
  await once(client.stdin, "finish");
  assert.deepEqual(clientLog, []);
  const traffic = await bytes;
  for (let i = 0; i < 80; i++) left.stdout.write(traffic.subarray(i, i + 1));
  left.stdout.end(traffic.subarray(80));
  await once(host.stdout, "end");
  assert.ok(Buffer.concat(received).equals(binary));
  host.post("Принято");
  left.stdin.end();
  right.stdout.write(await buffer(left.stdin));
  assert.equal(client.stdout.read(), null);
  assert.deepEqual(hostLog, [["client", text], ["host", "Принято"]]);
  assert.deepEqual(clientLog, hostLog);
});

test("notebook rejects invalid authors, malformed text, truncated and oversized packets", async () => {
  for (const packet of [[1, 0, 1, 65], [3, 0, 1, 65], [4, 0, 1, 0], [9, 0, 1, 65], [2, 0, 1, 255], [2, 0, 2, 65], [2, 65, 0]]) {
    const peer = { stdin: new PassThrough(), stdout: new PassThrough() };
    const failed = new Promise(resolve => {
      const channel = notebookStream(peer, "host", assert.fail, resolve, true);
      channel.stdout.on("data", assert.fail);
      peer.stdout.end(Buffer.from(packet));
    });
    assert.ok(await failed instanceof Error);
    assert.equal(peer.stdin.read(), null);
  }
  for (const text of [" ", "\u0000", "\ud800", "A".repeat(1001)]) assert.equal(noteText.safeParse(text).success, false);
  assert.equal(noteText.safeParse("я".repeat(1000)).success, true);
});
