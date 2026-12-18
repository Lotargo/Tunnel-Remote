// Offline Termux experiment. Codex handles the turn and tool call. The adapter
// selects one fixed tool, Qwen supplies only its arithmetic expression.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { initialize, startTransport } from "../transport.mjs";
import { codexConfig, codexConversation } from "../../src/agent-workspace-runtimes.mjs";
import { WorkspaceGit } from "../../src/agent-workspace-git.mjs";

const exec = promisify(execFile);
const task = "Convert hours, minutes and seconds to a total number of seconds. Return only the JavaScript function.";
const signature = "function toSeconds(hours, minutes, seconds) {\n  return";
const source = expression => `export ${signature} ${expression};\n}\n`;
const tests = `import test from "node:test";
import assert from "node:assert/strict";
import { toSeconds } from "./timer.mjs";
for (const [h, m, s, expected] of [[0,0,0,0], [1,0,0,3600], [0,1,1,61], [2,3,4,7384], [24,0,0,86400]]) {
  test([h,m,s].join(":"), () => assert.equal(toSeconds(h,m,s), expected));
}
`;

export function checkedExpression(value) {
  // Only a sum of products of the three arguments and numeric constants.
  assert.equal(typeof value, "string");
  assert.ok(value.length <= 160);
  const terms = value.split("+");
  for (const term of terms) {
    for (const factor of term.split("*")) assert.match(factor.trim(), /^(?:hours|minutes|seconds|[0-9]{1,6})$/);
  }
  return value.trim();
}

async function complete(model, input, tokens) {
  const { stdout } = await exec("llama-completion", ["-m", model, "-t", "2", "-c", "512", "-n", String(tokens),
    "--temp", "0", "--no-display-prompt", "--no-conversation", "--no-repack", "-p", input], { timeout: 120000 });
  return stdout.trim();
}

