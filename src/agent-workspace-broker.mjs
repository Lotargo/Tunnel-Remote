import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AgentWorkspaceConnections } from "./agent-workspace.mjs";
import { assessOperation, mandatoryReview, recordEvidence, reviewContext, unavailable } from "./agent-workspace-review.mjs";
import { parseWorkspaceCall, workspaceCatalog, sessionTools, workspaceTools } from "./agent-workspace-tools.mjs";
import { unavailableQuota } from "./agent-workspace-quota.mjs";

const id = z.uuid();
const provider = z.enum(["codex", "opencode", "agy"]);
const accessMode = z.enum(["ask", "auto", "full"]);
async function reviewWithTimeout(review, input, signal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(45000)]);
  const interrupted = Promise.withResolvers();
  const abort = () => interrupted.reject(deadline.reason);
  deadline.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([assessOperation(review, input, deadline), interrupted.promise]);
  } catch {
    signal.throwIfAborted();
    return { allow: false, reason: unavailable };
  } finally { deadline.removeEventListener("abort", abort); }
}

const model = z.string().min(1).max(512);
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("providers") }),
  z.strictObject({ action: z.literal("models"), provider }),
  z.strictObject({ action: z.literal("quota"), provider: z.enum(["codex", "agy"]) }),
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({ action: z.literal("history"), chat: id, before: z.number().int().positive().optional() }),
  z.strictObject({ action: z.literal("new"), provider, model, mode: accessMode.optional(), effort: z.string().min(1).max(64).optional() }),
  z.strictObject({ action: z.literal("prompt"), chat: id, text: z.string().trim().min(1).max(16000) }),
  z.strictObject({ action: z.literal("cancel"), chat: id }),
  z.strictObject({ action: z.literal("approval"), approval: id, allow: z.boolean(), remember: z.boolean().optional() }),
  z.strictObject({ action: z.literal("answer"), question: id, answers: z.array(z.string().max(4096)).max(12) }),
  z.strictObject({ action: z.literal("accessDefault"), mode: accessMode.optional() }),
  z.strictObject({ action: z.literal("access"), chat: id, mode: accessMode }),
  z.strictObject({ action: z.literal("revoke"), chat: id }),
]);

const errors = new Set(["CHAT_UNAVAILABLE", "DEVICE_OFFLINE", "PROVIDER_UNAVAILABLE", "MODEL_UNAVAILABLE", "TOOL_DENIED", "BUSY", "CANCELLED"]);
export const workspaceError = error => errors.has(error?.message) ? error.message : "WORKSPACE_FAILED";

// One broker is attached to one confirmed pair. It never accepts a destination
// or a native thread ID from the chat UI or the model.
export class WorkspaceBroker {
  #runtimes = new Map();
  #catalogs = new Map();
  #approvals = new Map();
  #busy = new Map();
  #modes = new Map();
  #modeChanges = new Map();
  #defaultMode = "ask";
  #desktop = Promise.resolve();
  #idle = new Map();
  #closing = new Map();
  #questions = new Map();
  #closed = false;

  constructor({ journal, runtimes, owner, device, workspace, names, call, signal, emit }) {
    Object.assign(this, { journal, runtimes, owner, device, workspace, names, signal, emit });
    this.connections = new AgentWorkspaceConnections();
    this.endpoint = this.connections.attach({ principalId: owner, deviceId: device, call, signal });
    signal.addEventListener("abort", () => { void this.close(); }, { once: true });
  }

  #mode(chat) { return this.#modes.get(chat) ?? "ask"; }

