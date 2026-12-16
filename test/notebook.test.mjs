import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { buffer } from "node:stream/consumers";
import test from "node:test";
import { notebookStream, noteText } from "../src/notebook.mjs";

test("notebook keeps fragmented notes separate from arbitrary MCP bytes", async () => {
  const peer = () => ({ stdin: new PassThrough(), stdout: new PassThrough() });
  const left = peer(), right = peer();
  const hostLog = [], clientLog = [];
  const host = notebookStream(left, "host", (...entry) => hostLog.push(entry), assert.fail);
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
  for (const packet of [[1, 0, 1, 65], [9, 0, 1, 65], [2, 0, 1, 255], [2, 0, 2, 65], [2, 65, 0]]) {
    const peer = { stdin: new PassThrough(), stdout: new PassThrough() };
    const failed = new Promise(resolve => {
      const channel = notebookStream(peer, "host", assert.fail, resolve);
      channel.stdout.on("data", assert.fail);
      peer.stdout.end(Buffer.from(packet));
    });
    assert.ok(await failed instanceof Error);
    assert.equal(peer.stdin.read(), null);
  }
  for (const text of [" ", "\u0000", "\ud800", "A".repeat(1001)]) assert.equal(noteText.safeParse(text).success, false);
  assert.equal(noteText.safeParse("я".repeat(1000)).success, true);
});
