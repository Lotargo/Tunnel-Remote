import { Transform, Writable } from "node:stream";
import { z } from "zod";

export const noteText = z.string().max(1000).trim().min(1)
  .refine(text => text.isWellFormed() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text));

// Only negotiated PC sessions use frames: kind, uint16 byte count, payload.
// The stdio endpoints see the original MCP bytes, never notebook traffic.
const mcp = 0, host = 1, client = 2, agent = 3, revoked = 4, files = 5, desktop = 6;
const authors = [null, "host", "client", "agent"];
const limit = 16384;
function frame(kind, bytes) {
  const packet = Buffer.allocUnsafe(3 + bytes.length);
  packet[0] = kind;
  packet.writeUInt16BE(bytes.length, 1);
  bytes.copy(packet, 3);
  return packet;
}

export function notebookStream(peer, role, display, fail, agentEnabled = false, onRevoke, onFile, onDesktop) {
  const owner = role === "host";
  const decode = new TextDecoder("utf-8", { fatal: true });
  let pending = Buffer.alloc(0);
  let burst = 0, since = performance.now();
  function writeNote(kind, text, requestId) {
    if (peer.stdin.writableLength > 1024 * 1024) return fail();
    peer.stdin.write(frame(kind, Buffer.from(text)));
    if (owner) display(authors[kind], text, requestId);
  }
  function receive(kind, data) {
    if (kind === files && onFile) {
      onFile(JSON.parse(decode.decode(data)));
      return;
    }
    if (kind === desktop && onDesktop) {
      onDesktop(JSON.parse(decode.decode(data)));
      return;
    }
    if (!owner && agentEnabled && kind === revoked && data.length === 1 && data[0] === 0) {
      agentEnabled = false;
      return onRevoke();
    }
    if (kind !== client && (owner || (kind !== host && !(kind === agent && agentEnabled)))) {
      throw new Error("Invalid notebook sender");
    }
    const now = performance.now();
    if (now - since >= 1000) { since = now; burst = 0; }
    if (++burst > 32) throw new Error("Too many notes");
    const text = noteText.parse(decode.decode(data));
    // The host orders both authors' entries. The client waits for its echo.
    if (owner) writeNote(client, text);
    else display(authors[kind], text);
  }
  const stdout = new Transform({
    transform(chunk, _, done) {
      try {
        let bytes = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        while (bytes.length >= 3) {
          const length = bytes.readUInt16BE(1);
          const wide = (bytes[0] === files && onFile) || (bytes[0] === desktop && onDesktop);
          if (!length || length > (wide ? 45000 : limit)) throw new Error("Invalid frame length");
          if (bytes.length < 3 + length) break;
          const payload = bytes.subarray(3, 3 + length);
          if (bytes[0] === mcp) this.push(payload);
          else receive(bytes[0], payload);
          bytes = bytes.subarray(3 + length);
        }
        pending = bytes;
      } catch (error) { return done(error); }
      done();
    },
    flush(done) { done(pending.length ? new Error("Incomplete frame") : null); },
  });
  const stdin = new Writable({
    write(chunk, _, done) {
      for (let i = 0; i < chunk.length; i += limit) {
        const packet = frame(mcp, chunk.subarray(i, i + limit));
        peer.stdin.write(packet, i + limit >= chunk.length ? done : undefined);
      }
      if (!chunk.length) done();
    },
    final(done) { peer.stdin.end(done); },
  });
  stdout.on("error", fail);
  stdin.on("error", fail);
  peer.stdout.pipe(stdout);
  return {
    sendFile(packet) {
      if (onFile && !peer.stdin.destroyed) peer.stdin.write(frame(files, Buffer.from(JSON.stringify(packet))));
    },
    sendDesktop(packet) {
      if (onDesktop && !peer.stdin.destroyed) peer.stdin.write(frame(desktop, Buffer.from(JSON.stringify(packet))));
    },
    writableLength() {
      return peer.stdin.writableLength ?? 0;
    },
    stdin, stdout, post: text => writeNote(owner ? host : client, text),
    postAgent(text, requestId) {
      if (owner && agentEnabled) writeNote(agent, text, requestId);
    },
    revoke() {
      if (!owner || !agentEnabled) return;
      agentEnabled = false;
      peer.stdin.write(frame(revoked, Buffer.from([0])));
    },
  };
}
