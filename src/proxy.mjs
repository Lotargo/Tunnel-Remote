import { once } from "node:events";
import { finished } from "node:stream/promises";
import { connect } from "node:tls";
import { dialRtc, relayRtc, validateStun } from "./rtc.mjs";
import { PairingError, lanEndpoint, readPairKey, serverOrigin } from "./rtc-signal.mjs";

export function transportOptions(values, env = process.env) {
  const mode = values.transport ?? env.TUNNEL_REMOTE_TRANSPORT ?? "auto";
  const keyFile = values["rtc-key"] ?? env.TUNNEL_REMOTE_RTC_KEY;
  const stun = values.stun ?? env.TUNNEL_REMOTE_STUN;
  const lan = values["rtc-lan"] ?? env.TUNNEL_REMOTE_RTC_LAN;
  const endpoint = values["rtc-server"] ?? env.TUNNEL_REMOTE_RTC_SERVER;
  if (!["auto", "webrtc", "opentunnel"].includes(mode)) {
    throw new Error("Укажите --transport auto, webrtc или opentunnel.");
  }
  if (mode !== "opentunnel") {
    if (!keyFile && (mode === "webrtc" || stun !== undefined || lan !== undefined || endpoint !== undefined)) {
      throw new Error("Для WebRTC нужен --rtc-key.");
    }
    lanEndpoint(lan);
    validateStun(stun);
    if (endpoint !== undefined) serverOrigin(endpoint);
    if (keyFile && Boolean(lan) === Boolean(endpoint)) {
      throw new Error("С --rtc-key укажите один способ согласования, --rtc-server или --rtc-lan.");
    }
  }
  return { mode, keyFile, stun, lan, endpoint };
}

export async function proxySsh(address, { mode, keyFile, stun, lan, endpoint }) {
  if (mode !== "opentunnel" && keyFile) {
    const key = await readPairKey(keyFile);
    let peer;
    try {
      peer = await dialRtc(key, { endpoint, stun, lan });
    } catch (error) {
      if (error instanceof PairingError) throw error;
      if (mode === "webrtc") throw new Error("Прямое соединение WebRTC недоступно.", { cause: error });
      console.error("WebRTC недоступен. Используем OpenTunnel.");
    }
    // Never replay SSH bytes or retry an authenticated session on another route.
    if (peer) {
      console.error("Подключено через WebRTC.");
      return relayRtc(peer);
    }
  }
  return relayOpenTunnel(address);
}

async function relayOpenTunnel(address) {
  const { stdin, stdout } = process;
  const relay = connect({
    host: address.hostname,
    port: Number(address.port || 443),
    servername: address.hostname,
    rejectUnauthorized: true,
    allowHalfOpen: true,
  });
  relay.setTimeout(15000, () => relay.destroy(new Error("тайм-аут TLS")));
  const fail = (error) => relay.destroy(error);
  stdin.on("error", fail);
  stdout.on("error", fail);

  try {
    await once(relay, "secureConnect");
    relay.setTimeout(0);
    relay.pipe(stdout, { end: false });
    stdin.pipe(relay);
    await finished(relay, { writable: false, cleanup: true });
  } catch (error) {
    throw new Error("OpenTunnel " + address.host + ". " + error.message, { cause: error });
  } finally {
    stdin.unpipe(relay);
    stdin.pause();
    relay.unpipe(stdout);
    stdin.removeListener("error", fail);
    stdout.removeListener("error", fail);
    relay.destroy();
  }
}
