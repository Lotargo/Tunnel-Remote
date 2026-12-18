import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { edit } from "../android/workspace/editor.mjs";
import { localControls } from "../android/workspace/local-controls.mjs";
import { randomUUID } from "node:crypto";

test("Android chat reads only the project and keeps image uploads private to the full session", t => {
  const root = project(t);
  const life = new AbortController();
  t.after(() => life.abort());
  const signal = new AbortController().signal;
  const read = localControls(root, false, life.signal);
  const full = localControls(root, true, life.signal);
  writeFileSync(join(root, "src", "test.txt"), "Текст");
  assert.equal(read({op:"read",path:"src/test.txt"}, signal).text, "Текст");
  assert.throws(() => read({op:"read",path:"../file"}, signal));
  assert.throws(() => full({op:"save",path:"src/test.txt"}, signal));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const upload = {op:"image", id:randomUUID(), chunk:png.subarray(0,5).toString("base64")};
  assert.throws(() => read(upload, signal));
  assert.throws(() => full({...upload,id:"../file"},signal));
  assert.throws(() => full({...upload,last:true},signal));
  assert.equal(full(upload,signal), true);
  const path = full({...upload,chunk:png.subarray(5).toString("base64"),last:true}, signal);
  assert.deepEqual(readFileSync(path), png);
  life.abort();
  assert.throws(() => readFileSync(path), {code:"ENOENT"});
  assert.throws(() => full(upload,signal), {name:"AbortError"});
});

function project(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tr-android-editor-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"));
  return root;
}

test("Android editor creates UTF-8 files, checks revisions and never replaces an existing new file", t => {
  const root = project(t);
  const create = { action: "save", path: "src/пример.js", version: null, text: "hello" };
  const first = edit(root, create);
  assert.throws(() => edit(root, create));
  const save = { ...create, version: first.version, text: "привет" };
  assert.equal(edit(root, save).text, save.text);
  assert.throws(() => edit(root, save));
  assert.equal(readFileSync(join(root, create.path), "utf8"), save.text);
});

test("Android editor excludes Git metadata, traversal, links, binary and oversized files", t => {
  const root = project(t);
  mkdirSync(join(root, ".git"));
  symlinkSync(join(root, "src"), join(root, "alias"), "junction");
  assert.deepEqual(edit(root, { action: "list", path: "" }).items, [{ name: "src", folder: true }]);
  writeFileSync(join(root, "binary"), Buffer.from([255, 0]));
  writeFileSync(join(root, "large"), Buffer.alloc(131073, 65));
  for (const path of ["binary", "large", "src/../binary", "/etc/passwd"])
    assert.throws(() => edit(root, { action: "read", path }));
  for (const path of [".git/config", "../outside", "alias/test", "/outside"])
    assert.throws(() => edit(root, { action: "save", path, text: "value", version: null }));
});
