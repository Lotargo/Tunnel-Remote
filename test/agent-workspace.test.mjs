import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { AgentWorkspaceConnections } from "../src/agent-workspace.mjs";
import { inferenceHandler } from "../scripts/agent-workspace-proxy.mjs";
import { WorkspaceJournal } from "../src/agent-workspace-journal.mjs";
import { WorkspaceBroker } from "../src/agent-workspace-broker.mjs";
import { verifyWorkspaceHello } from "../src/agent-workspace-link.mjs";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";

test("agent session retains its exact authenticated device and epoch across concurrent connections", async () => {
  const connections = new AgentWorkspaceConnections();
  const first = new AbortController();
  const second = new AbortController();
  const calls = [];
  const attach = (principalId, deviceId, controller) =>
    connections.attach({
      principalId,
      deviceId,
      signal: controller.signal,
      call: async (request) => {
        calls.push(request);
        return deviceId;
      },
    });
  const a = attach("customer-a", "device-a", first);
  const b = attach("customer-b", "device-b", second);
  const sessionA = connections.bind({ ...a, sessionId: "chat-a" });
  const sessionB = connections.bind({ ...b, sessionId: "chat-b" });
  assert.throws(
    () => connections.bind({ ...a, deviceId: b.deviceId, sessionId: "chat-a" }),
    /DEVICE_OFFLINE/,
  );
  assert.throws(
    () =>
      connections.bind({
        ...b,
        principalId: a.principalId,
        sessionId: "chat-a",
      }),
    /DEVICE_OFFLINE/,
  );
  assert.deepEqual(
    await Promise.all([
      sessionA.call("read", { path: "test.txt" }),
      sessionB.call("read", { path: "test.txt" }),
    ]),
    ["device-a", "device-b"],
  );
  first.abort();
  await assert.rejects(sessionA.call("write", {}), /DEVICE_OFFLINE/);
  const replacement = attach("customer-a", "device-a", new AbortController());
  assert.notEqual(replacement.epoch, a.epoch);
  await assert.rejects(sessionA.call("write", {}), /DEVICE_OFFLINE/);
  assert.equal(await sessionB.call("read", {}), "device-b");
  assert.deepEqual(
    calls.map((call) => call.sessionId),
    ["chat-a", "chat-b", "chat-b"],
  );
});

test("revocation while a tool is outstanding rejects its stale result", async () => {
  const connections = new AgentWorkspaceConnections();
  const controller = new AbortController();
  const pending = Promise.withResolvers();
  const binding = connections.bind({
    ...connections.attach({
      principalId: "p",
      deviceId: "d",
      signal: controller.signal,
      call: () => pending.promise,
    }),
    sessionId: "s",
  });
  const result = binding.call("read", {});
  controller.abort();
  pending.resolve("old result");
  await assert.rejects(result, /DEVICE_OFFLINE/);
});

test("inference relay forwards only authenticated model requests with its own upstream credential", async (t) => {
  const calls = [];
  const upstream = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    calls.push({ method: request.method, url: request.url, auth: request.headers.authorization, body });
    response.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
  });
  const listen = async (server) => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    return server.address().port;
  };
  const port = await listen(upstream);
  const relay = createServer(inferenceHandler({ host: "127.0.0.1", port, token: "worker", upstreamToken: "provider" }));
  const base = `http://127.0.0.1:${await listen(relay)}`;
  const auth = { authorization: "Bearer worker" };
  assert.equal((await fetch(base + "/v1/models")).status, 401);
  assert.equal((await fetch(base + "/v1/settings", { headers: auth })).status, 403);
  assert.equal((await fetch(base + "/v1/models?url=http://localhost", { headers: auth })).status, 403);
  assert.equal((await fetch(base + "/v1/chat/completions", { method: "POST", headers: auth, body: "invalid" })).status, 400);
  assert.deepEqual(await (await fetch(base + "/v1/models", { headers: auth })).json(), { ok: true });
  assert.deepEqual(await (await fetch(base + "/v1/chat/completions", { method: "POST", headers: auth, body: '{"model":"test"}' })).json(), { ok: true });
  assert.deepEqual(calls, [
    { method: "GET", url: "/v1/models", auth: "Bearer provider", body: "" },
    { method: "POST", url: "/v1/chat/completions", auth: "Bearer provider", body: '{"model":"test"}' },
  ]);
});

