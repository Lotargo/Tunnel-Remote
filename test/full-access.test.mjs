import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { notebookStream } from "../src/notebook.mjs";
import { RemoteDesktopClient, RemoteDesktopHost } from "../src/remote-desktop.mjs";
import { startFullDesktop } from "../src/full-access.mjs";
import { isShortCode, openInvite, publishShortCode, resolveShortCode, sealInvite } from "../src/short-code.mjs";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

function parseJsonResult(res) {
  assert.equal(res.isError, undefined, "Unexpected MCP error: " + JSON.stringify(res));
  const text = res.content.find(c => c.type === "text")?.text;
  return JSON.parse(text);
}

test("full access MCP profile exposes unrestricted files, shell, and desktop tools", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tr-full-"));
  const profile = join(dir, "full.json");
  await writeFile(profile, JSON.stringify({ access: "full" }));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, "mcp", "--config", profile],
  });
  const client = new Client({ name: "test-full", version: "1.0.0" });
  try {
    await client.connect(transport);
    const info = parseJsonResult(await client.callTool({ name: "remote_info", arguments: {} }));
    assert.equal(info.access, "full");
    assert.equal(info.capabilities.files, true);
    assert.equal(info.capabilities.shell, true);
    assert.equal(info.capabilities.unrestricted, true);

    const drives = parseJsonResult(await client.callTool({ name: "fs_drives", arguments: {} }));
    assert.ok(Array.isArray(drives.drives) && drives.drives.length > 0);

    const sub = join(dir, "sub");
    await client.callTool({ name: "fs_mkdir", arguments: { path: sub } });
    const f1 = join(sub, "hello.txt");
    await client.callTool({ name: "fs_write", arguments: { path: f1, content: "Привет, Tunnel Remote!" } });
    const read = parseJsonResult(await client.callTool({ name: "fs_read", arguments: { path: f1 } }));
    assert.equal(read.content, "Привет, Tunnel Remote!");

    const listed = parseJsonResult(await client.callTool({ name: "fs_list", arguments: { path: sub } }));
    assert.equal(listed.entries.length, 1);
    assert.equal(listed.entries[0].name, "hello.txt");

    const f2 = join(sub, "renamed.txt");
    await client.callTool({ name: "fs_move", arguments: { from: f1, to: f2 } });
    await client.callTool({ name: "fs_delete", arguments: { path: f2 } });

    const sh = parseJsonResult(await client.callTool({
      name: "shell_exec",
      arguments: { command: "Write-Output 'ok-42'" },
    }));
    assert.equal(sh.exitCode, 0);
    assert.match(sh.stdout, /ok-42/);

    if (process.platform === "win32" && info.capabilities.desktop) {
      const shot = await client.callTool({
        name: "computer_screenshot",
        arguments: { maxWidth: 640, maxHeight: 400 },
      });
      if (!shot.isError) {
        const meta = JSON.parse(shot.content[0].text);
        assert.ok(meta.width > 0 && meta.width <= 640);
        assert.ok(meta.height > 0 && meta.height <= 400);
        assert.equal(shot.content[1].type, "image");
        assert.equal(shot.content[1].mimeType, "image/png");
        assert.ok(shot.content[1].data.startsWith("iVBORw0KGgo"));
      } else {
        // Non-interactive desktop (e.g. headless CI / background agent shell) cannot BitBlt the screen.
        assert.match(shot.content[0].text, /Win32Exception/);
      }
    }
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("RemoteDesktopHost and RemoteDesktopClient stream JPEG frames and input over notebookStream", async () => {
  const hostToClient = new PassThrough();
  const clientToHost = new PassThrough();
  const hostPeer = { stdin: hostToClient, stdout: clientToHost };
  const clientPeer = { stdin: clientToHost, stdout: hostToClient };

  const receivedInput = [];
  const fakeJpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0xFF, 0xD9]);
  const fakeHelper = {
    async call(cmd) {
      if (cmd.action === "screenshot") {
        return { ok: true, width: 640, height: 360, screenWidth: 1920, screenHeight: 1080, format: "jpeg", data: fakeJpeg.toString("base64") };
      }
      if (cmd.action === "clipboard_get") return { ok: true, text: "host-clip" };
      receivedInput.push(cmd);
      return { ok: true };
    },
  };

  let desktopHost, desktopClient;
  const hostBook = notebookStream(hostPeer, "host", () => {}, err => { throw err; }, false, () => {}, undefined, pkt => desktopHost.incoming(pkt));
  const clientBook = notebookStream(clientPeer, "client", () => {}, err => { throw err; }, false, () => {}, undefined, pkt => desktopClient.incoming(pkt));

  desktopHost = new RemoteDesktopHost({
    helper: fakeHelper,
    send: pkt => hostBook.sendDesktop(pkt),
    writableLength: () => hostBook.writableLength(),
  });
  desktopClient = new RemoteDesktopClient({
    send: pkt => clientBook.sendDesktop(pkt),
  });

  const { port, token } = await desktopClient.start();
  const socket = createConnection({ host: "127.0.0.1", port });
  try {
    await new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    socket.write(token + "\n");
    socket.write(JSON.stringify({ op: "start", maxWidth: 640, maxHeight: 360, quality: 60, fps: 10 }) + "\n");
    socket.write(JSON.stringify({ op: "input", cmd: { action: "click", x: 100, y: 200, button: "left" } }) + "\n");

    const frame = await new Promise((resolve, reject) => {
      let buf = Buffer.alloc(0);
      const timer = setTimeout(() => reject(new Error("Timed out waiting for desktop frame")), 4000);
      socket.on("data", chunk => {
        buf = Buffer.concat([buf, chunk]);
        if (buf.length >= 5) {
          const type = buf[0];
          const len = buf.readUInt32BE(1);
          if (buf.length >= 5 + len) {
            clearTimeout(timer);
            resolve({ type, payload: buf.subarray(5, 5 + len) });
          }
        }
      });
    });

    assert.equal(frame.type, 1);
    assert.equal(frame.payload.readUInt16BE(0), 640);
    assert.equal(frame.payload.readUInt16BE(2), 360);
    assert.equal(frame.payload.readUInt16BE(4), 1920);
    assert.equal(frame.payload.readUInt16BE(6), 1080);
    assert.deepEqual(frame.payload.subarray(8), fakeJpeg);

    await new Promise(r => setTimeout(r, 100));
    assert.ok(receivedInput.some(c => c.action === "click" && c.x === 100 && c.y === 200));
  } finally {
    socket.destroy();
    desktopHost.close();
    desktopClient.close();
  }
});

