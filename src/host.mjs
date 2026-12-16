import { createHash } from "node:crypto";
import { once } from "node:events";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { create, OpenTunnelStorage } from "@opentunnel/client";
import packageInfo from "../package.json" with { type: "json" };
import { withLocalLock } from "./local-lock.mjs";
import { listenRtc } from "./rtc.mjs";
import { readPairKey } from "./rtc-signal.mjs";

const route = "ssh";
const relayApi = process.env.OPENTUNNEL_API ?? "https://opentunnel.xyz";
const windows = process.platform === "win32";
const localAppData = windows ? process.env.LOCALAPPDATA : undefined;
const defaultDirectory = localAppData
  ? join(localAppData, "TunnelRemote")
  : join(homedir(), ".local", "share", packageInfo.name);

async function checkSsh(port) {
  const socket = createConnection({ host: "127.0.0.1", port });
  let banner = "";
  try {
    await new Promise((resolve, reject) => {
      socket.setEncoding("utf8");
      socket.setTimeout(4000, () => reject(new Error("тайм-аут ответа SSH")));
      socket.once("error", reject);
      socket.once("end", () => reject(new Error("соединение закрыто до приветствия SSH")));
      socket.on("data", (chunk) => {
        banner += chunk;
        if (/(?:^|\n)SSH-(?:2\.0|1\.99)-/.test(banner)) {
          resolve();
        } else if (banner.length > 1024) {
          reject(new Error("порт ответил другим протоколом"));
        }
      });
    });
  } catch (error) {
    throw new Error("Проверьте локальный SSH на 127.0.0.1:" + port + ". " + error.message);
  } finally {
    socket.destroy();
  }
}

export async function withProfile(operation, pair = false) {
  const directory = resolve(process.env.TUNNEL_REMOTE_DATA_DIR || defaultDirectory);
  const name = packageInfo.name + (pair ? "-pair" : "");
  const key = createHash("sha256")
    .update(windows ? directory.toLowerCase() : directory)
    .digest("hex").slice(0, 24);
  const busy = "Этот профиль уже используется. Остановите его перед новым запуском или удалением.";
  return withLocalLock(name + "-" + key, busy, async () => {
    const store = OpenTunnelStorage.xdg({ env: { XDG_DATA_HOME: directory } });
    const client = create({ api: relayApi, store });
    try {
      return await operation(client, { profile: name }, store);
    } finally {
      await client.dispose();
    }
  });
}

export async function runHost(port, { mode, keyFile, stun, lan, endpoint }) {
  const key = mode !== "opentunnel" && keyFile ? await readPairKey(keyFile) : null;
  let rtc;
  const controller = new AbortController();
  const stop = () => {
    controller.abort();
    rtc?.close();
    rtc = null;
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  try {
    await checkSsh(port);
    if (controller.signal.aborted) return;
    let previous;
    const report = status => {
      if (status === previous) return;
      previous = status;
      if (status === "ready") console.log("WebRTC готов. Сервер согласования подключён.");
      else if (status === "denied") console.error("Сервер отклонил разрешение пары. Проверьте файл разрешений.");
      else if (status === "busy") console.error("К серверу уже подключён хост с этим ключом пары.");
      else console.error("Сервер согласования недоступен. Повторяем подключение.");
    };
    if (key) rtc = await listenRtc(port, key, { stun, lan, endpoint, report });
    if (controller.signal.aborted) return;
    if (rtc && lan) console.log("WebRTC готов в локальной сети. Ctrl+C завершает сеансы.");
    if (mode === "webrtc") {
      await once(controller.signal, "abort");
      return;
    }
    await withProfile(async (client, profileOptions) => {
      let connection;
      try {
        console.log("Подключаем OpenTunnel. При первом запуске требуется сертификат.");
        const routes = { [route]: "127.0.0.1:" + port };
        connection = await client.tunnel.connect({
          ...profileOptions, routes, signal: controller.signal, onRouteConflict: "fail",
        });
        console.log("Адрес SSH " + connection.urls[route]);
        if (rtc) console.log("OpenTunnel доступен как резерв.");
        console.log("Ctrl+C закрывает маршрут с сохранением адреса.");
        await connection.closed;
        if (!controller.signal.aborted) throw new Error("Соединение с OpenTunnel завершилось.");
      } finally {
        await connection?.close();
      }
    });
  } catch (error) {
    if (controller.signal.aborted) return;
    if (!rtc) throw error;
    console.error("OpenTunnel недоступен. WebRTC продолжает работать независимо.", error.message);
    await once(controller.signal, "abort");
  } finally {
    rtc?.close();
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

export async function revokeTunnel(pair = false) {
  await withProfile(async (client, profileOptions, store) => {
    if (await client.tunnel.get(profileOptions)) {
      await client.tunnel.remove(profileOptions);
    } else {
      // SDK remove only handles tunnels whose certificate provisioning has finished.
      const { profile } = profileOptions;
      const pending = await store.loadPending(profile);
      if (!pending) {
        console.log("Туннель этого приложения пока не создан.");
        return;
      }

      const url = new URL("/api/tunnel/" + encodeURIComponent(pending.id), relayApi);
      const response = await fetch(url, {
        method: "DELETE",
        headers: { Authorization: "Bearer " + pending.token },
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      if (response.status !== 204) throw new Error("Шлюз не подтвердил удаление туннеля. HTTP " + response.status);
      await store.remove(profile);
    }
    console.log("Туннель этого приложения удалён.");
  }, pair);
}
