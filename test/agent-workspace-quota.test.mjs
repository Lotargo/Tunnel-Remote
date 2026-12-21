import assert from "node:assert/strict";
import test from "node:test";
import { codexQuota, agyQuota, AccountQuotas } from "../src/agent-workspace-quota.mjs";
import { WorkspaceBroker } from "../src/agent-workspace-broker.mjs";
import { WorkspaceJournal } from "../src/agent-workspace-journal.mjs";

test("Codex returns actual quota windows without inventing missing limits", () => {
  const primary = { usedPercent: 34, windowDurationMins: 10080, resetsAt: 1798322754 };
  assert.deepEqual(codexQuota({ rateLimits: { primary, secondary: null } }), [
    { label: "Codex", windows: [{ label: "7 дней", remainingPercent: 66, resetAt: 1798322754000 }] },
  ]);
  const groups = codexQuota({ rateLimitsByLimitId: {
    codex: { primary, secondary: { usedPercent: 100, windowDurationMins: 300 } },
    extra: { limitName: "Extra", primary: { usedPercent: 15, windowDurationMins: 60 } },
  } });
  assert.equal(groups[0].windows[1].remainingPercent, 0);
  assert.equal(groups[0].windows[1].resetAt, null);
  assert.equal(groups[1].label, "Extra");
  assert.equal(groups[1].windows[0].remainingPercent, 85);
  assert.deepEqual(codexQuota({ rateLimits: {} }), []);
});

test("Antigravity keeps model groups and ignores missing or invalid fractions", () => {
  const data = { command: { data: { groups: [
    { name: "Gemini", buckets: [
      { window: "weekly", remaining_fraction: 0.75, reset_time: "2026-12-28T02:00:38Z" },
      { window: "5h", remaining_fraction: 0 },
      { window: "5h", remaining_fraction: null },
    ] },
    { name: "Claude and GPT", buckets: [{ window: "weekly", remaining_fraction: 0.42 }] },
  ] } } };
  assert.deepEqual(agyQuota(data), [
    { label: "Gemini", windows: [
      { label: "7 дней", remainingPercent: 75, resetAt: Date.parse("2026-12-28T02:00:38Z") },
      { label: "5 часов", remainingPercent: 0, resetAt: null },
    ] },
    { label: "Claude and GPT", windows: [{ label: "7 дней", remainingPercent: 42, resetAt: null }] },
  ]);
});

test("quota is an account-level request for Codex and Antigravity only", async () => {
  const controller = new AbortController();
  const journal = new WorkspaceJournal(":memory:");
  const snapshot = { status: "ready", checkedAt: 123, groups: [] };
  const providers = [];
  const broker = new WorkspaceBroker({ journal, owner: "owner", workspace: "workspace", device: "device", names: [],
    signal: controller.signal, call: () => { throw new Error("unexpected remote tool"); }, emit: () => {},
    runtimes: { quota(provider, signal) { providers.push(provider); assert.equal(signal, controller.signal); return snapshot; } } });
  try {
    assert.deepEqual(await broker.request({ action: "quota", provider: "codex" }), snapshot);
    assert.deepEqual(await broker.request({ action: "quota", provider: "agy" }), snapshot);
    await assert.rejects(broker.request({ action: "quota", provider: "opencode" }));
    await assert.rejects(broker.request({ action: "quota", provider: "codex", account: "other" }));
    assert.deepEqual(providers, ["codex", "agy"]);
    assert.equal((await new AccountQuotas({ available: () => false }).read("codex", controller.signal)).status, "unavailable");
  } finally { controller.abort(); await broker.close(); journal.close(); }
});