test("RemoteDesktop transfers files on push_files and pulls remote clipboard files (including cut)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tr-rd-fx-"));
  const localSrc = join(dir, "local-upload.txt");
  const remoteSrc = join(dir, "remote-cut.txt");
  await writeFile(localSrc, "from-local-client");
  await writeFile(remoteSrc, "from-remote-host");

  const hostToClient = new PassThrough();
  const clientToHost = new PassThrough();
  const hostPeer = { stdin: hostToClient, stdout: clientToHost };
  const clientPeer = { stdin: clientToHost, stdout: hostToClient };

  const helperCalls = [];
  const fakeHelper = {
    async call(cmd) {
      helperCalls.push(cmd);
      if (cmd.action === "clipboard_get") {
        return { ok: true, kind: "files", paths: [remoteSrc], cut: true };
      }
      return { ok: true };
    },
  };

  let desktopHost, desktopClient;
  const hostBook = notebookStream(hostPeer, "host", () => {}, err => { throw err; }, false, () => {}, undefined, pkt => desktopHost.incoming(pkt));
  const clientBook = notebookStream(clientPeer, "client", () => {}, err => { throw err; }, false, () => {}, undefined, pkt => desktopClient.incoming(pkt));

  desktopHost = new RemoteDesktopHost({
    helper: fakeHelper,
    send: pkt => hostBook.sendDesktop(pkt),
    writableLength: () => hostBook.writableLength(),
  });
  desktopClient = new RemoteDesktopClient({
    send: pkt => clientBook.sendDesktop(pkt),
    writableLength: () => clientBook.writableLength(),
  });

  const { port, token } = await desktopClient.start();
  const socket = createConnection({ host: "127.0.0.1", port });
  const events = [];
  let buf = Buffer.alloc(0);
  const waiters = [];
  socket.on("data", chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 5) {
      const type = buf[0];
      const len = buf.readUInt32BE(1);
      if (buf.length < 5 + len) break;
      const payload = buf.subarray(5, 5 + len);
      buf = buf.subarray(5 + len);
      if (type === 2) {
        const ev = JSON.parse(payload.toString("utf8"));
        events.push(ev);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].pred(ev)) { waiters[i].resolve(ev); waiters.splice(i, 1); }
        }
      }
    }
  });
  const waitEvent = pred => new Promise((resolve, reject) => {
    const found = events.find(pred);
    if (found) return resolve(found);
    const timer = setTimeout(() => reject(new Error("Event timeout")), 5000);
    waiters.push({ pred, resolve: ev => { clearTimeout(timer); resolve(ev); } });
  });

  try {
    await new Promise((res, rej) => { socket.once("connect", res); socket.once("error", rej); });
    socket.write(token + "\n");

    // 1. Push local file to remote clipboard with autoPaste
    socket.write(JSON.stringify({ op: "push_files", paths: [localSrc], target: "clipboard", cut: false, autoPaste: true }) + "\n");
    await waitEvent(e => e.op === "fx_status" && e.text.includes("Вставлено"));
    const setFilesCall = helperCalls.find(c => c.action === "clipboard_set_files");
    assert.ok(setFilesCall && setFilesCall.paths.length === 1);
    assert.equal(await readFile(setFilesCall.paths[0], "utf8"), "from-local-client");
    assert.ok(helperCalls.some(c => c.action === "key" && c.key === "Ctrl+V"));

    // 2. Pull remote cut file into local clipboard, then simulate local Explorer moving it
    socket.write(JSON.stringify({ op: "clipboard_get" }) + "\n");
    const clipEv = await waitEvent(e => e.op === "clipboard_files");
    assert.equal(clipEv.cut, true);
    assert.equal(clipEv.paths.length, 1);
    assert.equal(await readFile(clipEv.paths[0], "utf8"), "from-remote-host");

    // Simulate Explorer moving the staged file (removes it from staging dir)
    await rm(clipEv.paths[0]);
    await waitEvent(e => e.op === "fx_status" && e.text.includes("перемещены"));
    // Verify original remote file was deleted on cut commit
    await assert.rejects(readFile(remoteSrc));
  } finally {
    socket.destroy();
    desktopHost.close();
    desktopClient.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("FullDesktopHost starts and serves named-pipe commands on Windows", { skip: process.platform !== "win32" }, async () => {
  const helper = await startFullDesktop();
  assert.ok(helper);
  try {
    const clip = await helper.call({ action: "clipboard_get" });
    assert.equal(clip.ok, true);
    assert.equal(typeof clip.text, "string");
    try {
      const res = await helper.call({ action: "screenshot", format: "jpeg", quality: 60, maxWidth: 800, maxHeight: 600 });
      assert.equal(res.ok, true);
      assert.equal(res.format, "jpeg");
      assert.ok(res.width > 0 && res.width <= 800);
      assert.ok(res.height > 0 && res.height <= 600);
      const bytes = Buffer.from(res.data, "base64");
      assert.equal(bytes[0], 0xFF);
      assert.equal(bytes[1], 0xD8);
    } catch (error) {
      assert.match(error.message, /Win32Exception/);
    }
  } finally {
    helper.close();
  }
});

test("short code seals and opens TR2 invitations with AES-GCM", () => {
  assert.equal(isShortCode("482 917"), true);
  assert.equal(isShortCode("482-917"), true);
  assert.equal(isShortCode("12345"), false);
  const sample = "TR2|JBVPOZ9HatjWMwvwyVAwVy-MS9XEswxJp38CFPmVTZc|tq5s8g|pair.test123.opentunnel.xyz";
  const sealed = sealInvite(sample, "482917", 123456);
  assert.equal(openInvite(sealed, "482917", 123456), sample);
  assert.equal(openInvite(sealed, "482918", 123456), null);
  assert.equal(openInvite(sealed, "482917", 123457), null);
});

test("short code renewal uses a different code and ignores expired cached invitations", async t => {
  const now = Date.now();
  const bucket = Math.floor(now / 300000);
  const code = "482917";
  const ticket = expiry => `TR2|JBVPOZ9HatjWMwvwyVAwVy-MS9XEswxJp38CFPmVTZc|${Math.floor(expiry / 1000).toString(36)}|pair.test123.opentunnel.xyz`;
  const expired = ticket(now - 1000), fresh = ticket(now + 60000);
  const message = invite => JSON.stringify({ event: "message", message: sealInvite(invite, code, bucket) });
  let cached = [message(fresh), message(expired)].join("\n");
  t.mock.method(globalThis, "fetch", async (_, options) => new Response(options.method === "POST" ? "ok" : cached));
  assert.equal(await resolveShortCode(code), fresh);
  cached = message(expired);
  await assert.rejects(resolveShortCode(code), /срок его действия истёк/);
  const used = new Set([code]);
  const next = await publishShortCode(fresh, undefined, used);
  assert.notEqual(next, code);
  assert.ok(used.has(next));
  assert.notEqual(await publishShortCode(fresh, undefined, used), next);
});

test("attended pairing in full mode negotiates desktop stream and unrestricted MCP over WebRTC", {
  skip: process.env.TR_RTC_TEST !== "1",
  timeout: 30000,
}, async () => {
  const home = await mkdtemp(join(tmpdir(), "tr-full-pair-"));
  const dataDir = join(home, "session");
  const env = { ...process.env, TR_RTC_LOOPBACK_ONLY: "1", TUNNEL_REMOTE_DATA_DIR: dataDir, HOME: home, USERPROFILE: home };
  const startEngine = () => {
    const proc = spawn(process.execPath, [cli, "panel-engine"], { env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    const rl = createInterface({ input: proc.stdout });
    const queue = [];
    const waiters = [];
    rl.on("line", line => {
      const msg = JSON.parse(line);
      if (waiters.length) waiters.shift()(msg);
      else queue.push(msg);
    });
    const next = (pred = () => true) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Engine timeout")), 15000);
      const check = msg => {
        if (pred(msg)) { clearTimeout(timer); resolve(msg); }
        else waiters.push(check);
      };
      while (queue.length) {
        const msg = queue.shift();
        if (pred(msg)) { clearTimeout(timer); return resolve(msg); }
      }
      waiters.push(check);
    });
    const send = obj => proc.stdin.write(JSON.stringify(obj) + "\n");
    return { proc, next, send, close: () => { try { proc.stdin.end(); } catch {} proc.kill(); rl.close(); } };
  };

  const host = startEngine();
  const peer = startEngine();
  let mcp;
  try {
    await host.next(m => m.state === "ready");
    await peer.next(m => m.state === "ready");

    host.send({ action: "host", full: true, bind: "127.0.0.1" });
    const inv = await host.next(m => m.state === "inviting");
    assert.equal(inv.scope, "Полный доступ к ПК");

    peer.send({ action: "client", invite: inv.invite });
    const [hv, cv] = await Promise.all([
      host.next(m => m.state === "verify"),
      peer.next(m => m.state === "verify"),
    ]);
    assert.equal(hv.code, cv.code);

    peer.send({ action: "confirm" });
    host.send({ action: "confirm" });
    const [hc, cc] = await Promise.all([
      host.next(m => m.state === "connected"),
      peer.next(m => m.state === "connected"),
    ]);
    assert.equal(hc.full, true);
    if (process.platform === "win32") {
      assert.equal(hc.desktop, true);
      assert.equal(cc.desktop, true);
      assert.ok(cc.desktopPort > 0);
      assert.ok(typeof cc.desktopToken === "string" && cc.desktopToken.length > 0);
    }

    mcp = new Client({ name: "paired-full-test", version: "1.0.0" });
    await mcp.connect(new StdioClientTransport({
      command: process.execPath,
      args: [cli, "paired"],
      env,
    }));
    const info = parseJsonResult(await mcp.callTool({ name: "remote_info", arguments: {} }));
    assert.equal(info.access, "full");
    assert.equal(info.capabilities.unrestricted, true);

    const sh = parseJsonResult(await mcp.callTool({
      name: "shell_exec",
      arguments: { command: "Write-Output 'paired-ok'" },
    }));
    assert.equal(sh.exitCode, 0);
    assert.match(sh.stdout, /paired-ok/);
  } finally {
    await mcp?.close().catch(() => {});
    host.close();
    peer.close();
    await rm(home, { recursive: true, force: true });
  }
});
