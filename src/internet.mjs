import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual, X509Certificate } from "node:crypto";
import { createServer as createLocalServer } from "node:net";
import { once } from "node:events";
import { connect, createServer } from "node:tls";
import { withProfile } from "./host.mjs";
import { peerLine, startPeer } from "./rtc.mjs";

const lifetime = 300000;
const stun = "stun:stun.cloudflare.com:3478";
const routePattern = /^pair\.[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.opentunnel\.xyz$/;

export function parseInternet(value) {
  const [version, secret, time, hostname, ...extra] = value.split("|");
  const expiry = parseInt(time, 36) * 1000;
  if (version !== "TR2" || extra.length || !/^[\w-]{43}$/.test(secret ?? "") ||
      Buffer.from(secret, "base64url").toString("base64url") !== secret ||
      !/^[0-9a-z]{6,9}$/.test(time ?? "") || expiry <= Date.now() ||
      expiry > Date.now() + lifetime + 60000 || !routePattern.test(hostname ?? "") || /\s/.test(value)) {
    throw new Error("Недействительное интернет-приглашение.");
  }
  const key = Buffer.from(hkdfSync("sha256", Buffer.from(secret, "base64url"),
    "tunnel-remote/internet/v2", hostname + "|" + time, 32));
  return { hostname, expiry, key };
}

// Outer TLS is for OpenTunnel routing. Only the two panel processes know the
// inner TLS PSK. Restrict negotiation to a forward-secret AEAD PSK suite.
const secure = {
  minVersion: "TLSv1.2", maxVersion: "TLSv1.2",
  ciphers: "ECDHE-PSK-CHACHA20-POLY1305", handshakeTimeout: 10000,
};
const identity = "tunnel-remote/pc/2";

function relayPeer(socket) {
  return {
    stdin: socket, stdout: socket, get exitCode() { return socket.destroyed ? 1 : null; },
    kill: () => socket.destroy(), once: (...args) => socket.once(...args),
  };
}

// A slow or unavailable local ICE helper must not take down the authenticated
// relay. Only a local timeout/EOF can produce the relay-only description.
async function localDescription(peer, type) {
  const timer = setTimeout(() => peer.kill(), 7500);
  try {
    const line = await peerLine(peer).catch(() => null);
    return line === null ? { type, relayOnly: true } : JSON.parse(line);
  } finally {
    clearTimeout(timer);
  }
}

// Commit exactly one transport before showing the code. The relay and ICE
// control bytes never enter the MCP stream. A bad handshake is always fatal.
export async function selectRoute(socket, caller, signal, launch = startPeer, phoneBinding, workspace = false, remember = false) {
  signal.throwIfAborted();
  const relay = relayPeer(socket);
  if (!phoneBinding) socket.disableRenegotiation();
  const binding = phoneBinding ?? socket.exportKeyingMaterial(32, "EXPORTER-Tunnel-Remote-PC-v2").toString("hex");
  const peer = launch(caller ? "offer" : "answer", stun, true);
  const cancel = () => { peer.kill(); socket.destroy(); };
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, 35000);
  let iceTimer;
  try {
    const features = phoneBinding ? {} : { notebook: 1, notebookAgent: 1, files: 1, manager: 1, desktop: 1, ...(workspace ? { agentWorkspace: 1 } : {}) };
    if (remember && !phoneBinding) features.savePair = 1;
    const offer = caller ? JSON.stringify({ ...await localDescription(peer, "offer"), ...features })
      : await peerLine(relay);
    const request = JSON.parse(offer);
    if (request.type !== "offer") throw new Error("Invalid offer");
    if (caller) socket.write(offer + "\n");
    else if (!request.relayOnly) peer.stdin.write(offer + "\n");
    const answer = caller ? await peerLine(relay) : JSON.stringify(request.relayOnly
      ? { type: "answer", relayOnly: true } : await localDescription(peer, "answer"));
    const response = JSON.parse(answer);
    if (response.type !== "answer" || (request.relayOnly && !response.relayOnly)) throw new Error("Invalid answer");
    if (!caller) socket.write(answer + "\n");
    else if (!response.relayOnly) peer.stdin.write(answer + "\n");

    // Both sides must see the ordered DataChannel open and exchange a probe
    // bound to this authenticated invitation, even on asymmetric networks.
    iceTimer = setTimeout(() => peer.kill(), 9500);
    const readIce = () => peerLine(peer).catch(() => null);
    const status = response.relayOnly ? null : await readIce();
    let direct = false;
    if (status !== null) {
      if (status !== "OPEN") throw new Error("Invalid peer status");
      peer.stdin.write((caller ? "C " : "H ") + binding + "\n");
      const probe = await readIce();
      if (probe !== null && probe !== (caller ? "H " : "C ") + binding) throw new Error("Invalid probe");
      direct = probe !== null;
    }
    clearTimeout(iceTimer);
    signal.throwIfAborted();
    socket.write(direct ? "DIRECT\n" : "RELAY\n");
    const choice = await peerLine(relay);
    if (choice !== "DIRECT" && choice !== "RELAY") throw new Error("Invalid route");
    const transport = direct && choice === "DIRECT" ? "direct" : "relay";
    if (transport === "direct") {
      peer.stdin.write("DIRECT\n");
      if (await peerLine(peer) !== "DIRECT") throw new Error("Direct channel lost");
      peer.markReady();
      socket.end();
    } else {
      peer.kill();
      socket.setTimeout(0);
    }
    return { peer: transport === "direct" ? peer : relay, transport, offer, answer: answer + "/" + binding + "/" + transport };
  } catch (error) {
    cancel();
    throw error;
  } finally {
    clearTimeout(timer);
    clearTimeout(iceTimer);
    signal.removeEventListener("abort", cancel);
  }
}

