"use strict";

// The embedded page only loads bundled assets. No provider credentials or browser navigation.
async function acceptOffer(offer, emulator, hooks) {
  const pc = new RTCPeerConnection({ iceServers: hooks.internet ? [{ urls: "stun:stun.cloudflare.com:3478" }] : [] });
  hooks.created(pc);
  let attached = false;
  pc.ondatachannel = event => {
    const dc = event.channel;
    if (attached || dc.label !== "tunnel-remote/mcp/1" || !dc.ordered ||
        dc.maxRetransmits != null || dc.maxPacketLifeTime != null) return hooks.end(true);
    attached = true;
    dc.binaryType = "arraybuffer";
    dc.onclose = () => hooks.end(false);
    dc.onerror = () => hooks.end(true);
    dc.onmessage = hooks.message;
    dc.onopen = () => { if (!hooks.internet) dc.send("PAIRED\n"); hooks.open(dc); };
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed" || pc.connectionState === "disconnected") hooks.end(true);
  };
  // In the emulator the Windows loopback peer is reachable at 10.0.2.2.
  // Keep the original encrypted offer unchanged for the confirmation code.
  const remote = JSON.parse(offer);
  if (emulator) remote.sdp = remote.sdp.replace(/^(a=candidate:\S+ \d+ \S+ \d+ )127\.0\.0\.1 /gm, (_, prefix) => prefix + "10.0.2.2 ");
  await pc.setRemoteDescription(remote);
  await pc.setLocalDescription(await pc.createAnswer());
  const until = performance.now() + 1800;
  while (pc.iceGatheringState !== "complete" && performance.now() < until) {
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  hooks.answer(JSON.stringify(pc.localDescription));
}
