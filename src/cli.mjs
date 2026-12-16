import { parseArgs } from "node:util";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import packageInfo from "../package.json" with { type: "json" };
import { connectAgent, connectSsh, forwardSsh } from "./connect.mjs";
import { runDesktop } from "./desktop.mjs";
import { runHost, revokeTunnel } from "./host.mjs";
import { proxySsh, transportOptions } from "./proxy.mjs";
import { createGrant, createPairKey } from "./rtc-signal.mjs";

const rtcOptions = {
  "rtc-key": { type: "string" }, "rtc-lan": { type: "string" },
  "rtc-server": { type: "string" }, stun: { type: "string" },
};
const transportFlags = { ...rtcOptions, transport: { type: "string" } };

const usage = [
  "Tunnel Remote " + packageInfo.version,
  "",
  "  " + packageInfo.name + " app",
  "  " + packageInfo.name + " paired",
  "  " + packageInfo.name + " phone <battery|apps|notifications|screen|open|controls|tap|type|scroll|back> [параметр]",
  "  " + packageInfo.name + " manager-mcp",
  "  " + packageInfo.name + " transfer-mcp",
  "  " + packageInfo.name + " phone-mcp",
  "  " + packageInfo.name + " rtc-key <файл>",
  "  " + packageInfo.name + " rtc-grant <ключ пары> --out <файл>",
  "  " + packageInfo.name + " host [--port 22] [транспорт]",
  "  " + packageInfo.name + " mcp [--config <файл>]",
  "  " + packageInfo.name + " review [--config <файл>]",
  "  " + packageInfo.name + " share-window --pid <номер> [--config <файл>]",
  "  " + packageInfo.name + " share-desktop [--pid <номер> ...] [--config <файл>]",
  "  " + packageInfo.name + " agent <адрес> --user <имя> [параметры SSH]",
  "  " + packageInfo.name + " connect <адрес> --user <имя> [параметры SSH] [-- <команда>]",
  "  " + packageInfo.name + " forward <адрес> --user <имя> [параметры SSH] --local-port <порт> --remote-port <порт>",
  "  " + packageInfo.name + " desktop <адрес> --user <имя> [параметры SSH] [--remote-port 5900]",
  "  " + packageInfo.name + " proxy <адрес> [транспорт]",
  "  " + packageInfo.name + " revoke [--pair]",
  "",
  "Параметры SSH: --identity <файл> --known-hosts <файл> --batch",
  "Транспорт: --transport auto|webrtc|opentunnel",
  "WebRTC: --rtc-key <файл> (--rtc-server https://сервер | --rtc-lan IPv4:порт) [--stun stun:имя:порт]",
  "",
  "app        Открывает окно клиента и хоста в Windows.",
  "paired     Подключает локального MCP-агента к подтверждённому сеансу клиента.",
  "phone      Запрашивает действие на Android в рамках разрешений владельца.",
  "phone-mcp  Предоставляет android_request выбранной сессии по MCP stdio.",
  "rtc-key    Создаёт общий ключ WebRTC для двух ПК.",
  "rtc-grant  Готовит разрешение для сервера согласования.",
  "host       Открывает маршрут к локальному SSH.",
  "mcp        Запускает MCP по stdio с локальным профилем доступа.",
  "review     Принимает разовые запросы подтверждения для профиля agent на хосте.",
  "share-window  Открывает доступ к выбранным элементам одного окна Windows до Ctrl+C.",
  "share-desktop Показывает запрос на доступ к основному экрану. Для ввода укажите PID приложений.",
  "agent      Подключает MCP-клиент к хосту по доверенному SSH.",
  "connect    Открывает терминал по SSH или выполняет одну команду.",
  "forward    Пробрасывает порт между 127.0.0.1 на двух компьютерах.",
  "desktop    Показывает экран VNC в локальном браузере. Требует доверенный ключ сервера.",
  "proxy      Передаёт SSH по stdin/stdout для OpenSSH ProxyCommand.",
  "revoke     Удаляет постоянный адрес туннеля этого приложения.",
  "",
].join("\n");

function readPort(value) {
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Укажите номер порта от 1 до 65535.");
  }
  return port;
}

function readAddress(input) {
  let url;
  try {
    url = new URL(input.includes("://") ? input : "https://" + input);
  } catch {
    throw new Error("Укажите HTTPS-адрес маршрута OpenTunnel.");
  }
  const labels = url.hostname.split(".");
  if (
    url.protocol !== "https:" || url.username || url.password ||
    url.pathname !== "/" || url.search || url.hash ||
    labels.length < 2 || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) ||
    /^\d+$/.test(labels.at(-1)) || url.port === "0"
  ) {
    throw new Error("Укажите HTTPS-адрес маршрута OpenTunnel.");
  }
  return url;
}

function readSshOptions(args, extraOptions = {}) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      user: { type: "string", short: "l" },
      identity: { type: "string", short: "i" },
      "known-hosts": { type: "string" },
      batch: { type: "boolean" },
      ...transportFlags,
      ...extraOptions,
    },
  });
  if (positionals.length !== 1 || !values.user?.trim()) {
    throw new Error("Укажите адрес маршрута и имя пользователя в --user.");
  }
  return {
    ssh: {
      address: readAddress(positionals[0]),
      user: values.user,
      identity: values.identity,
      knownHosts: values["known-hosts"],
      batch: values.batch,
      transport: transportOptions(values),
    },
    values,
  };
}

