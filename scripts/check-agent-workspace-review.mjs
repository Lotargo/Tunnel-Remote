// Exercise a real app-server with deterministic local responses. No account or tool execution.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initialize, startTransport } from "../android/transport.mjs";
import { mxcOptions } from "../src/mxc.mjs";
import { codexConversation, codexConfig } from "../src/agent-workspace-runtimes.mjs";
import { assessOperation } from "../src/agent-workspace-review.mjs";
import { publicTools } from "../src/agent-workspace-tools.mjs";

const home = await mkdtemp(join(tmpdir(), "tr-review-fixture-"));
let actorRequests = 0, reviewRequests = 0;
const task = "Покажи список файлов проекта";
const server = createServer(async (req, res) => {
  if (!req.url.endsWith("/responses")) return res.writeHead(404).end();
  const data = [];
  for await (const chunk of req) data.push(chunk);
  const request = JSON.parse(Buffer.concat(data).toString());
  let item;
  const message = text => ({ type: "message", id: "msg_result", role: "assistant", content: [{ type: "output_text", text }] });
  if (request.text?.format?.type === "json_schema") {
    reviewRequests++;
    assert.deepEqual(request.tools ?? [], []);
    assert.ok(JSON.stringify(request.input).includes(task));
    assert.ok(JSON.stringify(request.input).includes("Get-ChildItem"));
    item = message(JSON.stringify({ risk: "low", inScope: true, reason: "Просмотр списка файлов." }));
  } else if (++actorRequests === 1) {
    item = { type: "function_call", id: "fc_fixture", call_id: "call_fixture", name: "shell_exec",
      arguments: JSON.stringify({ command: "Get-ChildItem" }) };
  } else {
    assert.ok(JSON.stringify(request.input).includes("fixture-output"));
    item = message("Готово");
  }
  const id = "resp_" + (reviewRequests + actorRequests);
  const events = [
    { type: "response.created", response: { id } },
    { type: "response.output_item.done", item },
    { type: "response.completed", response: { id, status: "completed", output: [item] } },
  ];
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(events.map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join(""));
});
let rpc;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await writeFile(join(home, "config.toml"), [
    'model_provider = "fixture"', codexConfig, '[model_providers.fixture]', 'name = "Fixture"',
    'base_url = "http://127.0.0.1:' + server.address().port + '/v1"', 'wire_api = "responses"',
    'request_max_retries = 0', 'stream_max_retries = 0',
  ].join("\n"));
  rpc = startTransport("codex", home, { command: process.env.TR_WORKSPACE_CODEX_EXE || process.env.CODEX_APP_RUNTIME_CLI_PATH,
    args: ["app-server"], env: mxcOptions(home).env, onRpcError: (method, error) => console.error(method, error.message) });
  await initialize(rpc, "codex", { experimentalApi: true });
  const session = await codexConversation({ rpc, cwd: home }, { model: "gpt-5.4" }, publicTools(["shell_exec"]));
  const signal = AbortSignal.timeout(30000);
  const deltas = [];
  const result = await session.prompt(task, async (name, args) => {
    const verdict = await assessOperation(session.review, { name, args, currentTask: task, previousRequests: [], context: {} }, signal);
    if (!verdict.allow) throw new Error("Review failed");
    return "fixture-output";
  }, signal, text => deltas.push(text));
  assert.equal(result, "Готово");
  assert.ok(!deltas.join("").includes("risk"));
  assert.equal(reviewRequests, 1);
  assert.equal(actorRequests, 2);
  console.log("App-server reviewed a pending tool call without exposing tools or review messages.");
} finally {
  rpc?.close();
  await rpc?.childExited;
  server.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
}
