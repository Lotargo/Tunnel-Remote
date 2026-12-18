const el = (tag, cls, text) => {
  const item = document.createElement(tag);
  if (cls) item.className = cls;
  if (text !== undefined) item.textContent = text;
  return item;
};
const row = (...items) => {
  const box = el("div", "git-row");
  box.append(...items);
  return box;
};
const shorten = hash => hash.slice(0, 8);
const labels = { A: "Добавлен", D: "Удалён", R: "Переименован", M: "Изменён", T: "Изменён тип", "?": "Новый", U: "Конфликт" };

function counters(stats) {
  const box = el("span", "git-stats");
  if (stats?.binary) box.textContent = "BIN";
  else if (stats) {
    if (stats.plus) box.append(el("span", "git-added", "+" + stats.plus));
    if (stats.minus) box.append(el("span", "git-removed", "−" + stats.minus));
  }
  return box;
}

function patchView(patch) {
  const box = el("div", "git-patch");
  if (!patch) return el("div", "git-muted git-empty", "Нет текстовых изменений");
  let left = 0, right = 0, inHunk = false;
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const more = el("button", "git-more", "Показать ещё строки");
  let offset = 0;
  const show = () => {
    more.remove();
    const fragment = document.createDocumentFragment();
    const limit = Math.min(offset + 500, lines.length);
    for (; offset < limit; offset++) {
      const line = lines[offset], match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
      let type = "meta", old = "", next = "";
      if (line.startsWith("diff --git")) inHunk = false;
      if (match) {
        inHunk = true;
        left = Number(match[1]); right = Number(match[2]); type = "hunk";
      } else if (inHunk && ["+", "-", " "].includes(line[0])) {
        type = line[0] === "+" ? "add" : line[0] === "-" ? "remove" : "same";
        if (type !== "add") old = left++;
        if (type !== "remove") next = right++;
      }
      const code = el("div", "git-line " + type);
      code.append(el("span", "", old), el("span", "", next), el("code", "", line));
      fragment.append(code);
    }
    box.append(fragment);
    if (offset < lines.length) box.append(more);
  };
  more.onclick = show;
  show();
  return box;
}