async function main([action, ...args]) {
  if (!action && process.platform === "win32" && isSea() && process.stdin.isTTY) action = "app";
  if (!action || action === "--help" || action === "-h") {
    process.stdout.write(usage);
    return;
  }
  if (action === "--version") {
    console.log(packageInfo.version);
    return;
  }

  switch (action) {
    case "app": {
      parseArgs({ args, options: {} });
      if (process.platform !== "win32") throw new Error("Для приложения нужна Windows.");
      const path = isSea() ? join(dirname(process.execPath), "Tunnel Remote.exe")
        : fileURLToPath(new URL("../.local/Tunnel Remote.exe", import.meta.url));
      const ui = spawn(path, isSea() ? [] : [process.execPath, fileURLToPath(new URL("cli.mjs", import.meta.url))],
        { stdio: "ignore", detached: true });
      await once(ui, "spawn");
      ui.unref();
      break;
    }
    case "panel-engine": {
      parseArgs({ args, options: {} });
      const { panelEngine } = await import("./pairing.mjs");
      await panelEngine();
      break;
    }
    case "phone": {
      const {positionals} = parseArgs({args,options:{},allowPositionals:true});
      if (positionals.length < 1 || positionals.length > 2) throw new Error("Укажите действие и один необязательный параметр.");
      const { requestDevice } = await import("./phone-tools.mjs");
      const [action,value] = positionals;
      console.log(JSON.stringify(await requestDevice({action,value})));
      break;
    }
    case "manager-mcp": {
      parseArgs({args,options:{}});
      const {managerMcp}=await import("./transfer-agent.mjs");
      await managerMcp();
      break;
    }
    case "transfer-mcp": {
      parseArgs({args,options:{}});
      const {transferMcp}=await import("./transfer-agent.mjs");
      await transferMcp();
      break;
    }
    case "phone-mcp": {
      parseArgs({args,options:{}});
      const { phoneMcp } = await import("./phone-tools.mjs");
      await phoneMcp();
      break;
    }
    case "paired": {
      parseArgs({ args, options: {} });
      const { pairedAgent } = await import("./paired.mjs");
      await pairedAgent();
      break;
    }
    case "share-desktop": {
      const { values } = parseArgs({ args, options: {
        config: { type: "string" }, pid: { type: "string", multiple: true, default: [] },
      } });
      const { shareDesktop } = await import("./window.mjs");
      await shareDesktop(values.config, values.pid);
      break;
    }
    case "review": {
      const { values } = parseArgs({ args, options: { config: { type: "string" } } });
      const { review } = await import("./review.mjs");
      await review(values.config);
      break;
    }
    case "share-window": {
      const { values } = parseArgs({ args, options: { config: { type: "string" }, pid: { type: "string" } } });
      if (!/^[1-9]\d{0,9}$/.test(values.pid) || Number(values.pid) > 2147483647) {
        throw new Error("Укажите PID приложения Windows.");
      }
      const { shareWindow } = await import("./window.mjs");
      await shareWindow(values.config, Number(values.pid));
      break;
    }
    case "mcp": {
      const { values } = parseArgs({ args, options: { config: { type: "string" }, "pair-hash": { type: "string" } } });
      const { runMcp } = await import("./mcp.mjs");
      await runMcp(values.config, values["pair-hash"]);
      break;
    }
    case "agent": {
      const { ssh } = readSshOptions(args);
      process.exitCode = await connectAgent(ssh);
      break;
    }
    case "rtc-key": {
      const { positionals } = parseArgs({ args, allowPositionals: true });
      if (positionals.length !== 1) throw new Error("Укажите файл для нового ключа WebRTC.");
      await createPairKey(positionals[0]);
      console.log("Ключ WebRTC создан. Передайте файл на второй ПК по защищённому каналу.");
      break;
    }
    case "rtc-grant": {
      const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { out: { type: "string" } } });
      if (positionals.length !== 1 || !values.out) throw new Error("Укажите ключ пары и --out <файл>.");
      await createGrant(positionals[0], values.out);
      console.log("Разрешение создано. Передайте серверу только этот файл.");
      break;
    }
    case "host": {
      const { values } = parseArgs({
        args,
        options: { port: { type: "string", default: "22" }, ...transportFlags },
      });
      await runHost(readPort(values.port), transportOptions(values, {}));
      break;
    }
    case "connect": {
      const separator = args.indexOf("--");
      const command = separator === -1 ? [] : args.slice(separator + 1);
      if (separator !== -1 && (!command.length || !command[0].trim())) {
        throw new Error("После -- укажите команду SSH.");
      }

      const { ssh } = readSshOptions(separator === -1 ? args : args.slice(0, separator));
      process.exitCode = await connectSsh({ ...ssh, command });
      break;
    }
    case "forward": {
      const { ssh, values } = readSshOptions(args, {
        "local-port": { type: "string" },
        "remote-port": { type: "string" },
      });
      if (!values["local-port"] || !values["remote-port"]) {
        throw new Error("Укажите --local-port и --remote-port.");
      }
      process.exitCode = await forwardSsh(ssh, readPort(values["local-port"]), readPort(values["remote-port"]));
      break;
    }
    case "desktop": {
      const { ssh, values } = readSshOptions(args, {
        "remote-port": { type: "string", default: "5900" },
      });
      await runDesktop(ssh, readPort(values["remote-port"]));
      break;
    }
    case "proxy": {
      const { positionals, values } = parseArgs({ args, allowPositionals: true, options: transportFlags });
      if (positionals.length !== 1) throw new Error("Укажите адрес маршрута OpenTunnel.");
      await proxySsh(readAddress(positionals[0]), transportOptions(values));
      break;
    }
    case "revoke": {
      const { values } = parseArgs({ args, options: { pair: { type: "boolean" } } });
      await revokeTunnel(values.pair);
      break;
    }
    default:
      throw new Error("Неизвестная команда. Справка доступна через --help.");
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