  #checkMode(mode) {
    if (mode !== "ask" && !this.names.includes("shell_exec")) throw new Error("TOOL_DENIED");
  }

  #setMode(chat, mode) {
    this.#checkMode(mode);
    if (this.#mode(chat) !== mode) {
      this.#modes.set(chat, mode);
      this.#modeChanges.get(chat)?.abort();
      this.#modeChanges.delete(chat);
      this.emit({ type: "access", chat, mode });
    }
    return { mode };
  }

  async request(input, requestId = randomUUID()) {
    if (this.#closed) throw new Error("DEVICE_OFFLINE");
    this.signal.throwIfAborted();
    const request = command.parse(input);
    const { owner, workspace, journal } = this;
    switch (request.action) {
      case "providers": return [
        { id: "codex", name: "Codex", available: this.runtimes.available("codex") },
        { id: "opencode", name: "OpenCode", available: this.runtimes.available("opencode") },
        { id: "agy", name: "Antigravity", available: this.runtimes.available("agy") },
      ];
      case "models": return this.models(request.provider);
      case "quota": return this.runtimes.quota?.(request.provider, this.signal) ?? unavailableQuota();
      case "list": return journal.list(owner, workspace).map(chat => ({
        ...chat, running: this.#busy.has(chat.id), mode: this.#mode(chat.id),
      }));
      case "history": return journal.history(owner, workspace, request.chat, request.before);
      case "new": {
        const selected = (await this.models(request.provider)).find(item => item.id === request.model);
        if (!selected || (request.effort && !selected.efforts?.some(effort => effort.id === request.effort))) throw new Error("MODEL_UNAVAILABLE");
        this.signal.throwIfAborted();
        const mode = request.mode ?? this.#defaultMode;
        this.#checkMode(mode);
        const chat = journal.create(owner, workspace, request.provider, request.model, request.effort);
        this.#modes.set(chat.id, mode);
        return { ...chat, mode };
      }
      case "prompt": return this.prompt(request.chat, request.text, requestId);
      case "cancel": {
        journal.get(owner, workspace, request.chat);
        this.#busy.get(request.chat)?.abort(new Error("CANCELLED"));
        return { cancelled: true };
      }
      case "accessDefault":
        if (request.mode) {
          this.#checkMode(request.mode);
          this.#defaultMode = request.mode;
          this.emit({ type: "accessDefault", mode: request.mode });
        }
        return { mode: this.#defaultMode, available: this.names.includes("shell_exec") };
      case "access":
        journal.get(owner, workspace, request.chat);
        return this.#setMode(request.chat, request.mode);
      case "revoke": {
        journal.get(owner, workspace, request.chat);
        this.#setMode(request.chat, "ask");
        return { revoked: true };
      }
      case "answer": {
        const answer = this.#questions.get(request.question);
        answer?.(request.answers);
        return { accepted: !!answer };
      }
      case "approval": {
        const pending = this.#approvals.get(request.approval);
        pending?.answer(request.allow, request.remember);
        return { accepted: !!pending };
      }
    }
  }

  async models(provider) {
    if (!this.runtimes.available(provider)) throw new Error("PROVIDER_UNAVAILABLE");
    if (!this.#catalogs.has(provider)) {
      const pending = this.runtimes.catalog(provider, this.signal).catch(error => {
        this.#catalogs.delete(provider);
        throw error;
      });
      this.#catalogs.set(provider, pending);
    }
    return this.#catalogs.get(provider);
  }

  async ask(chat, questions, signal) {
    signal.throwIfAborted();
    if (!questions.length || questions.length > 12 || questions.some(q => q.isSecret)) return { answers: {} };
    const question = randomUUID(), pending = Promise.withResolvers();
    const abort = () => pending.resolve([]);
    this.#questions.set(question, pending.resolve);
    signal.addEventListener("abort", abort, { once: true });
    try {
      this.emit({ type: "question", chat, question, title: this.journal.get(this.owner, this.workspace, chat).title,
        questions: questions.map(q => ({ text: q.question, options: q.options?.map(opt => opt.label) })) });
      const values = await pending.promise;
      return { answers: Object.fromEntries(questions.map((q, i) => [q.id, { answers: values[i] ? [values[i]] : [] }])) };
    } finally {
      signal.removeEventListener("abort", abort);
      this.#questions.delete(question);
      this.emit({ type: "approvalClosed", chat, approval: question });
    }
  }

  async approve(chat, name, args, signal, reason) {
    const approval = randomUUID();
    const pending = Promise.withResolvers();
    const rememberable = this.names.includes("shell_exec") && !Object.hasOwn(sessionTools, name);
    const answer = (allow, remember) => {
      if (!this.#approvals.delete(approval)) return;
      if (allow && remember && rememberable && !signal.aborted) this.#setMode(chat, "full");
      pending.resolve(allow);
    };
    const abort = () => answer(false);
    const timer = setTimeout(abort, 120000);
    signal.addEventListener("abort", abort, { once: true });
    this.#approvals.set(approval, { chat, tool: name, answer });
    this.emit({ type: "approval", chat, approval, tool: name, arguments: args, rememberable, reason, title: this.journal.get(this.owner, this.workspace, chat).title });
    try { return await pending.promise; }
    finally {
      clearTimeout(timer);
      this.#approvals.delete(approval);
      signal.removeEventListener("abort", abort);
      this.emit({ type: "approvalClosed", chat, approval });
    }
  }

  async prompt(chatId, text, requestId) {
    if (this.#busy.has(chatId)) throw new Error("BUSY");
    const { journal, owner, workspace } = this;
    const chat = journal.get(owner, workspace, chatId);
    if (!this.runtimes.available(chat.provider)) throw new Error("PROVIDER_UNAVAILABLE");
    const existing = journal.claim(owner, workspace, chatId, requestId);
    if (existing) {
      if (existing === "completed") return { status: "completed", duplicate: true };
      throw new Error(existing === "running" ? "BUSY" : "WORKSPACE_FAILED");
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.signal]);
    clearTimeout(this.#idle.get(chatId));
    this.#idle.delete(chatId);
    this.#busy.set(chatId, controller);
    const binding = this.connections.bind({ ...this.endpoint, sessionId: chatId });
    const previousRequests = journal.history(owner, workspace, chatId)
      .filter(message => message.role === "user").slice(-2).map(message => message.body);
    const evidence = {};
    const { tools, help } = workspaceCatalog(this.names, chat.provider);
    let toolQueue = Promise.resolve();
    const execute = async (name, args) => {
      signal.throwIfAborted();
      if (name === "help") return help(args);
      const session = chat.provider === "codex" && Object.hasOwn(sessionTools, name);
      const parsed = session ? sessionTools[name].schema.parse(args) : parseWorkspaceCall(this.names, name, args);
      const operation = randomUUID();
      const detail = parsed.command || parsed.path || parsed.to;
      const report = (status, extra) => this.emit({ type: "tool", chat: chatId, tool: name, operation, status, ...extra });
      const authorize = async () => {
        if (session) {
          if (!await this.approve(chatId, name, parsed, signal)) throw new Error("TOOL_DENIED");
          return signal;
        }
        // Each verdict is valid only for this exact invocation and mode.
        while (true) {
          signal.throwIfAborted();
          const mode = this.#mode(chatId);
          if (!this.#modeChanges.has(chatId)) this.#modeChanges.set(chatId, new AbortController());
          const lease = AbortSignal.any([signal, this.#modeChanges.get(chatId).signal]);
          if (mode === "full") return lease;
          if (!workspaceTools[name].mutation && !mandatoryReview(name, parsed)) return lease;
          const context = reviewContext(name, parsed, evidence);
          const protectedField = name === "browser_fill" && context.page?.target?.endsWith(" [protected]");
          let reason = protectedField ? "Ввод в защищённое поле. Значение скрыто." : undefined;
          if (mode === "auto" && !protectedField) {
            report("reviewing");
            const result = await reviewWithTimeout(runtime.review, {
              currentTask: text, previousRequests, name, args: parsed, context,
            }, lease).catch(error => {
              if (!lease.aborted) throw error;
            });
            if (lease.aborted) continue;
            if (result.allow) return lease;
            reason = result.reason;
          }
          if (reason) report("waiting");
          const visible = name === "browser_fill" && (protectedField || !context.page?.target)
            ? { ...parsed, text: "••••••" } : parsed;
          const allowed = await this.approve(chatId, name, visible, lease, reason);
          if (lease.aborted) continue;
          if (!allowed) throw new Error("TOOL_DENIED");
          return lease;
        }
      };
      try {
        const lease = await authorize();
        lease.throwIfAborted();
        report("running", { name: detail, detail });
        let output;
        if (session) {
          const child = journal.create(owner, workspace, chat.provider, chat.model, chat.effort);
          void this.prompt(child.id, parsed.task, randomUUID()).catch(() => {});
          this.emit({ type: "chat", chat: child.id });
          output = JSON.stringify({ chat: child.id, status: "started" });
        } else if (name.startsWith("computer_") || name.startsWith("clipboard_")) {
          // The client's physical desktop is shared across chats.
          const next = this.#desktop.then(() => {
            lease.throwIfAborted();
            return binding.call(name, parsed, signal);
          });
          this.#desktop = next.catch(() => {});
          output = await next;
        } else output = await binding.call(name, parsed, signal);
        recordEvidence(evidence, name, output);
        report("done");
        return output;
      } catch (error) {
        if (!signal.aborted) report("failed");
        throw error;
      }
    };
    const invoke = (name, args) => {
      // Parallel subagents may read files and run independent commands. Order
      // stateful actions against the shared tab, pointer and extension clients.
      if (typeof name === "string" && /^(?:fs_|remote_|shell_exec$)/.test(name)) return execute(name, args);
      const next = toolQueue.then(() => execute(name, args));
      toolQueue = next.catch(() => {});
      return next;
    };
    let runtime;
    try {
      this.emit({ type: "message", chat: chatId, message: journal.append(owner, workspace, chatId, "user", text) });
      this.emit({ type: "turn", chat: chatId, status: "running" });
      if (this.#closing.has(chatId)) await this.#closing.get(chatId);
      signal.throwIfAborted();
      runtime = this.#runtimes.get(chatId);
      if (!runtime) {
        runtime = await this.runtimes.open(chat, tools, signal);
        signal.throwIfAborted();
        this.#runtimes.set(chatId, runtime);
        journal.setNative(owner, workspace, chatId, runtime.nativeId);
      }
      const output = await runtime.prompt(text, invoke, signal, delta => {
        if (!signal.aborted) this.emit({ type: "delta", chat: chatId, text: delta });
      }, activity => {
        if (!signal.aborted) this.emit({ type: "tool", chat: chatId, ...activity });
      }, questions => this.ask(chatId, questions, signal));
      signal.throwIfAborted();
      this.emit({ type: "message", chat: chatId, message: journal.append(owner, workspace, chatId, "assistant", output.slice(0, 100000)) });
      journal.finish(owner, workspace, chatId, requestId, "completed");
      this.emit({ type: "turn", chat: chatId, status: "completed" });
      return { status: "completed" };
    } catch (error) {
      if (process.env.TR_WORKSPACE_DIAGNOSTICS === "1") console.error("Turn diagnostic:", String(error?.message ?? error)
        .replace(/Bearer\s+\S+/gi, "Bearer [redacted]").replace(/\b[A-Za-z0-9_-]{48,}\b/g, "[redacted]").slice(0, 500));
      // Aborted or failed native conversations are reopened explicitly next turn.
      if (runtime) { this.#runtimes.delete(chatId); await runtime.close().catch(() => {}); }
      const reason = signal.aborted ? "CANCELLED" : workspaceError(error);
      if (!this.signal.aborted) {
        journal.finish(owner, workspace, chatId, requestId, "failed");
        this.emit({ type: "message", chat: chatId, message: journal.append(owner, workspace, chatId, "system", reason) });
        this.emit({ type: "turn", chat: chatId, status: "failed", error: reason });
      }
      throw new Error(reason);
    } finally {
      controller.abort();
      this.#busy.delete(chatId);
      this.#modeChanges.delete(chatId);
      // Release idle native processes and their private credential copies.
      if (!this.#closed && this.#runtimes.has(chatId)) {
        this.#idle.set(chatId, setTimeout(async () => {
          this.#idle.delete(chatId);
          this.#runtimes.delete(chatId);
          const closing = runtime.close().catch(() => {});
          this.#closing.set(chatId, closing);
          await closing;
          this.#closing.delete(chatId);
        }, 180000).unref());
      }
    }
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const controller of this.#busy.values()) controller.abort(new Error("CANCELLED"));
    for (const timer of this.#idle.values()) clearTimeout(timer);
    this.#idle.clear();
    this.#modes.clear();
    for (const pending of this.#approvals.values()) pending.answer(false);
    await Promise.allSettled([...this.#closing.values(), ...Array.from(this.#runtimes.values(), runtime => runtime.close())]);
    this.#runtimes.clear();
  }
}
