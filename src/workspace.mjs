import { lstat, open, opendir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, parse, relative, sep } from "node:path";
import { z } from "zod";
import { permissions } from "./permissions.mjs";
import { vmProfile } from "./vm-runtime.mjs";

const absolute = z.string().refine(isAbsolute);
const controlID = z.string().regex(/^[A-Za-z0-9_.-]{1,96}$/);
const windowSettings = z.strictObject({
  mode: z.enum(["view", "interact"]).default("view"),
  executable: absolute,
  controls: z.array(z.strictObject({
    id: controlID,
    action: z.enum(["read", "fill", "invoke"]).default("read"),
  })).min(1).max(32),
}).refine(({ controls, mode }) =>
  new Set(controls.map(c => c.id)).size === controls.length &&
  (mode === "interact" || controls.every(c => c.action === "read")));

const sessionID = z.string().regex(/^ses_[a-zA-Z0-9]+$/);
const workspaceProfile = z.strictObject({
  workspace: absolute,
  access: z.enum(["read", "delegate"]).default("read"),
  opencode: absolute.optional(),
  sessionID: sessionID.optional(),
});

const browserControl = z.strictObject({
  id: controlID,
  name: z.string().trim().min(1).max(160).regex(/^[^\x00-\x1f\x7f]+$/),
  action: z.enum(["click", "fill"]),
  role: z.enum(["button", "link", "checkbox", "radio", "tab", "textbox", "searchbox"]),
}).refine(c => (c.action === "fill") === ["textbox", "searchbox"].includes(c.role));

const browserSettings = z.strictObject({
  mode: z.enum(["view", "interact"]).default("view"),
  controls: z.array(browserControl).min(1).max(32).optional(),
  executable: absolute,
  startUrl: z.string().url().refine(value => {
    const url = new URL(value);
    return !url.username && !url.password &&
      (url.protocol === "https:" || (url.protocol === "http:" &&
       ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)));
  }),
}).refine(({ mode, controls }) => !controls || (mode === "interact" &&
  new Set(controls.map(c => c.id)).size === controls.length &&
  new Set(controls.map(c => c.role + ":" + c.name.replace(/\s+/g, " "))).size === controls.length));

const windowProfile = windowSettings.safeExtend({ access: z.literal("window") });
const browserProfile = browserSettings.safeExtend({ access: z.literal("browser") });
const fullProfile = z.strictObject({ access: z.literal("full") });
const agentProfile = z.strictObject({
  access: z.literal("agent"),
  permissions: permissions.optional(),
  vm: vmProfile.optional(),
  computer: z.strictObject({
    mode: z.enum(["view", "interact"]).default("view"),
    minutes: z.number().int().min(1).max(60).default(10),
  }).optional(),
  files: z.strictObject({
    workspace: absolute,
    mode: z.enum(["list", "read"]).default("list"),
  }).optional(),
  browser: browserSettings.optional(),
  window: windowSettings.optional(),
  opencode: z.strictObject({
    executable: absolute,
    workspace: absolute,
    mode: z.enum(["tools", "plan", "build"]).default("tools"),
    sessionID: sessionID.optional(),
    sandbox: z.strictObject({
      type: z.literal("mxc"), codex: absolute, persist: z.boolean().default(false),
      network: z.enum(["offline", "loopback"]).default("offline"),
    }).optional(),
  }).refine(c => c.mode === "tools" ? !c.sessionID && !c.sandbox?.persist && c.sandbox?.network !== "loopback" :
    !c.sessionID || !c.sandbox || c.sandbox.persist).optional(),
}).refine(({ files, browser, window, opencode, computer, vm }) =>
  vm ? !(files || browser || window || opencode || computer) : !!(files || browser || window || opencode || computer))
  .refine(({ computer, vm, permissions }) => !(computer || vm) || permissions?.default === "deny")
  .refine(({ browser, permissions }) => browser?.mode !== "interact" || !!browser.controls ||
    !permissions?.rules.some(rule => rule.tool.startsWith("browser_") && rule.id !== undefined));

export function inside(root, file) {
  const part = relative(root, file);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
}

export async function readPolicy(file = join(homedir(), ".tunnel-remote", "mcp.json")) {
  try {
    const data = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
    if (data?.access === "full") return { ...fullProfile.parse(data), profilePath: await realpath(file) };
    if (data?.access === "agent") return { ...agentProfile.parse(data), profilePath: await realpath(file) };
    if (data?.access === "window") return { ...windowProfile.parse(data), profilePath: await realpath(file) };
    return data?.access === "browser" ? browserProfile.parse(data) : workspaceProfile.parse(data);
  } catch {
    throw new Error("Проверьте файл профиля MCP и обязательные поля выбранного режима.");
  }
}

export async function workspaceRoot(workspace, file) {
  const root = await realpath(workspace);
  if (!(await lstat(root)).isDirectory() || root === parse(root).root ||
      inside(root, await realpath(file)) || inside(root, homedir())) {
    throw new Error("Выберите отдельный каталог проекта вне каталога конфигурации.");
  }
  return root;
}

