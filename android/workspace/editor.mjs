import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const limit = 128 * 1024;
function resolveEntry(root, path) {
  if (!path) return root;
  if (typeof path !== "string" || path.split("/").some(part => !part || [".","..",".git"].includes(part))) throw Error();
  const entry = join(root, path);
  if (realpathSync(dirname(entry)) !== dirname(entry)) throw Error();
  return entry;
}

function read(entry) {
  const stat = lstatSync(entry);
  if (!stat.isFile() || stat.size > limit) throw Error();
  const bytes = readFileSync(entry);
  if (bytes.includes(0)) throw Error();
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const version = createHash("sha256").update(bytes).digest("hex");
  return { text, version, mode: stat.mode & 0o777 };
}

export function edit(root, { action, path, text, version }) {
  const entry = resolveEntry(root, path);
  if (action === "list") {
    if (realpathSync(entry) !== entry) throw Error();
    const items = readdirSync(entry, { withFileTypes: true })
      .filter(item => item.name !== ".git" && (item.isDirectory() || item.isFile()))
      .map(item => ({ name: item.name, folder: item.isDirectory() }))
      .sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name));
    return { state: "files", path, items };
  }
  if (action === "save") {
    if (typeof text !== "string" || Buffer.byteLength(text) > limit) throw Error();
    if (version === null) writeFileSync(entry, text, { flag: "wx" });
    else {
      const current = read(entry);
      if (current.version !== version) throw Error();
      const temp = join(dirname(entry), ".save-" + randomUUID());
      writeFileSync(temp, text, { flag: "wx", mode: current.mode });
      try { renameSync(temp, entry); } catch (error) { unlinkSync(temp); throw error; }
    }
  }
  return { state: "file", path, ...read(entry), saved: action === "save" };
}
