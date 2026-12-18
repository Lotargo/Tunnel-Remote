// Termux only. The CLI owns its model, tools and login. The test reopens a
// fresh ACP session through the same transport used by Tunnel Assistant.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { connectHarness } from "../harness.mjs";
import { initialize, startTransport } from "../transport.mjs";

const [provider, model] = process.argv.slice(2);
assert.equal(process.platform, "android", "Run in Termux");
assert.ok(["opencode", "agy"].includes(provider), "Specify opencode or agy");
const root = await mkdtemp(join(homedir(), "acp-lab-"));
const command = process.env.TR_ANDROID_ACP || provider;
const cwd = process.env.TR_ANDROID_ACP ? "/work" : root;
const marker = randomUUID();
const file = join(root, "timer.mjs");
const header = `// ${marker}\nexport function toSeconds(hours, minutes, seconds) {\n  return `;
const footer = ";\n}\n";
await writeFile(file, header + "seconds" + footer);
const tests = `import test from "node:test";
import assert from "node:assert/strict";
import { toSeconds } from "./timer.mjs";
for (const [h,m,s,want] of [[0,0,0,0],[1,0,0,3600],[0,2,3,123],[2,3,4,7384],[24,0,0,86400]]) {
  test([h,m,s].join(":"), () => assert.equal(toSeconds(h,m,s), want));
}
`;
const suite = join(root, "timer.test.mjs");
await writeFile(suite, tests);
const test = () => execFileSync(process.execPath, ["--test", "--test-reporter=tap", "timer.test.mjs"],
  { cwd: root, encoding: "utf8", timeout: 15000 });
assert.throws(test, error => error.status === 1 && /^# fail 4$/m.test(error.stdout));
const report = { provider, platform: process.platform, arch: process.arch, root };
const launch = () => startTransport(provider, root, {
  command, args: ["acp"],
  env: { ...process.env, TR_ANDROID_LAB_ROOT: root },
  onRpcError(method, error) {
    report.error = { method, code: error.code,
      loginRequired: /sign in|login|authenticat|not signed in/i.test(error.message) };
  },
});
let rpc;
try {
  rpc = launch();
  const capabilities = await initialize(rpc, provider);
  report.initialized = true;
  report.canResume = !!capabilities?.loadSession;
  const created = await rpc.request("session/new", { cwd, mcpServers: [] }, 60000);
  report.created = !!created.sessionId;
  const selection = created.configOptions?.find(option => option.id === "model");
  const models = created.models?.availableModels ?? selection?.options ?? [];
  report.models = models.map(item => item.modelId ?? item.value);
  if (model) {
    assert.ok(report.models.includes(model), "Model is missing from this agent's catalogue");
    rpc.close();
    await rpc.childExited;
    rpc = launch();
    const turn = await connectHarness(rpc, provider, created.sessionId, cwd);
    report.resumed = true;
    if (selection) {
      const selected = await rpc.request("session/set_config_option", {
        sessionId: created.sessionId, configId: "model", value: model,
      }, 30000);
      report.selected = selected.configOptions.find(item => item.id === "model")?.currentValue;
    } else {
      await rpc.request("session/set_model", { sessionId: created.sessionId, modelId: model }, 30000);
      report.selected = model;
    }
    assert.equal(report.selected, model);
    const events = [];
    report.events = events;
    const reply = await turn("Use your native tools to read timer.mjs and timer.test.mjs in the current directory. " +
      "Fix toSeconds so that the tests pass. Edit only the return expression using parameters, integers, + and *. " +
      "Preserve the exact formatting and the comment. Do not run commands, modify tests or access other files. " +
      "Reply with only the UUID from the comment.",
      AbortSignal.timeout(180000), (type, label) => {
        if (["running", "done", "failed", "permission"].includes(type)) events.push([type, label]);
      });
    report.markerReturned = reply.text.trim() === marker;
    const output = await readFile(file, "utf8");
    assert.equal(await readFile(suite, "utf8"), tests, "Test file changed");
    assert.ok(output.startsWith(header) && output.endsWith(footer), "Unexpected source changes");
    const expression = output.slice(header.length, -footer.length);
    assert.ok(expression.length <= 160);
    for (const factor of expression.split(/[+*]/)) {
      assert.match(factor.trim(), /^(?:hours|minutes|seconds|[0-9]{1,6})$/);
    }
    report.expression = expression;
    assert.match(test(), /^# pass 5$/m);
    report.testsPassed = 5;
    assert.ok(report.markerReturned, "Missing file marker");
  }
} catch (error) {
  if (!report.error?.loginRequired) throw error;
  process.exitCode = 2;
} finally {
  rpc?.close();
  await rpc?.childExited;
  console.log(JSON.stringify(report, null, 2));
}
