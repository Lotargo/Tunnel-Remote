import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));

export async function buildSignal(dir) {
  const license = await readFile(join(root, "node_modules/ws/LICENSE"), "utf8");
  await build({
    absWorkingDir: root, entryPoints: ["scripts/signal-server.mjs"],
    outfile: join(dir, "signal-server.cjs"), bundle: true, platform: "node",
    format: "cjs", target: "node24",
    footer: { js: "/* ws\n" + license + "\n*/" },
  });
}

if (import.meta.main) await buildSignal(join(root, ".local/dist"));
