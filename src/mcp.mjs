import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createHash } from "node:crypto";
import packageInfo from "../package.json" with { type: "json" };
import { loadProfile, registerFiles } from "./workspace.mjs";
import { bindSession, registerSession, startOpenCode } from "./opencode.mjs";
import { registerNotebookTools } from "./notebook-tools.mjs";

export async function runMcp(file, pairHash) {
  if (process.env.TR_MXC_REQUIRE_PROXY === "1" &&
      ![process.env.HTTP_PROXY, process.env.HTTPS_PROXY].every(url => /^http:\/\/127\.0\.0\.1:\d+\/?$/.test(url))) {
    throw new Error("MXC не подтвердил локальный прокси Codex.");
  }
  const config = await loadProfile(file);
  const pairAllowed = config.access === "full" || (config.access === "agent" && config.permissions?.default === "deny");
  if (pairHash !== undefined && (!pairAllowed ||
      createHash("sha256").update(JSON.stringify(config)).digest("hex") !== pairHash)) {
    throw new Error("Профиль изменился после создания приглашения.");
  }
  const server = new McpServer({ name: packageInfo.name, version: packageInfo.version });
  const { workspace, access } = config;
  let backend;
  let agent;
  let full;
  let notebook;
  let stopBrowser, stopExtensions;
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    notebook?.close();
    full?.close();
    agent?.close();
    backend?.close();
    void stopExtensions?.().catch(() => {});
    void stopBrowser?.().catch(() => {});
    void server.close();
  }
  process.stdin.once("end", stop);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  function tool(name, description, schema, readOnlyHint, run) {
    return server.registerTool(name, {
      description, inputSchema: z.strictObject(schema),
      annotations: { readOnlyHint },
    }, async (args, { signal }) => {
      try {
        const value = await run(args, signal);
        if (name === "computer_screenshot") {
          const { png, ...frame } = value;
          return { content: [{ type: "text", text: JSON.stringify(frame) },
            { type: "image", data: png, mimeType: "image/png" }] };
        }
        if (Buffer.isBuffer(value)) {
          return { content: [{ type: "image", data: value.toString("base64"), mimeType: name === "client_view_image" && value[0] === 255 ? "image/jpeg" : "image/png" }] };
        }
        return { content: [{ type: "text", text: JSON.stringify(value) }] };
      } catch (error) {
        if (access === "full") {
          return { isError: true, content: [{ type: "text", text: error?.message || "Operation failed" }] };
        }
        // Do not leak absolute host paths, error bodies or launch options to the peer.
        if (error?.code === "ERR_PERMISSION_DENIED" || error?.code === "ERR_APPROVAL") {
          const text = error.code === "ERR_APPROVAL" ? "Нет разового подтверждения владельца на хосте."
            : "Действие запрещено политикой хоста.";
          return { isError: true, content: [{ type: "text", text }] };
        }
        if (error?.code === "ERR_MXC") {
          return { isError: true, content: [{ type: "text", text: "OpenCode в MXC недоступен. Проверьте хост и подключитесь заново." }] };
        }
        if (error?.code === "ERR_AGENT_REVOKED") {
          const text = "Доступ к разделу отозван. Проверьте оставшиеся права через remote_info.";
          return { isError: true, content: [{ type: "text", text }] };
        }
        if (name.startsWith("notebook_")) {
          return { isError: true, content: [{ type: "text", text: name === "notebook_write"
            ? "Отправка не подтверждена. Перед повтором проверьте notebook_read."
            : "Блокнот недоступен или превышен лимит ожиданий. Проверьте remote_info." }] };
        }
        if (name.startsWith("vm_") || (config.vm && name.startsWith("computer_") && error?.code !== "ERR_WINDOW_STALE")) {
          const text = name === "vm_stop" ? "Остановка ВМ не подтверждена. Проверьте контейнер на хосте."
            : name === "vm_start" ? "Один запуск на подключение. Проверьте remote_info, локальный Docker, KVM, образ и свободный том шаблона."
            : "Проверьте ВМ через remote_info. После vm_start дождитесь загрузки и запросите новый снимок до 1600 × 1000.";
          return { isError: true, content: [{ type: "text", text }] };
        }
        if (name.startsWith("computer_")) {
          const text = error?.code === "ERR_WINDOW_STALE" ? "Снимок устарел. Получите новый computer_screenshot."
            : "Действие не подтверждено. Проверьте показ экрана, активное приложение и новый снимок перед повтором.";
          return { isError: true, content: [{ type: "text", text }] };
        }
        if (name.startsWith("window_")) {
          const reasons = {
            ERR_WINDOW_CHANGED: "Снимок устарел из-за изменения формы. Дождитесь обновления и получите новый window_snapshot.",
            ERR_WINDOW_STALE: "Снимок устарел. Проверьте состояние формы через window_snapshot.",
            ERR_CONTROL_UNAVAILABLE: "Элемент недоступен. Проверьте разрешения и состояние окна.",
            ERR_WINDOW_AUTOMATION: "Windows UI Automation не подтвердила действие. Сначала проверьте результат через window_snapshot.",
          };
          const text = reasons[error?.code] ?? "Проверьте доступ к окну на хосте и запросите новый window_snapshot перед действием.";
          return { isError: true, content: [{ type: "text", text }] };
        }
        if (name.startsWith("browser_")) {
          const text = name === "browser_open"
            ? "Браузер не открыл страницу. Проверьте executable, runtime и startUrl на хосте."
            : "Проверьте, что страница открыта. Получите свежий browser_snapshot перед следующим действием.";
          return { isError: true, content: [{ type: "text", text }] };
        }
        const text = name.startsWith("opencode_") || name === "remote_find"
          ? "OpenCode не подтвердил операцию. Проверьте сессию и её каталог перед повтором."
          : "Проверьте относительный путь и доступность файла в профиле MCP.";
        return { isError: true, content: [{ type: "text", text }] };
      }
    });
  }

  tool("remote_info", "Show the access profile and backend version.", {}, true,
    async () => ({
      access, version: packageInfo.version, mode: config.mode,
      capabilities: access === "full"
        ? { desktop: !!full?.desktop, shell: true, files: true, unrestricted: true }
        : await agent?.capabilities(),
      opencode: backend?.version ?? agent?.version() ?? null,
      sandbox: agent?.sandbox?.(),
      notebookAgent: pairHash === undefined ? undefined : !!notebook?.enabled(),
    }));
  if (access === "full") {
    const { registerFullAccess } = await import("./full-access.mjs");
    if (pairHash && process.env.TR_WORKSPACE_CLIENT === "1") {
      const { registerWorkspaceExtensions } = await import("./agent-workspace-extensions.mjs");
      stopExtensions = await registerWorkspaceExtensions(tool);
      if (stopped) return stopExtensions?.();
      if (process.platform !== "android") {
        const { registerWorkspaceBrowser } = await import("./agent-workspace-browser.mjs");
        stopBrowser = registerWorkspaceBrowser(tool, process.connected ? { headless: true, panel: process } : {});
      }
    }
    full = await registerFullAccess(tool);
    if (stopped) return full.close();
    if (pairHash !== undefined && process.connected && process.send && process.env.TR_WORKSPACE_CLIENT !== "1") {
      notebook = registerNotebookTools(tool, process);
    }
  } else if (access === "agent") {
    const { registerAgent } = await import("./agent.mjs");
    agent = await registerAgent(config, tool);
    if (stopped) return agent.close();
    if (pairHash !== undefined && process.connected && process.send) {
      notebook = registerNotebookTools(tool, process);
    }
  } else if (access === "window") {
    const { registerWindow } = await import("./window.mjs");
    await registerWindow(config, tool);
    if (stopped) return;
  } else if (access === "browser") {
    const { registerBrowser } = await import("./browser.mjs");
    if (stopped) return;
    stopBrowser = registerBrowser(config, tool);
  } else {
    registerFiles(workspace, "read", tool);
  }

  try {
    if (access === "delegate") {
      backend = await startOpenCode(config);
      if (stopped) return backend.close();
      const session = bindSession(config, backend.request);
      registerSession(tool, () => session);
    }
    await server.connect(new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 1024 * 1024 }));
    if (pairHash !== undefined) process.stderr.write("MCP_READY\n");
  } catch (error) {
    stop();
    throw error;
  }
}