export async function dialInternet({ hostname, key }, signal, workspace = false, remember = false) {
  signal.throwIfAborted();
  const outer = connect({ host: hostname, servername: hostname, port: 443, rejectUnauthorized: true });
  outer.on("error", () => outer.destroy());
  const setup = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
  try {
    await once(outer, "secureConnect", { signal: setup });
    const socket = connect({ ...secure, socket: outer, pskCallback: () => ({ identity, psk: key }),
      // The inner connection authenticates exclusively by PSK, without X.509.
      checkServerIdentity: () => undefined });
    socket.on("error", () => socket.destroy());
    await once(socket, "secureConnect", { signal: setup });
    return await selectRoute(socket, true, signal, startPeer, undefined, workspace, remember);
  } catch (error) {
    outer.destroy();
    throw error;
  }
}

// The OpenTunnel SDK terminates Android's TLS connection inside this process.
// Android also pins the public key from the invitation before proving possession
// of the one-time secret. A fresh challenge binds the ICE probes and short code.
export function phoneInvitation(hostname, certificate, time) {
  if (!/^phone\.[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.opentunnel\.xyz$/.test(hostname)) throw new Error("Invalid phone route");
  const publicKey = new X509Certificate(certificate).publicKey.export({ type: "spki", format: "der" });
  const pin = createHash("sha256").update(publicKey).digest("base64url");
  const key = randomBytes(32);
  const context = ["TRP1", time, hostname, pin].join("|");
  return { invite: context + "|" + key.toString("base64url"), expiry: parseInt(time, 36) * 1000, key, context };
}

export async function authenticatePhone(socket, { key, context }) {
  const challenge = randomBytes(32).toString("hex");
  const input = context + "|" + challenge;
  const proof = role => createHmac("sha256", key).update(role + "|" + input).digest("hex");
  socket.setTimeout(10000, () => socket.destroy());
  socket.write(challenge + "\n");
  const reply = await peerLine(relayPeer(socket));
  if (!/^[0-9a-f]{64}$/.test(reply) || !timingSafeEqual(Buffer.from(reply), Buffer.from(proof("android")))) {
    throw new Error("Invalid phone proof");
  }
  socket.setTimeout(0);
  const binding = proof("windows");
  socket.write(binding + "\n");
  return binding;
}

export function hostInternet(signal, ready, connected, { phone = false, renew = false, onAccept, runProfile = withProfile } = {}) {
  return runProfile(async (client, profile) => {
    signal.throwIfAborted();
    let details, tunnel, accepted, renewalTimer, renewalDeadline;
    const incoming = Promise.withResolvers();
    const sockets = new Set();
    const authenticated = new WeakMap();
    const active = () => !accepted && !signal.aborted && details?.expiry > Date.now() &&
      (!renew || performance.now() < renewalDeadline);
    const accept = async socket => {
      socket.on("error", () => socket.destroy());
      if (!active() || (!phone && authenticated.get(socket) !== details)) return socket.destroy();
      let binding;
      if (phone) {
        try { binding = await authenticatePhone(socket, details); }
        catch { return socket.destroy(); }
        if (!active()) return socket.destroy();
      }
      accepted = socket;
      clearTimeout(renewalTimer);
      onAccept?.(details.expiry);
      incoming.resolve({socket, binding});
    };
    const route = phone ? "phone" : "pair";
    const server = phone ? createLocalServer(accept) : createServer({ ...secure, pskCallback: (socket, name) => {
      if (!active() || name !== identity) return null;
      authenticated.set(socket, details);
      return details.key;
    } }, accept);
    server.maxConnections = 12;
    server.on("connection", socket => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    // The SDK keeps its abort listener past close(). Detach the session signal
    // after provisioning so a later disconnect cannot call a disposed runtime.
    const provisioning = new AbortController();
    const cancel = () => provisioning.abort();
    signal.addEventListener("abort", cancel, { once: true });
    const stopped = Promise.withResolvers();
    const stop = () => stopped.resolve(null);
    signal.addEventListener("abort", stop, { once: true });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening", { signal });
      tunnel = await client.tunnel.connect({
        ...profile, signal: provisioning.signal, routes: { [route]: "127.0.0.1:" + server.address().port }, onRouteConflict: "fail",
      });
      signal.removeEventListener("abort", cancel);
      const ended = tunnel.closed.then(() => null, () => null);
      signal.throwIfAborted();
      const hostname = new URL(tunnel.urls[route]).hostname;
      const checkRenewal = () => {
        if (accepted || signal.aborted) return;
        try {
          const remaining = Math.min(details.expiry - Date.now(), renewalDeadline - performance.now());
          if (remaining <= 0) publishInvitation();
          else renewalTimer = setTimeout(checkRenewal, Math.min(1000, Math.ceil(remaining)));
        } catch { stopped.resolve(null); }
      };
      const publishInvitation = () => {
        if (accepted || signal.aborted) return;
        // A handshake carrying the previous invitation must not cross a renewal.
        for (const socket of sockets) socket.destroy();
        const time = Math.floor((Date.now() + lifetime) / 1000).toString(36);
        if (phone) details = phoneInvitation(hostname, tunnel.tunnel.certificate, time);
        else {
          const invite = ["TR2", randomBytes(32).toString("base64url"), time, hostname].join("|");
          details = { ...parseInternet(invite), invite };
        }
        renewalDeadline = performance.now() + details.expiry - Date.now();
        ready(details.invite, details.expiry);
        if (renew) checkRenewal();
      };
      publishInvitation();
      const link = await Promise.race([incoming.promise, stopped.promise, ended]);
      if (!link) throw new Error("Internet route closed");
      const selected = await selectRoute(link.socket, phone, signal, startPeer, link.binding);
      connected(selected);
      if (selected.transport === "relay") await Promise.race([stopped.promise, ended]);
    } finally {
      clearTimeout(renewalTimer);
      signal.removeEventListener("abort", cancel);
      signal.removeEventListener("abort", stop);
      for (const socket of sockets) socket.destroy();
      try {
        await tunnel?.close();
        await tunnel?.closed.catch(() => {});
      } finally {
        if (server.listening) server.close();
        for (const socket of sockets) socket.destroy();
      }
    }
  }, true);
}
