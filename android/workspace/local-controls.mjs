import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { edit } from "./editor.mjs";

const metadata = z.object({
  name: z.string().trim().max(120).optional(), pin: z.boolean().optional(), archived: z.boolean().optional(),
});

// The listener accepts only local UI requests. Presentation overrides never modify
// the paired PC's history or confer access to a chat.
export function localControls(root, full, lifetime) {
  const scope = createHash("sha256").update(JSON.stringify([root, full])).digest("hex");
  const dir = join(homedir(), ".tunnel", "mobile");
  const file = join(dir, scope + ".json");
  let images, bytes = 0;
  const uploads = new Map();
  lifetime.addEventListener("abort", () => {
    if (images) rmSync(images, { force: true, recursive: true });
    uploads.clear();
  }, { once: true });
  function load() {
    try { return z.record(z.uuid(), metadata).parse(JSON.parse(readFileSync(file, "utf8"))); }
    catch (error) { if (error.code === "ENOENT") return {}; throw error; }
  }
  return (req, signal) => {
    lifetime.throwIfAborted();
    signal.throwIfAborted();
    switch (req.op) {
      case "list": case "read":
        return edit(root, { action: req.op, path: req.path });
      case "labels": return load();
      case "label": {
        const id = z.uuid().parse(req.id);
        const labels = load();
        labels[id] = metadata.parse(req.value);
        mkdirSync(dir, { recursive: true });
        const temp = file + "." + randomUUID();
        writeFileSync(temp, JSON.stringify(labels), { flag: "wx", mode: 0o600 });
        renameSync(temp, file);
        return labels[id];
      }
      case "image": {
        // Images stay on Android. Only the path goes into the prompt, so the
        // regular permission checks still govern client_view_image.
        if (!full || typeof req.chunk !== "string" || req.chunk.length > 48000) throw Error();
        const id = z.uuid().parse(req.id);
        const chunk = Buffer.from(req.chunk, "base64");
        if (!chunk.length || uploads.size > 12 || bytes + chunk.length > 64 * 1024 ** 2) throw Error();
        const item = uploads.get(id) ?? { size: 0, parts: [] };
        bytes += chunk.length;
        item.size += chunk.length;
        if (item.size > 5 * 1024 ** 2) throw Error();
        item.parts.push(chunk);
        if (!req.last) { uploads.set(id, item); return true; }
        uploads.delete(id);
        const data = Buffer.concat(item.parts);
        const signature = data.subarray(0,8).toString("hex");
        const ext = signature === "89504e470d0a1a0a" ? ".png" : signature.startsWith("ffd8ff") ? ".jpg" : null;
        if (!ext) throw Error();
        images ??= mkdtempSync(join(tmpdir(), "photos-"));
        const path = join(images, id + ext);
        writeFileSync(path, data, { flag: "wx", mode: 0o600 });
        return path;
      }
      default: throw Error();
    }
  };
}
