import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { WebSocket } from "ws";

const topic = (id) => "tr-device-" + createHash("sha256").update(id).digest("hex").slice(0, 32);
const group = "239.255.84.82";
const port = 43782;

// Only rendezvous packets travel here. The data plane remains a fresh TR1/TR2 connection.
export class DeviceNetwork {
  constructor(id, receive, changed) {
    this.id = id;
    this.receive = receive;
    this.changed = changed;
    this.base = process.env.TR_SHORT_CODE_URL || "https://ntfy.sh";
    this.signal = new AbortController();
    this.routes = new Map();
    this.queue = [];
    this.lan();
    this.online();
  }
  accept(text, source) {
    if (text.length > 4096 || this.closed) return;
    try {
      const packet = JSON.parse(text);
      if (packet.to !== this.id || !/^[0-9]{12}$/.test(packet.from) || packet.from === this.id) return;
      this.receive(packet, source);
    } catch {
      /* Untrusted datagram or malformed notification. */
    }
  }
  lan() {
    const udp = (this.udp = createSocket({ type: "udp4", reuseAddr: true }));
    udp.on("error", () => {});
    udp.on("message", (data, remote) => {
      if (remote.port === port && data.length <= 4096) this.accept(data.toString(), remote.address);
    });
    udp.bind(port, () => {
      udp.setMulticastTTL(1);
      let addresses;
      try {
        addresses = Object.values(networkInterfaces())
          .flat()
          .filter((a) => a.family === "IPv4");
      } catch {
        addresses = [{}];
      }
      for (const { address } of addresses) {
        try {
          udp.addMembership(group, address);
          this.local = true;
        } catch {}
      }
      this.changed();
    });
  }
  online() {
    if (this.closed || process.env.TR_DEVICES_LAN_ONLY === "1") return;
    const url = this.base.replace(/^http/, "ws") + "/" + topic(this.id) + "/ws";
    const socket = (this.socket = new WebSocket(url, { handshakeTimeout: 10000, maxPayload: 8192 }));
    socket.on("error", () => socket.terminate());
    socket.on("message", (data) => {
      try {
        this.last = Date.now();
        const msg = JSON.parse(data);
        if (msg.event === "open") {
          this.connected = true;
          for (const packet of this.queue.splice(0)) if (Date.now() - packet.at < 45000) this.send(packet);
          this.changed();
        }
        if (msg.event === "message" && typeof msg.message === "string") this.accept(msg.message);
      } catch {}
    });
    const check = setInterval(() => {
      if (!this.last || Date.now() - this.last > 95000) socket.terminate();
    }, 35000);
    socket.once("close", () => {
      clearInterval(check);
      this.connected = false;
      if (this.closed) return;
      this.changed();
      this.retry = setTimeout(() => this.online(), 12000);
    });
  }
  send(packet, localOnly = false) {
    if (this.closed) return;
    const body = JSON.stringify(packet);
    if (Buffer.byteLength(body) > 3900) return;
    if (this.local) {
      const dest = this.routes.get(packet.to);
      try {
        if (dest && !localOnly) this.udp.send(body, port, dest, () => {});
        this.udp.send(body, port, group, () => {});
      } catch {}
    }
    if (localOnly || process.env.TR_DEVICES_LAN_ONLY === "1") return;
    if (!this.connected) {
      if (packet.type !== "status" && this.queue.length < 32) this.queue.push(packet);
      return;
    }
    // Allow local replies to establish a LAN route before using the public relay.
    setTimeout(() => {
      if (this.closed || this.routes.has(packet.to)) return;
      void fetch(this.base + "/" + topic(packet.to), {
        method: "POST",
        headers: { "Content-Type": "text/plain", Cache: "no", Firebase: "no" },
        body,
        signal: AbortSignal.any([this.signal.signal, AbortSignal.timeout(12000)]),
      })
        .then((r) => r.body?.cancel())
        .catch(() => {});
    }, 300);
  }
  close() {
    this.closed = true;
    this.signal.abort();
    clearTimeout(this.retry);
    this.socket?.terminate();
    try {
      this.udp.close();
    } catch {}
  }
}
