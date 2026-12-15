// Explicit, offline lifecycle check. No desktop input, credentials or retained images.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { readPolicy } from "../src/workspace.mjs";

if (process.argv.length !== 3) throw new Error("Usage: node scripts/check-vm.mjs <vm-profile.json>");
const path = resolve(process.argv[2]);
if (!(await readPolicy(path)).vm) throw new Error("Use a dedicated VM profile only");
const client = new Client({ name: "vm-check", version: "1" });
const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const transport = new StdioClientTransport({
  command: process.env.TR_EXE || process.execPath,
  args: [...(process.env.TR_EXE ? [] : [cli]), "mcp", "--config", path],
  maxBufferSize: 10 * 1024 * 1024,
});
const call = name => client.callTool({ name, arguments: {} });
const data = async name => {
  const result = await call(name);
  assert.ok(!result.isError, result.content[0].text);
  return JSON.parse(result.content[0].text);
};
try {
  await client.connect(transport);
  assert.equal((await data("remote_info")).sandbox.scope, "vm");
  assert.equal((await data("vm_start")).state, "running");
  const frame = await call("computer_screenshot");
  assert.equal(frame.content[1]?.mimeType, "image/png", frame.content[0].text);
  const { width, height } = JSON.parse(frame.content[0].text);
  assert.equal((await data("vm_stop")).state, "stopped");
  assert.equal((await call("computer_screenshot")).isError, true);
  console.log("VM started, captured %dx%d, stopped and rejected a new capture.", width, height);
} finally {
  await client.close();
}