test("workspace journal isolates histories by authenticated owner and scope", () => {
  const journal = new WorkspaceJournal(":memory:");
  try {
    const chat = journal.create("owner-a", "project-a", "codex", "model-a");
    journal.append("owner-a", "project-a", chat.id, "user", "First task");
    journal.setNative("owner-a", "project-a", chat.id, "private-native-id");
    assert.equal(journal.list("owner-a", "project-a")[0].title, "First task");
    assert.equal(Object.hasOwn(journal.list("owner-a", "project-a")[0], "native_id"), false);
    assert.equal(journal.history("owner-a", "project-a", chat.id)[0].body, "First task");
    assert.deepEqual(journal.list("owner-b", "project-a"), []);
    assert.throws(() => journal.history("owner-b", "project-a", chat.id), /CHAT_UNAVAILABLE/);
    assert.throws(() => journal.history("owner-a", "project-b", chat.id), /CHAT_UNAVAILABLE/);
  } finally { journal.close(); }
});

test("workspace identity proves possession for this particular pairing and scope", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const binding = "a".repeat(64), workspace = "b".repeat(64);
  const hello = { type: "hello", workspace, key: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    signature: sign(null, Buffer.from(`Tunnel Remote Workspace v1\n${binding}\n${workspace}`), privateKey).toString("base64url") };
  assert.match(verifyWorkspaceHello(hello, binding).owner, /^[a-f0-9]{64}$/);
  assert.throws(() => verifyWorkspaceHello(hello, "c".repeat(64)), /Invalid workspace identity/);
  assert.throws(() => verifyWorkspaceHello({ ...hello, workspace: "d".repeat(64) }, binding), /Invalid workspace identity/);
});

test("workspace prompts bind operations and require client confirmation for mutations", async () => {
  const journal = new WorkspaceJournal(":memory:");
  const connection = new AbortController();
  const approval = Promise.withResolvers();
  const calls = [];
  const runtime = {
    nativeId: "native", close: async () => {},
    async prompt(_, invoke) { return invoke("shell_exec", { command: "fixture" }); },
  };
  const broker = new WorkspaceBroker({ journal, owner: "owner", workspace: "project", device: "client-device", signal: connection.signal,
    names: ["shell_exec"], runtimes: { available: () => true, catalog: async () => [{ id: "model", name: "Model" }], open: async () => runtime },
    call: async input => { calls.push(input); return "fixture output"; },
    emit: event => { if (event.type === "approval") approval.resolve(event); },
  });
  try {
    const chat = await broker.request({ action: "new", provider: "codex", model: "model" });
    const requestId = randomUUID();
    const turn = broker.request({ action: "prompt", chat: chat.id, text: "Run the fixture" }, requestId);
    const event = await approval.promise;
    assert.deepEqual(calls, []);
    await assert.rejects(broker.request({ action: "prompt", chat: chat.id, text: "again" }), /BUSY/);
    await broker.request({ action: "approval", approval: event.approval, allow: true });
    assert.equal((await turn).status, "completed");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].deviceId, "client-device");
    assert.equal(calls[0].sessionId, chat.id);
    assert.equal(journal.history("owner", "project", chat.id).at(-1).body, "fixture output");
    assert.deepEqual(await broker.request({ action: "prompt", chat: chat.id, text: "Run the fixture" }, requestId), { status: "completed", duplicate: true });
    assert.equal(calls.length, 1);
    connection.abort();
    await assert.rejects(broker.request({ action: "prompt", chat: chat.id, text: "offline" }));
  } finally { await broker.close(); journal.close(); }
});
