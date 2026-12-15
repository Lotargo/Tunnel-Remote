import { readFile } from "node:fs/promises";
import { getAsset, isSea } from "node:sea";
import { fileURLToPath } from "node:url";

export async function loadViewerAssets() {
  if (isSea()) {
    return {
      html: Buffer.from(getAsset("desktop.html")),
      script: Buffer.from(getAsset("viewer.js")),
    };
  }
  const { build } = await import("esbuild");
  const [html, bundle] = await Promise.all([
    readFile(new URL("./desktop.html", import.meta.url)),
    build({
      entryPoints: [fileURLToPath(new URL("./viewer.mjs", import.meta.url))],
      bundle: true,
      minify: true,
      write: false,
      platform: "browser",
      format: "esm",
      target: "es2022",
    }),
  ]);
  return { html, script: bundle.outputFiles[0].contents };
}
