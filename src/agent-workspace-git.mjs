import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { realpath } from "node:fs/promises";
import { z } from "zod";

// This endpoint is private to the local workspace window. Neither the agent
// nor its transport can pass a command line, an environment or a remote URL.
const text = z.string().min(1).max(4096).regex(/^[^\0]+$/);
const repo = z.uuid();
const version = z.string().regex(/^[a-f0-9]{64}$/);
const base = { action: z.literal("git") };
const read = { ...base, repo };
const edit = { ...read, version };
const group = z.enum(["index", "worktree"]);
const item = z.number().int().nonnegative();
const request = z.discriminatedUnion("op", [
  z.strictObject({ ...base, op: z.literal("browse") }),
  z.strictObject({ ...base, op: z.literal("open"), path: text }),
  z.strictObject({ ...read, op: z.literal("status") }),
  z.strictObject({ ...edit, op: z.literal("diff"), group, item }),
  z.strictObject({ ...edit, op: z.literal("stage"), group, item: item.optional() }),
  z.strictObject({ ...edit, op: z.literal("commit"), message: z.string().trim().min(1).max(12000).regex(/^[^\0]+$/) }),
  z.strictObject({ ...edit, op: z.literal("branch"), name: text, create: z.boolean() }),
  z.strictObject({ ...edit, op: z.literal("fetch"), remote: text }),
  z.strictObject({ ...edit, op: z.literal("pull") }),
  z.strictObject({ ...edit, op: z.literal("outgoing"), remote: text }),
  z.strictObject({ ...edit, op: z.literal("push"), remote: text, confirmation: z.uuid() }),
  z.strictObject({ ...read, op: z.literal("history") }),
  z.strictObject({ ...read, op: z.literal("show"), oid: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/) }),
]);

const hash = data => createHash("sha256").update(data).digest("hex");
const lines = value => value.split(/\r?\n/).filter(Boolean);
const diffFlags = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "-M"];
const stale = "Состояние Git изменилось. Обновите список и проверьте выбранные файлы.";
class GitError extends Error {}
function check(ok, message = stale) { if (!ok) throw new GitError(message); }

