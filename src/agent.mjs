import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { decision } from "./permissions.mjs";
import { harnessPaths, readPolicy, registerFiles, workspaceRoot } from "./workspace.mjs";
import { registerHarness } from "./opencode.mjs";
import { registerBrowser } from "./browser.mjs";
import { registerWindow, registerComputer } from "./window.mjs";

// A connection can only lose grants. New or modified grants require a fresh connection.
export async function registerAgent(config, tool) {
  const sections = new Map();
  const session = randomUUID();
  let version = () => null;
  let sandbox;
  let stopped = false;

  function revoke(section) {
    if (section.state !== "active") return;
    section.state = "revoked";
    section.controller.abort(Object.assign(new Error("Access revoked"), { code: "ERR_AGENT_REVOKED" }));
    for (const remove of section.tools) remove();
    void section.close?.().catch(() => {});
  }

  async function refresh() {
    const current = await readPolicy(config.profilePath).catch(() => null);
    if (stopped) return;
    for (const [name, section] of sections) {
      if (section.state !== "active") continue;
      if (current?.access !== "agent" || !isDeepStrictEqual(current.permissions, config.permissions) ||
          !isDeepStrictEqual(current[name], config[name])) {
        revoke(section);
      } else if (section.check && !await section.check().catch(() => false)) {
        revoke(section);
      }
    }
  }

  function scopedTool(...grants) {
    return (name, description, schema, readOnly, run) => {
      if (config.permissions?.enabledTools && !config.permissions.enabledTools.includes(name)) return;
      const handle = tool(name, description, schema, readOnly, async (args, signal) => {
        const active = AbortSignal.any([signal, ...grants.map(section => section.controller.signal)]);
        await refresh();
        active.throwIfAborted();
        try {
          const effect = decision(config.permissions, name, args);
          if (effect === "deny") throw Object.assign(new Error("Denied"), { code: "ERR_PERMISSION_DENIED" });
          if (effect === "ask") {
            const { requestApproval } = await import("./review.mjs");
            const approved = await requestApproval(config, session, name, args, active);
            await refresh();
            active.throwIfAborted();
            if (!approved) throw Object.assign(new Error("Not approved"), { code: "ERR_APPROVAL" });
          }
          const result = await run(args, active);
          // Discard pending data if the owner revoked access during a slow operation.
          await refresh();
          active.throwIfAborted();
          return result;
        } catch (error) {
          active.throwIfAborted();
          throw error;
        }
      });
      let removed = false;
      const remove = () => {
        if (removed) return;
        removed = true;
        handle.remove();
      };
      for (const section of grants) section.tools.push(remove);
    };
  }

  for (const name of ["files", "browser", "window", "computer", "vm", "opencode"]) {
    if (!config[name]) continue;
    const section = {
      mode: config[name].mode, state: "active", controller: new AbortController(), tools: [],
    };
    sections.set(name, section);
    const register = scopedTool(section);
    if (name === "files") {
      section.check = async () => await workspaceRoot(config.files.workspace, config.profilePath) === config.root;
      registerFiles(config.root, section.mode, register);
    } else if (name === "browser") {
      section.close = registerBrowser(config.browser, register);
    } else if (name === "vm") {
      const { registerVm } = await import("./vm.mjs");
      const vm = registerVm(config.vm, register);
      section.check = vm.current;
      section.close = vm.close;
      sandbox = vm.info;
    } else if (name === "opencode") {
      const files = sections.get("files");
      section.check = async () => (section.mode !== "tools" || files?.state === "active") &&
        isDeepStrictEqual(await harnessPaths(config), config.harness);
      if (config.opencode.sandbox) {
        const { registerMxc } = await import("./mxc.mjs");
        const worker = registerMxc(config, section.controller.signal, register, files && scopedTool(section, files), () => {
          if (section.state !== "active") return;
          section.state = "unavailable";
          for (const remove of section.tools) remove();
        });
        version = () => worker.version;
        sandbox = () => ({
          scope: "opencode", type: "mxc", state: worker.state,
          ...(section.mode !== "tools" && {
            projectWrite: section.mode === "build", network: config.opencode.sandbox.network,
            persist: config.opencode.sandbox.persist,
          }),
        });
      } else {
        version = registerHarness(config, section.controller.signal, register, files && scopedTool(section, files));
      }
    } else {
      section.check = await (name === "computer" ? registerComputer : registerWindow)(config, register);
      if (!section.check) section.state = "unavailable";
    }
  }

  let checking = false;
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      await refresh();
    } finally {
      checking = false;
    }
  }, 500);
  timer.unref();

  return {
    version: () => version(),
    sandbox,
    async capabilities() {
      await refresh();
      return Object.fromEntries([...sections].map(([name, { mode, state }]) => [name, { mode, state }]));
    },
    close() {
      stopped = true;
      clearInterval(timer);
      for (const section of sections.values()) {
        section.controller.abort();
        if (section.state === "active") void section.close?.().catch(() => {});
      }
    },
  };
}
