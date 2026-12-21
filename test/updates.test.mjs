import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { checkUpdate, downloadUpdate, installerName, newerVersion, Updates, verifyManifest } from "../src/updates.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const bytes = Buffer.from("example installer bytes");
const metadata = { product: "tunnel-remote", platform: "windows-x64", version: "0.30.0", size: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex") };

function manifest(info = metadata) {
  const payload = Buffer.from(JSON.stringify(info));
  return JSON.stringify({ payload: payload.toString("base64"), signature: sign(null, payload, privateKey).toString("base64") });
}

test("release manifests authenticate the product, version, size and digest", () => {
  assert.deepEqual(verifyManifest(manifest(), publicKey), metadata);
  const modified = JSON.parse(manifest());
  modified.payload = Buffer.from(JSON.stringify({ ...metadata, version: "0.31.0" })).toString("base64");
  assert.throws(() => verifyManifest(JSON.stringify(modified), publicKey));
  assert.throws(() => verifyManifest(manifest(), generateKeyPairSync("ed25519").publicKey));
  assert.throws(() => verifyManifest(manifest({ ...metadata, product: "other" }), publicKey));
  assert.throws(() => verifyManifest(manifest({ ...metadata, version: "0.30.0-beta.1" }), publicKey));
  assert.ok(newerVersion("0.10.0", "0.9.9"));
  assert.equal(newerVersion("0.29.0", "0.30.0"), false);
  assert.equal(newerVersion("0.30.0", "0.30.0"), false);
});

test("update discovery follows only approved HTTPS release redirects and ignores older releases", async () => {
  const signal = new AbortController().signal;
  const urls = [];
  const fetcher = async url => {
    urls.push(url.href);
    return url.hostname === "github.com" ? new Response(null, { status: 302, headers: { Location: "https://release-assets.githubusercontent.com/fixture" } })
      : new Response(manifest());
  };
  assert.deepEqual(await checkUpdate("0.29.0", signal, { fetcher, publicKey }), { status: "available", metadata });
  assert.match(urls[0], /Lotargo\/Tunnel-Remote\/releases\/latest\/download/);
  assert.deepEqual(await checkUpdate("0.30.0", signal, { fetcher, publicKey }), { status: "current" });
  assert.deepEqual(await checkUpdate("0.29.0", signal, { fetcher: async () => new Response(null, { status: 404 }), publicKey }), { status: "unavailable" });
  await assert.rejects(checkUpdate("0.29.0", signal, { fetcher: async () => new Response(null, { status: 302, headers: { Location: "https://example.test/installer" } }), publicKey }));
});

test("download authenticates the installer before returning a runnable path", async t => {
  const controller = new AbortController(), progress = [];
  const staged = await downloadUpdate(metadata, controller.signal, { fetcher: async url => {
    assert.match(url.href, new RegExp("/download/v0\\.30\\.0/" + installerName));
    return new Response(bytes);
  }, progress: value => progress.push(value) });
  t.after(() => rm(staged.directory, { recursive: true, force: true }));
  assert.deepEqual(await readFile(staged.path), bytes);
  assert.equal(progress.at(-1), 100);
  await assert.rejects(downloadUpdate(metadata, controller.signal, { fetcher: async () => new Response(Buffer.alloc(bytes.length)) }));
  await assert.rejects(downloadUpdate(metadata, controller.signal, { fetcher: async () => new Response(Buffer.alloc(bytes.length + 1)) }));
  await assert.rejects(downloadUpdate(metadata, controller.signal, { fetcher: async () => new Response(bytes.subarray(1)) }));
});

test("the panel stages an update and launches only after a separate installation request", async t => {
  const events = [];
  const updates = new Updates(event => events.push(event));
  updates.available = metadata;
  t.mock.method(globalThis, "fetch", async () => new Response(bytes));
  await updates.download();
  const staged = updates.staged;
  t.after(() => rm(staged.directory, { recursive: true, force: true }));
  assert.equal(events.at(-1).updateStatus, "ready");
  assert.equal(events.some(event => event.installer), false);
  updates.install();
  assert.deepEqual(events.at(-1), { state: "update", updateStatus: "install", updateVersion: metadata.version,
    installer: staged.path, sha256: metadata.sha256 });
  assert.equal(updates.preserve, true);
  await updates.discard();
  assert.equal(updates.preserve, false);
  await assert.rejects(readFile(staged.path), { code: "ENOENT" });
  updates.close();
});