export function createGitPanel({ request, icon, changed }) {
  const root = el("div", "git-workspace");
  const banner = el("div", "git-banner");
  banner.setAttribute("role", "status");
  const view = el("div", "git-view");
  root.append(banner, view);
  let available = false, project, data, remote, path = "", draft = "", page = "changes";
  let busy = false, dirty = false, history = [], preview, expanded, timer;
  const totals = (stagedOnly = false) => {
    let plus = 0, minus = 0;
    for (const file of data.files) for (const group of [file.staged, !stagedOnly && file.unstaged]) {
      plus += group?.plus || 0;
      minus += group?.minus || 0;
    }
    return { plus, minus };
  };
  function announce(message = "", error = false) {
    banner.textContent = message;
    banner.hidden = !message;
    banner.classList.toggle("error", error);
  }
  function task(label, work) {
    if (busy) return;
    busy = true;
    view.inert = true;
    root.setAttribute("aria-busy", "true");
    announce(label);
    return Promise.resolve().then(work).then(message => announce(message || ""))
      .catch(error => announce(String(error), true)).finally(() => {
        busy = false;
        view.inert = false;
        root.setAttribute("aria-busy", "false");
        if (dirty) schedule();
      });
  }
  const action = (op, args = {}) => request({ action: "git", op, ...args });
  const read = (op, args) => action(op, { repo: data.repo, ...args });
  const edit = (op, args) => read(op, { version: data.version, ...args });
  function button(label, fn, glyph, cls = "") {
    const b = el("button", "git-button " + cls);
    b.type = "button";
    b.title = label;
    b.setAttribute("aria-label", label);
    if (glyph) b.append(icon(glyph));
    if (!cls.includes("icon-only")) b.append(el("span", "", label));
    b.onclick = fn;
    return b;
  }
  function select(label, entries, value, selectValue) {
    const field = el("select", "git-select");
    field.setAttribute("aria-label", label);
    field.title = label;
    for (const [id, text] of entries) field.append(new Option(text, id));
    field.value = value;
    field.onchange = () => selectValue(field.value);
    return field;
  }

  async function load(open = false) {
    const result = open ? await action("open", { path: path.trim() }) : await read("status");
    if (open || data.branch !== result.branch || data.root !== result.root) {
      remote = result.remote || (result.remotes.includes("origin") ? "origin" : result.remotes[0]);
      draft = "";
    }
    data = result;
    path = data.root;
    if (!data.remotes.includes(remote)) remote = data.remotes[0];
    expanded = preview = undefined;
    dirty = false;
    page = "changes";
    render();
    changed();
  }
  function refresh() { return task("Обновление…", () => load()); }
  function schedule() {
    dirty = true;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!data || busy || page !== "changes" || expanded || view.contains(document.activeElement)) return;
      refresh();
    }, 850);
  }
  function run(op, args, label, success) {
    return task(label, async () => {
      await edit(op, args);
      if (op === "commit") draft = "";
      try { await load(); }
      catch (error) { throw new Error(success + " Не удалось обновить Git. " + error); }
      return success;
    });
  }
  function choose() {
    const box = el("div", "git-choose");
    const mark = el("div", "git-mark"); mark.append(icon("branch"));
    box.append(mark, el("h2", "", "Изменения Git"));
    if (!available) {
      box.append(el("p", "git-muted", "Для работы с Git подключите рабочую область с доступом к файлам и командам."));
      view.append(box); return;
    }
    box.append(el("p", "git-muted", "Откройте локальный репозиторий. Выбор действует во всех чатах этой вкладки."));
    const input = el("input", "git-path");
    input.placeholder = "Путь к папке репозитория";
    input.setAttribute("aria-label", input.placeholder);
    input.value = path;
    const open = () => {
      path = input.value;
      if (!path.trim()) return input.focus();
      void task("Открытие репозитория…", () => load(true));
    };
    input.onkeydown = event => { if (event.key === "Enter") open(); };
    const browse = button("Выбрать папку", () => task("Выберите папку в Windows…", async () => {
      const result = await action("browse");
      if (result.path) { path = input.value = result.path; await load(true); }
    }), "folder");
    const controls = row(browse, button("Открыть", open, null, "primary"));
    if (project) browse.remove();
    if (data) controls.prepend(button("Назад", () => { page = "changes"; render(); }));
    box.append(input, controls);
    view.append(box);
  }

  function toolbar() {
    const project = button(data.name, () => { page = "open"; path = data.root; render(); }, "folder", "git-project");
    project.title = data.root;
    const reload = button("Обновить", refresh, "reload", "icon-only");
    const branch = button(data.branch || "HEAD " + shorten(data.head), () => { page = "branches"; render(); }, "branch", "git-branch");
    branch.title = data.upstream ? data.branch + " → " + data.upstream : data.branch || "Отсоединённая HEAD";
    const relation = el("span", "git-muted", data.upstream ? "↑" + data.ahead + " ↓" + data.behind : "");
    const spacer = el("span","git-grow");
    const bar = row(project, branch, relation, spacer, reload);
    bar.classList.add("git-toolbar");
    view.append(bar);
    const tabs = row();
    tabs.classList.add("git-tabs");
    const changes = button("Изменения · " + data.files.length, () => { page = "changes"; expanded = undefined; render(); });
    changes.setAttribute("aria-pressed", String(page === "changes"));
    const commits = button("История", () => task("Загрузка истории…", async () => {
      history = data.head ? await read("history") : [];
      page = "history"; expanded = undefined; render();
    }));
    commits.setAttribute("aria-pressed", String(page === "history"));
    tabs.append(changes, commits, el("span","git-grow"));
    if (data.remotes.length) {
      const servers = select("Сервер Git", data.remotes.map(name => [name, name]), remote, name => { remote = name; render(); });
      servers.disabled = page === "push" || page === "pull";
      const fetch = button("Fetch", () => run("fetch", { remote }, "Получение данных…", "Данные сервера обновлены."));
      const pull = button("Pull", () => { page = "pull"; render(); });
      pull.disabled = !data.remote || data.remote !== remote || data.files.length > 0;
      pull.title = pull.disabled ? "Нужна чистая ветка с привязанным сервером" : "Получить изменения без создания слияния";
      const push = button("Push", () => task("Проверка отправки…", async () => {
        preview = await edit("outgoing", { remote }); page = "push"; render();
      }), "up");
      push.disabled = !data.head || !data.branch;
      tabs.append(servers, fetch, pull, push);
    }
    view.append(tabs);
  }
  function confirmPage(box) {
    const sending = page === "push";
    const target = sending ? preview.target : data.target;
    box.append(el("h2", "", sending ? "Отправить коммиты?" : "Получить изменения?"));
    box.append(el("div", "git-ref", data.branch + (sending ? " → " : " ← ") + remote + "/" + target));
    if (sending) {
      box.append(el("p", "git-muted", preview.url));
      if (!preview.present) box.append(el("p", "", "Локальных данных об этой ветке нет. Показаны последние коммиты HEAD."));
      else if (!preview.commits.length) box.append(el("p", "", "По локальным данным нет новых коммитов для отправки."));
      if (preview.commits.length) {
        box.append(el("p", "git-muted", "Будут отправлены все недостающие коммиты до " + shorten(data.head) + ". Показано до 50 по данным последнего Fetch."));
        for (const c of preview.commits) box.append(el("div", "git-outgoing", shorten(c.oid) + "  " + c.subject));
      }
    } else box.append(el("p", "git-muted", "Ветка обновится только при возможности перемотки вперёд (fast-forward)."));
    const go = button(sending ? "Отправить" : "Получить", () => sending
      ? run("push", { remote, confirmation: preview.confirmation }, "Отправка…", "Коммиты отправлены в " + remote + "/" + target)
      : run("pull", {}, "Обновление ветки…", "Ветка обновлена."), sending ? "up" : "down", "primary");
    go.disabled = sending && preview.present && !preview.commits.length;
    box.append(row(button("Отмена", () => { page = "changes"; render(); }), go));
  }
  function branches(box) {
    box.append(el("h3", "", "Локальные ветки"));
    const input = el("input", "git-path"); input.placeholder = "Имя новой ветки";
    const create = button("Создать и перейти", () => run("branch", { create: true, name: input.value.trim() }, "Создание ветки…", "Ветка создана."), "plus");
    create.disabled = !data.head;
    box.append(row(input, create));
    if (data.files.length) box.append(el("p", "git-muted", "Закоммитьте изменения перед переходом на другую существующую ветку."));
    for (const name of data.branches) {
      const current = name === data.branch;
      const change = button(name, () => run("branch", { create: false, name }, "Переключение…", "Текущая ветка · " + name), current ? "check" : "branch", "git-wide");
      change.disabled = current || data.files.length > 0;
      box.append(change);
    }
  }
  function togglePatch(key, fetchPatch, index) {
    if (expanded?.key === key) { expanded = undefined; render(true); return; }
    void task("Загрузка изменений…", async () => {
      const { patch } = await fetchPatch();
      expanded = { key, patch };
      render(true);
      view.querySelectorAll(".git-active")[index || 0]?.scrollIntoView({ block: "nearest" });
    });
  }
  function files(box, group, title) {
    const staged = group === "index";
    const entries = data.files.map((file, item) => ({ file, item })).filter(({ file }) =>
      file[group] !== "." && !(staged && file.conflict));
    if (!entries.length) return;
    const prepare = item => run("stage", { group, item }, "Обновление индекса…", "");
    const all = button(staged ? "Убрать все" : "Подготовить все", () => prepare(undefined), staged ? "minus" : "plus");
    all.disabled = entries.some(({ file }) => file.conflict);
    const heading = row(el("h3", "", title + " · " + entries.length), el("span", "git-grow"), all);
    heading.classList.add("git-group");
    box.append(heading);
    for (const { file, item } of entries) {
      const key = group + item;
      const name = file.from && file[group] === "R" ? file.from + " → " + file.path : file.path;
      const mark = file.conflict ? "U" : file[group];
      const toggle = button(name, () => togglePatch(key, () => edit("diff", { group, item })), expanded?.key === key ? "down" : "next", "git-file");
      toggle.setAttribute("aria-expanded", String(expanded?.key === key));
      const badge = el("span", "git-code code-" + mark, mark);
      badge.title = labels[mark] || mark;
      const change = button(staged ? "Убрать из коммита" : file.conflict ? "Отметить решённым" : "Подготовить файл",
        () => prepare(item), staged ? "minus" : "plus", "icon-only");
      const entry = row(toggle, counters(staged ? file.staged : file.unstaged), badge, change);
      entry.classList.add("git-entry");
      box.append(entry);
      if (expanded?.key === key) { entry.classList.add("git-active"); box.append(patchView(expanded.patch)); }
    }
  }
  function changes(box) {
    if (!data.files.length) box.append(el("div", "git-empty", "Нет изменений в рабочей папке"));
    if (data.files.some(file => file.conflict)) box.append(el("p", "git-removed", "Есть конфликты. Исправьте их в файлах и отметьте как решённые."));
    files(box, "index", "Подготовлено к коммиту");
    files(box, "worktree", "Не подготовлено");
    const form = el("form", "git-commit");
    const input = el("textarea");
    input.rows = 2;
    input.maxLength = 12000;
    input.placeholder = "Сообщение коммита";
    input.setAttribute("aria-label", input.placeholder);
    input.value = draft;
    const count = data.files.filter(file => file.index !== "." && !file.conflict).length;
    const submit = button("Создать коммит", () => form.requestSubmit(), "check", "primary");
    const update = () => {
      draft = input.value;
      submit.disabled = !draft.trim() || !count || data.files.some(file => file.conflict);
    };
    input.oninput = update; update();
    form.onsubmit = event => {
      event.preventDefault();
      if (!submit.disabled) void task("Создание коммита…", async () => {
        await edit("commit", { message: draft });
        draft = "";
        await load();
        return "Создан коммит " + shorten(data.head);
      });
    };
    const hint = !count ? "Выберите файлы кнопкой +" : "В коммите · " + count;
    form.append(input, row(el("span","git-muted",hint), el("span","git-grow"), counters(totals(true)), submit));
    view.append(form);
  }
  function render(keepScroll = false) {
    const before = keepScroll ? view.querySelector(".git-scroll")?.scrollTop : 0;
    view.replaceChildren();
    if (!available || !data || page === "open") return choose();
    toolbar();
    const box = el("div", "git-scroll");
    view.append(box);
    if (page === "changes") changes(box);
    if (page === "branches") branches(box);
    if (page === "push" || page === "pull") confirmPage(box);
    if (page === "history") {
      if (!history.length) box.append(el("div", "git-empty", "В этой ветке пока нет коммитов"));
      for (const c of history) {
        const entry = button(c.subject || "Без заголовка", () => togglePatch(c.oid, () => read("show", { oid: c.oid })), "branch", "git-wide");
        entry.append(el("small", "git-muted", c.author + " · " + c.date + " · " + shorten(c.oid)));
        box.append(entry);
        if (expanded?.key === c.oid) { entry.classList.add("git-active"); box.append(patchView(expanded.patch)); }
      }
    }
    box.scrollTop = before || 0;
  }
  return {
    mount(container) {
      container.replaceChildren(root);
      if (busy) return;
      render();
      if (data && page === "changes") refresh();
      else if (available && !data && project && project === path) void task("Открытие репозитория…", () => load(true));
    },
    enable(value, projectPath) {
      available = value;
      // The initial status carries the path. Later readiness updates omit it.
      if (projectPath) project = projectPath;
      if (!path && projectPath) path = projectPath;
      if (root.isConnected && !busy) render();
    },
    schedule,
    summary() { return data ? { name: data.name, branch: data.branch, count: data.files.length, stats: counters(totals()) } : null; },
  };
}
