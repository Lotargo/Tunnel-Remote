import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test(
  "saved devices: approval, restart, reverse reconnect, revocation and password pairing",
  {
    skip: process.env.TR_RTC_TEST !== "1",
    // Cold starts of the packaged application can be slow on nested Windows guests.
    timeout: 600000,
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "tr-devices-"));
    const folder = join(dir, "project");
    await mkdir(folder);
    const clients = [];
    t.after(async () => {
      for (const c of clients) if (c.exitCode === null) c.stdin.end();
      await Promise.all(
        clients.map((c) =>
          c.exitCode === null
            ? once(c, "close", { signal: AbortSignal.timeout(6000) }).catch(() => c.kill())
            : null,
        ),
      );
      await rm(dir, { recursive: true, force: true, maxRetries: 4 });
    });
    async function panel(name) {
      const home = join(dir, name);
      await mkdir(home, { recursive: true });
      const env = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        LOCALAPPDATA: home,
        TUNNEL_REMOTE_DATA_DIR: home,
        TR_RTC_LOOPBACK_ONLY: "1",
        TR_DEVICES_LAN_ONLY: "1",
      };
      const p = spawn(
        process.env.TR_EXE || process.execPath,
        [...(process.env.TR_EXE ? [] : [resolve("src/cli.mjs")]), "panel-engine"],
        {
          windowsHide: true,
          stdio: ["pipe", "pipe", "inherit"],
          env,
        },
      );
      clients.push(p);
      const queue = [];
      let book;
      createInterface({ input: p.stdout }).on("line", (line) => {
        const m = JSON.parse(line);
        if (m.book) book = m.book;
        else queue.push(m);
      });
      async function wait(fn) {
        for (let i = 0; i < 1400; i++) {
          if (fn()) return;
          if (p.exitCode !== null) break;
          await sleep(80);
        }
        throw Error(
          name +
            " timeout " +
            queue.map((m) => m.state) +
            " " +
            (book?.info || "") +
            " " +
            book?.contacts[0]?.status,
        );
      }
      const next = async (state) => {
        await wait(() => queue.length);
        const event = queue.shift();
        assert.equal(event.state, state);
        return event;
      };
      const send = (action, fields) => p.stdin.write(JSON.stringify({ action, ...fields }) + "\n");
      const cmd = (op, fields, preset) => send("devices", { command: { op, ...fields }, preset });
      const { mcp } = await next("ready");
      cmd("open");
      await wait(() => book);
      return {
        get book() {
          return book;
        },
        next,
        send,
        cmd,
        wait,
        async readAndDisconnect(path) {
          const adapter = new Client({ name: "password-pairing-test", version: "1" });
          try {
            await adapter.connect(new StdioClientTransport({ ...mcp, env, stderr: "ignore" }));
            const result = await adapter.callTool({ name: "remote_read", arguments: { path } });
            assert.ok(!result.isError);
            send("stop");
            return JSON.parse(result.content[0].text).text;
          } finally {
            await adapter.close();
          }
        },
        interrupt: async () => {
          p.kill();
          await once(p, "close");
        },
        close: async () => {
          p.stdin.end();
          await once(p, "close");
        },
      };
    }
    let host = await panel("host"),
      client = await panel("client");
    const opts = { folder, workspace: true, bind: "127.0.0.1" };
    const id = host.book.id,
      peer = client.book.id;
    host.send("host", opts);
    await host.next("starting");
    const { invite } = await host.next("inviting");
    client.send("client", { invite, remember: true, workspace: true });
    await client.next("starting");
    const v = await host.next("verify");
    assert.ok(v.canRemember);
    assert.equal((await client.next("verify")).code, v.code);
    client.send("confirm");
    host.send("confirm", { remember: true });
    async function connected() {
      await Promise.all([host.next("waiting"), client.next("waiting")]);
      const [a, b] = await Promise.all([host.next("connected"), client.next("connected")]);
      assert.ok(a.workspace && b.workspace);
      assert.equal(a.full, false);
      assert.equal((await fetch(a.workspaceUrl)).status, 200);
    }
    const closed = () => Promise.all([host.next("closed"), client.next("closed")]);
    await connected();
    assert.equal(client.book.contacts[0].id, id);
    host.send("stop");
    await closed();
    await Promise.all([host.close(), client.close()]);
    host = await panel("host");
    client = await panel("client");
    assert.equal(host.book.id, id);
    host.cmd("refresh");
    client.cmd("refresh");
    await client.wait(() => client.book.contacts[0]?.status === "В сети");
    host.cmd("connect", { id: peer });
    await host.next("starting");
    await client.next("starting");
    await connected();
    t.diagnostic("Trusted host initiated after restart");
    await client.interrupt();
    client = await panel("client");
    await host.next("closed");
    await host.next("starting");
    await client.next("starting");
    await connected();
    t.diagnostic("Reconnected after transport loss");
    client.send("stop");
    await closed();
    host.cmd("settings", { name: "Lab", ask: true });
    await host.wait(() => host.book.ask);
    client.cmd("connect", { id });
    await host.next("starting");
    await client.next("starting");
    assert.equal((await host.next("verify")).code, (await client.next("verify")).code);
    client.send("confirm");
    host.send("confirm");
    await connected();
    host.cmd("forget", { id: peer });
    await closed();
    await host.wait(() => !host.book.contacts.length);
    await client.wait(() => !client.book.contacts.length);
    t.diagnostic("Mandatory confirmation and active revocation OK");
    host.cmd("settings", { name: "Lab", ask: false });
    host.cmd("temp", {}, { action: "host", ...opts });
    await host.wait(() => host.book.code);
    client.cmd("login", { id, temporary: true, password: host.book.code }, { action: "client", workspace: true });
    await host.next("starting");
    await client.next("starting");
    await connected();
    assert.equal(host.book.temporary, 0);
    assert.equal(client.book.contacts.length, 0);
    client.send("stop");
    await closed();

    const secondFolder = join(dir, "second-project");
    await mkdir(secondFolder);
    await writeFile(join(folder, "location.txt"), "first device");
    await writeFile(join(secondFolder, "location.txt"), "second device");
    const password = "permanent-pairing-test-password";
    host.cmd("password", { password }, { action: "host", folder, bind: "127.0.0.1" });
    await host.wait(() => host.book.passwordPairing);
    client.cmd("pair", { id, password }, { action: "host", folder: secondFolder, bind: "127.0.0.1" });
    await Promise.all([
      host.wait(() => !host.book.pending && host.book.contacts[0]?.id === peer),
      client.wait(() => !client.book.pending && client.book.contacts[0]?.id === id),
    ]);
    t.diagnostic("Password pairing completed without a session or confirmation");
    await Promise.all([host.close(), client.close()]);
    host = await panel("host");
    client = await panel("client");
    assert.equal(host.book.contacts[0].id, peer);
    assert.equal(client.book.contacts[0].id, id);
    for (const [operator, target, text] of [[host, client, "second device"], [client, host, "first device"]]) {
      operator.cmd("connect", { id: target.book.id });
      assert.equal((await operator.next("starting")).savedRole, "client");
      assert.equal((await target.next("starting")).savedRole, "host");
      await Promise.all([operator.next("waiting"), target.next("waiting")]);
      await Promise.all([operator.next("connected"), target.next("connected")]);
      assert.equal(await operator.readAndDisconnect("location.txt"), text);
      await operator.next("streaming");
      await closed();
    }
    t.diagnostic("Both devices read the other PC's granted folder after restarting, without a password or confirmation");
  },
);