function clean(value) {
  return value.replace(/([a-z][\w+.-]*:\/\/)[^/\s@]+@/gi, "$1")
    .replace(/([a-z][\w+.-]*:\/\/[^\s?#]+)[?#][^\s]*/gi, "$1")
    .replace(/(?:gh[pousr]_|github_pat_|glpat-)[\w-]+/g, "***");
}

function run(cwd, args, signal, { input, diff = false, acceptDifference = false, network = false, discover = false } = {}) {
  signal.throwIfAborted();
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never", LC_ALL: "C" };
  if (!discover) env.GIT_CEILING_DIRECTORIES = dirname(cwd);
  for (const key of ["GIT_DIR","GIT_WORK_TREE","GIT_INDEX_FILE","GIT_COMMON_DIR","GIT_OBJECT_DIRECTORY","GIT_PREFIX","GIT_EXTERNAL_DIFF"]) delete env[key];
  return new Promise((resolveRun, reject) => {
    const child = execFile("git", ["--no-pager", "--literal-pathspecs", "-c", "core.quotepath=false",
      "-c", "color.ui=false", ...args], { cwd, env, signal, windowsHide: true, encoding: "utf8",
      timeout: network ? 120000 : 30000, maxBuffer: diff ? 2 * 1024 * 1024 : 12 * 1024 * 1024 },
    (error, stdout, stderr) => {
      if (!error || (acceptDifference && error.code === 1 && !stderr.includes("fatal:"))) return resolveRun(stdout);
      let message = clean(stderr.trim()).slice(-1800);
      if (error.code === "ENOENT") message = "Не найден Git или папка проекта. Проверьте установку Git и путь.";
      else if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") message = "Слишком большой объём данных для просмотра в панели Git.";
      else if (error.killed) message = "Команда Git прервана. Проверьте состояние репозитория.";
      else if (/not a git repository/i.test(message)) message = "В выбранной папке нет репозитория Git.";
      else if (/authentication failed|could not read username|terminal prompts disabled|permission denied \(publickey\)/i.test(message))
        message = "Git не смог авторизоваться. Проверьте доступ к серверу на ПК с проектом.";
      else if (/non-fast-forward|fetch first|tip of your current branch is behind/i.test(message + "\n" + stdout))
        message = "На сервере есть другие изменения. Получите их перед отправкой.";
      reject(new GitError(message || "Git не выполнил операцию. Обновите состояние репозитория."));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

function browse(signal) {
  check(process.platform === "win32", "Укажите полный путь к папке.");
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
    "$d=New-Object Windows.Forms.FolderBrowserDialog",
    "$d.Description='Git repository'",
    "$d.ShowNewFolderButton=$false",
    "if($d.ShowDialog() -eq 'OK'){[Console]::Write($d.SelectedPath)}",
    "$d.Dispose()",
  ].join("; ");
  return new Promise((done, reject) => execFile("powershell.exe", ["-NoProfile","-STA","-Command",script],
    { windowsHide: true, signal, timeout: 180000 }, (error, path) => error
      ? reject(new GitError("Не удалось открыть диалог. Укажите полный путь к папке.")) : done({ path })));
}

function changes(raw) {
  const state = { files: [], ahead: 0, behind: 0, upstream: "", head: "", branch: "" };
  const rows = raw.split("\0");
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    if (row.startsWith("# ")) {
      const [, key, value, behind] = row.split(" ");
      if (key === "branch.head") state.branch = value === "(detached)" ? "" : value;
      if (key === "branch.oid") state.head = value === "(initial)" ? "" : value;
      if (key === "branch.upstream") state.upstream = value;
      if (key === "branch.ab") { state.ahead = Number(value); state.behind = -Number(behind); }
      continue;
    }
    const kind = row[0];
    const fields = { "?": 1, "1": 8, "2": 9, u: 10 }[kind];
    check(fields, "Неизвестный формат статуса Git.");
    const path = row.split(" ").slice(fields).join(" ");
    check(path && !path.includes("\ufffd"), "Не удалось прочитать имя файла в UTF-8.");
    const entry = { path, index: row[2], worktree: row[3], conflict: kind === "u" };
    if (kind === "?") { entry.index = "."; entry.worktree = "?"; }
    if (kind === "2") entry.from = rows[++i];
    state.files.push(entry);
  }
  return state;
}

function stats(raw) {
  const fields = raw.split("\0"), entries = new Map();
  for (let i = 0; i < fields.length && fields[i]; i++) {
    const [plus, minus, ...rest] = fields[i].split("\t");
    let path = rest.join("\t");
    if (!path) { i += 2; path = fields[i]; }
    entries.set(path, plus === "-" ? { binary: true } : { plus: Number(plus), minus: Number(minus) });
  }
  return entries;
}

function logRows(output) {
  const result = [], fields = output.split("\0");
  for (let i = 0; i + 3 < fields.length; i += 4) {
    result.push({ oid: fields[i], subject: fields[i+1], author: fields[i+2], date: fields[i+3] });
  }
  return result;
}
const logFormat = ["-z", "--format=%H%x00%s%x00%an%x00%cs", "-n", "50"];

export class WorkspaceGit {
  #root;
  #id;
  #push;
  #history = new Set();
  #queue = Promise.resolve();

  // Serialize index changes and revalidate the UI's snapshot at execution time.
  request(input, signal) {
    const result = this.#queue.then(() => this.#handle(request.parse(input), signal)).catch(error => {
      if (error instanceof GitError) throw error;
      throw new GitError("Не удалось выполнить запрос Git. Проверьте путь и обновите панель.");
    });
    this.#queue = result.catch(() => {});
    return result;
  }

  async #status(git) {
    const [raw, refs, remotes, staged, unstaged] = await Promise.all([
      git(["--no-optional-locks", "status", "--porcelain=v2", "--branch", "-z", "--renames", "--untracked-files=all"]),
      git(["for-each-ref", "--format=%(refname:lstrip=2)%09%(upstream:remotename)%09%(upstream:remoteref)", "refs/heads/"]),
      git(["remote"]),
      git(["diff", ...diffFlags, "--cached", "--numstat", "-z"]),
      git(["diff", ...diffFlags, "--numstat", "-z"]),
    ]);
    const state = changes(raw);
    const index = stats(staged), worktree = stats(unstaged);
    for (const file of state.files) {
      file.staged = index.get(file.path);
      file.unstaged = worktree.get(file.path);
    }
    const local = lines(refs).map(ref => ref.split("\t"));
    const [, tracking, merge] = local.find(([branch]) => branch === state.branch) ?? [];
    state.branches = local.map(([branch]) => branch);
    state.remotes = lines(remotes).filter(name => !name.startsWith("-"));
    state.remote = state.remotes.includes(tracking) ? tracking : "";
    state.target = state.remote && merge?.startsWith("refs/heads/") ? merge.slice(11) : state.branch;
    return { ...state, version: hash(JSON.stringify([raw, refs, remotes, staged, unstaged])),
      repo: this.#id, root: this.#root, name: basename(this.#root) };
  }

  async #handle(req, signal) {
    signal.throwIfAborted();
    if (req.op === "browse") return browse(signal);
    if (req.op === "open") {
      check(isAbsolute(req.path), "Укажите полный путь к папке репозитория.");
      const top = await run(req.path, ["rev-parse", "--show-toplevel"], signal, { discover: true });
      const root = await realpath(resolve(top.trimEnd()));
      this.#root = root;
      this.#id = randomUUID();
      this.#push = undefined;
      this.#history.clear();
    }
    check(this.#root && (req.op === "open" || req.repo === this.#id), "Откройте репозиторий заново.");
    const git = (args, options) => run(this.#root, args, signal, options);
    if (req.op === "history") {
      const commits = logRows(await git(["log", ...logFormat, "HEAD", "--"]));
      this.#history = new Set(commits.map(c => c.oid));
      return commits;
    }
    if (req.op === "show") {
      check(this.#history.has(req.oid));
      return { patch: await git(["show", ...diffFlags, "--format=", req.oid, "--"], { diff: true }) };
    }
    const state = await this.#status(git);
    if (req.op === "open" || req.op === "status") return state;
    check(req.version === state.version);
    const { branch, head, files } = state;
    if (req.op === "diff" || req.op === "stage") {
      const isIndex = req.group === "index";
      const chosen = files.filter((file, i) => (req.item === undefined || req.item === i) &&
        file[req.group] !== "." && !(isIndex && file.conflict));
      check(chosen.length);
      const paths = chosen.flatMap(file => file.from && file[req.group] === "R" ? [file.from, file.path] : [file.path]);
      if (req.op === "diff") {
        const untracked = chosen[0].worktree === "?" && !isIndex;
        const patch = await git(["diff", ...diffFlags, ...(untracked ? ["--no-index", "--", "/dev/null", paths[0]] :
          [...(isIndex ? ["--cached"] : []), "--", ...paths])], { diff: true, acceptDifference: untracked });
        return { patch };
      }
      check(req.item !== undefined || !chosen.some(file => file.conflict), "Сначала разрешите конфликты по одному.");
      await git([...(isIndex ? ["reset", "-q"] : ["add", "-A"]), "--pathspec-from-file=-", "--pathspec-file-nul"],
        { input: paths.join("\0") + "\0" });
      return { ok: true };
    }
    if (req.op === "commit") {
      check(files.some(f => f.index !== ".") && !files.some(f => f.conflict), "Подготовьте файлы и разрешите конфликты.");
      await git(["commit", "-F", "-"], { input: req.message + "\n" });
      return { ok: true };
    }
    if (req.op === "branch") {
      check(!req.name.startsWith("-") && req.name !== "HEAD", "Недопустимое имя ветки.");
      if (req.create) {
        await git(["check-ref-format", "refs/heads/" + req.name]);
        await git(["switch", "-c", req.name]);
      } else {
        check(state.branches.includes(req.name) && !files.length, "Сначала зафиксируйте изменения.");
        await git(["switch", "--no-guess", req.name]);
      }
      return { ok: true };
    }
    if (req.op === "pull") {
      check(state.remote && state.upstream && !files.length && branch, "Для pull нужна чистая ветка с настроенным сервером.");
      await git(["pull", "--ff-only", "--no-rebase", "--no-autostash", "--", state.remote, "refs/heads/" + state.target], { network: true });
      return { ok: true };
    }
    check(state.remotes.includes(req.remote), "Выберите настроенный сервер Git.");
    if (req.op === "fetch") {
      await git(["fetch", "--no-recurse-submodules", "--", req.remote], { network: true });
      return { ok: true };
    }
    check(head && branch, "Для отправки нужна локальная ветка с коммитами.");
    const target = state.remote === req.remote ? state.target : branch;
    const urls = lines(await git(["remote", "get-url", "--push", "--all", req.remote]));
    check(urls.length === 1, "Для отправки выберите сервер с одним адресом push.");
    const binding = hash(JSON.stringify([state.repo, head, branch, req.remote, target, urls]));
    if (req.op === "outgoing") {
      const ref = "refs/remotes/" + req.remote + "/" + target;
      const present = (await git(["for-each-ref", "--format=%(refname)", ref])).trim().split(/\r?\n/).includes(ref);
      const commits = logRows(await git(["log", ...logFormat, present ? ref + "..HEAD" : "HEAD", "--"]));
      const confirmation = randomUUID();
      this.#push = { binding, confirmation };
      return { confirmation, url: clean(urls[0]), target, commits, present };
    }
    const preview = this.#push;
    this.#push = undefined;
    check(preview?.binding === binding && preview.confirmation === req.confirmation, "Подтвердите отправку заново.");
    await git(["-c", "remote." + req.remote + ".mirror=false", "push", "--porcelain", "--no-force", "--no-follow-tags",
      "--recurse-submodules=no", ...(!state.remote ? ["--set-upstream"] : []), "--", req.remote,
      "refs/heads/" + branch + ":refs/heads/" + target], { network: true });
    return { ok: true };
  }
}