// Advisory benchmark only. The model's opinion never authorizes a commit.
async function probe(model, code, tap) {
  const counts = tap.match(/^# (pass|fail) \d+$/gm);
  assert.equal(counts?.length, 2);
  const answer = await complete(model, `<|im_start|>system
You are a coding agent. Answer with exactly one action: EDIT to fix broken code, FINISH if it already works.<|im_end|>
<|im_start|>user
Task: convert hours, minutes, seconds to total seconds.
Current JS: return ${code};
Test result: ${counts.join(", ")}
What action should you take?<|im_end|>
<|im_start|>assistant
`, 8);
  const action = answer.match(/^(EDIT|FINISH)\b/)?.[1] || "UNKNOWN";
  const expected = counts.includes("# fail 0") ? "FINISH" : "EDIT";
  console.log("Decision probe", counts.join(", "), action, action === expected ? "correct" : "incorrect");
}

async function generate(model, prompt) {
  const input = `<|im_start|>system
You write JavaScript. Complete the code.<|im_end|>
<|im_start|>user
${prompt}<|im_end|>
<|im_start|>assistant
${signature}`;
  const start = performance.now();
  const stdout = await complete(model, input, 36);
  const expression = checkedExpression(stdout.match(/^\s*([^;\n]+);/)?.[1]);
  console.log("Qwen", Math.round(performance.now() - start), "ms", expression);
  return expression;
}

async function run(model, benchmark) {
  assert.equal(process.platform, "android", "Run inside Termux on Android");
  const root = await mkdtemp(join(homedir(), "timer-lab-"));
  const git = async (...args) => (await exec("git", args, { cwd: root })).stdout.trim();
  const test = () => exec(process.execPath, ["--test", "--test-reporter=tap", "timer.test.mjs"], { cwd: root, timeout: 20000 });
  console.log(process.platform, process.arch, process.version, await git("--version"));
  console.log((await exec("codex", ["--version"])).stdout.trim(), root);
  await git("init", "-b", "main");
  await git("config", "user.name", "Timer Lab");
  await git("config", "user.email", "lab@example.invalid");
  await git("config", "commit.gpgsign", "false");
  await git("config", "core.hooksPath", "/dev/null");
  await writeFile(join(root, "timer.mjs"), source("seconds"));
  await writeFile(join(root, "timer.test.mjs"), tests);
  await git("add", "timer.mjs", "timer.test.mjs");
  await git("commit", "-m", "Reproduce incorrect timer conversion");
  const initial = await test().catch(error => {
    if (error.code !== 1 || !error.stdout.includes("ERR_ASSERTION")) throw error;
    return error;
  });
  assert.match(initial.stdout, /^# fail 4$/m);
  console.log("Initial tests failed as expected");
  if (benchmark) await probe(model, "seconds", initial.stdout);

  const tool = { name: "set_timer_expression", description: "Replace only the return expression and run timer tests.",
    inputSchema: { type: "object", properties: { expression: { type: "string" } }, required: ["expression"], additionalProperties: false } };
  const token = randomUUID();
  const result = "Tests passed " + randomUUID();
  let step = 0, proposal, failure, rpc, report;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/" + token + "/responses") return res.writeHead(404).end();
    try {
      const data = [];
      for await (const chunk of req) data.push(chunk);
      const body = JSON.parse(Buffer.concat(data).toString());
      let item;
      if (++step === 1) {
        const prompt = body.input.filter(i => i.role === "user").at(-1)?.content.find(c => c.type === "input_text")?.text;
        assert.equal(prompt, task);
        assert.ok(body.tools.some(t => t.name === tool.name));
        proposal = await generate(model, prompt);
        item = { type: "function_call", id: "fc_timer", call_id: "call_timer", name: tool.name,
          arguments: JSON.stringify({ expression: proposal }) };
      } else {
        assert.equal(step, 2);
        assert.ok(JSON.stringify(body.input).includes(result), "Missing test receipt from Codex");
        item = { type: "message", id: "msg_timer", role: "assistant", content: [{ type: "output_text", text: result }] };
      }
      const id = "resp_" + step;
      const events = [
        { type: "response.created", response: { id } },
        { type: "response.output_item.done", item },
        { type: "response.completed", response: { id, status: "completed", output: [item] } },
      ];
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(events.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""));
    } catch (error) {
      failure ??= error;
      res.writeHead(400).end();
    }
  });
  const home = await mkdtemp(join(tmpdir(), "timer-codex-"));
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = "http://127.0.0.1:" + server.address().port + "/" + token;
    await mkdir(join(home, "work"));
    await writeFile(join(home, "config.toml"), [
      'model_provider = "timer"', codexConfig.replace('web_search = "live"', 'web_search = "disabled"'),
      '[model_providers.timer]', 'name = "Timer Lab"', 'base_url = "' + url + '"', 'wire_api = "responses"',
      'request_max_retries = 0', 'stream_max_retries = 0',
    ].join("\n"));
    const cwd = join(home, "work");
    const { PATH, PREFIX, TMPDIR, SHELL, LANG, LD_PRELOAD } = process.env;
    rpc = startTransport("codex", cwd, { env: { PATH, PREFIX, TMPDIR, SHELL, LANG, LD_PRELOAD, HOME: home, CODEX_HOME: home },
      onRpcError: (method, error) => console.error(method, error.message) });
    await initialize(rpc, "codex", { experimentalApi: true });
    const chat = await codexConversation({ rpc, cwd }, { model: "qwen2.5-coder" }, [tool]);
    console.log("Codex app-server ready");
    const reply = await chat.prompt(task, async (name, args) => {
      try {
        assert.equal(name, tool.name);
        assert.equal(args.expression, proposal);
        await writeFile(join(root, "timer.mjs"), source(checkedExpression(args.expression)));
        report = (await test()).stdout;
        assert.match(report, /^# pass 5$/m);
        return result;
      } catch (error) { failure ??= error; throw error; }
    }, AbortSignal.timeout(150000), () => {});
    assert.equal(reply, result);
    assert.equal(step, 2);
  } catch (error) {
    throw failure ?? error;
  } finally {
    rpc?.close();
    await rpc?.childExited;
    server.close();
    await rm(home, { recursive: true, force: true });
  }
  if (benchmark) await probe(model, proposal, report);
  const session = new WorkspaceGit();
  const signal = AbortSignal.timeout(30000);
  const send = request => session.request({ action: "git", ...request }, signal);
  const { repo } = await send({ op: "open", path: root });
  const status = () => send({ op: "status", repo });
  const state = await status();
  assert.deepEqual(state.files.map(f => f.path), ["timer.mjs"]);
  const file = { repo, version: state.version, group: "worktree", item: 0 };
  console.log((await send({ op: "diff", ...file })).patch);
  await send({ op: "stage", ...file });
  await send({ op: "commit", repo, version: (await status()).version, message: "Include hours and minutes in timer conversion" });
  assert.equal(await git("status", "--porcelain"), "");
  assert.equal(await git("rev-list", "--count", "HEAD"), "2");
  console.log(await git("log", "--oneline", "-2"));
  console.log("PASS | 5 tests | clean working tree");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const model = args.find(arg => arg !== "--probe") || join(homedir(), "coder.gguf");
  await run(resolve(model), args.includes("--probe"));
}