export async function harnessPaths(config) {
  const root = await workspaceRoot(config.opencode.workspace, config.profilePath);
  const executable = await realpath(config.opencode.executable);
  if (inside(root, executable) || !(await lstat(executable)).isFile()) {
    throw new Error("Укажите CLI OpenCode вне проекта.");
  }
  if (!config.opencode.sandbox) return { root, executable };
  const codex = await realpath(config.opencode.sandbox.codex);
  if (process.platform !== "win32" || basename(codex).toLowerCase() !== "codex.exe" ||
      inside(root, codex) || !(await lstat(codex)).isFile() || !/\.exe$/i.test(executable)) {
    throw new Error("Для MXC нужны Windows и доверенные исполняемые файлы вне проекта.");
  }
  return { root, executable, codex };
}

export async function loadProfile(file = join(homedir(), ".tunnel-remote", "mcp.json")) {
  const config = await readPolicy(file);
  if (config.access === "agent") {
    if (config.files) config.root = await workspaceRoot(config.files.workspace, config.profilePath);
    if (config.opencode) {
      config.harness = await harnessPaths(config);
      if ((config.files || config.opencode.mode === "tools") && config.harness.root !== config.root) {
        throw new Error("Для поиска OpenCode укажите тот же каталог в files и opencode.");
      }
    }
    return config;
  }
  if (config.access === "full" || config.access === "browser" || config.access === "window") return config;
  if (config.access === "delegate" && !config.opencode) {
    throw new Error("Для delegate укажите абсолютный путь к CLI OpenCode v2 в opencode.");
  }
  if (config.access === "read" && (config.opencode || config.sessionID)) {
    throw new Error("Профиль read не запускает OpenCode. Уберите opencode и sessionID.");
  }
  return { ...config, workspace: await workspaceRoot(config.workspace, file) };
}

export function registerFiles(root, mode, tool) {
  const path = z.string().max(1024);
  tool("remote_list", "List a project folder. Use / as separator. Omit path for root.",
    { path: path.optional() }, true, ({ path = "" }) => listFiles(root, path));
  if (mode === "read") {
    tool("remote_read", "Read one UTF-8 project file up to 128 KiB. Use / as separator.",
      { path: path.min(1) }, true, async ({ path }) => ({ text: await readText(root, path) }));
  }
}

// Only portable, relative path components. Exclude Windows streams, devices and aliases.
function visible(name) {
  return !!name && !/^[.]|[. ]$|[\\/:*?"<>|\x00-\x1f~]/.test(name) &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name) &&
    !/^(?:node_modules|id_rsa|id_ed25519|credentials|secrets?)(?:\.|$)|\.(?:pem|pfx|key|ppk|p12)$/i.test(name);
}

async function entry(root, path) {
  const parts = path === "" ? [] : path.split("/");
  if (!parts.every(visible)) throw new Error("Недопустимый относительный путь.");
  let target = root;
  for (const part of parts) {
    target = join(target, part);
    if ((await lstat(target)).isSymbolicLink()) throw new Error("Ссылки недоступны.");
  }
  const canonical = await realpath(target);
  if (!inside(root, canonical)) throw new Error("Путь вне проекта.");
  return canonical;
}

// OpenCode returns ranked paths. Recheck every entry against the same rules as
// remote_list/remote_read, including junctions, hidden files and hard links.
export async function filterMatches(root, matches) {
  const entries = [];
  for (const match of matches.slice(0, 100)) {
    if (typeof match?.path !== "string" || match.path.length > 1024) continue;
    const path = match.path.split(sep).join("/").replace(/\/$/, "");
    if (!path) continue;
    try {
      const stat = await lstat(await entry(root, path));
      if (stat.isDirectory()) entries.push({ path, type: "directory" });
      else if (stat.isFile() && stat.nlink === 1) entries.push({ path, type: "file" });
    } catch { /* Missing or outside the file grant. */ }
    if (entries.length === 30) break;
  }
  return { entries };
}

export async function listFiles(root, path) {
  const result = [];
  for await (const item of await opendir(await entry(root, path))) {
    if (!visible(item.name) || !(item.isDirectory() || item.isFile())) continue;
    if (result.length === 500) return { entries: result, truncated: true };
    result.push({ name: item.name, type: item.isDirectory() ? "directory" : "file" });
  }
  return { entries: result, truncated: false };
}

export async function readText(root, path) {
  const name = await entry(root, path);
  if (!(await lstat(name)).isFile()) throw new Error("Нужен обычный файл.");
  const file = await open(name, "r");
  try {
    const stat = await file.stat();
    const limit = 128 * 1024;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error("Файл недоступен.");
    const buffer = Buffer.alloc(limit + 1);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await file.read(buffer, used, buffer.length - used, used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    const bytes = buffer.subarray(0, used);
    if (used > limit || bytes.includes(0)) throw new Error("Нужен текстовый файл до 128 КиБ.");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally {
    await file.close();
  }
}
