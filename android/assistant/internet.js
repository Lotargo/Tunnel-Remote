"use strict";

// Keep the fallback stream separate from WebRTC until both peers commit.
// Never retry a failed authentication or an already approved MCP operation.
function tryDirect(c, {offer, binding, emulator}) {
  let dc, answered = false, vote, choice, ack = false, timer;
  const alive = () => connection === c && choice !== "relay";
  const bad = () => { if (alive()) disconnect("Не удалось проверить прямой канал."); };
  const decide = direct => {
    if (!alive() || vote !== undefined) return;
    clearTimeout(timer);
    vote = direct;
    if (!direct) {
      if (!answered) Phone.answer(JSON.stringify({type:"answer", relayOnly:true}));
      c.pc?.close();
    }
    Phone.route(direct);
  };
  const end = () => {
    if (!alive() || vote === false) return;
    if (vote) disconnect("Соединение с ПК закрыто.");
    else decide(false);
  };
  function commit() {
    if (!alive() || choice !== "direct" || !ack) return;
    clearTimeout(timer);
    if (!vote || dc.readyState !== "open") return bad();
    c.dc = dc;
    dc.send("DIRECT\n");
    verify(c);
  }
  c.selected = (route, code) => {
    if (!alive() || choice || vote === undefined) return bad();
    choice = route;
    c.code = code;
    c.route = route;
    if (route === "relay") {
      clearTimeout(timer);
      c.pc?.close();
      c.dc = {
        readyState: "open", bufferedAmount: 0,
        send(chunk) {
          const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
          if (!Phone.relay(btoa(String.fromCharCode(...bytes)))) throw new Error("Relay closed");
        },
      };
      return verify(c);
    }
    timer = setTimeout(bad, 8000);
    commit();
  };
  if (JSON.parse(offer).relayOnly) return decide(false);
  timer = setTimeout(() => decide(false), 6000);
  acceptOffer(offer, emulator, {
    internet: true,
    created: pc => { c.pc = pc; },
    answer: sdp => {
      if (!alive() || vote !== undefined) return;
      clearTimeout(timer);
      answered = true;
      Phone.answer(sdp);
      timer = setTimeout(() => decide(false), 9500);
    },
    open: channel => {
      if (!alive() || vote === false) return;
      dc = channel;
      dc.send("H " + binding + "\n");
    },
    message: event => {
      if (!alive() || vote === false) return;
      if (c.dc) return onBytes(c, event);
      const line = new TextDecoder().decode(event.data);
      if (vote === undefined && line === "C " + binding + "\n") return decide(true);
      if (vote && !ack && line === "DIRECT\n") { ack = true; return commit(); }
      bad();
    },
    end,
  }).catch(end);
}
