import { randomUUID } from "node:crypto";

function unavailable(code) {
  return Object.assign(new Error(code), { code });
}

// Registration is performed by the authenticated tunnel owner, never by an agent.
export class AgentWorkspaceConnections {
  #connections = new Map();

  attach({ principalId, deviceId, call, signal }) {
    signal.throwIfAborted();
    const key = JSON.stringify([principalId, deviceId]);
    if (this.#connections.has(key))
      throw unavailable("DEVICE_ALREADY_CONNECTED");
    const lease = { epoch: randomUUID(), call, signal };
    this.#connections.set(key, lease);
    const close = () => {
      if (this.#connections.get(key) === lease) this.#connections.delete(key);
    };
    signal.addEventListener("abort", close, { once: true });
    return Object.freeze({ principalId, deviceId, epoch: lease.epoch });
  }

  bind({ principalId, deviceId, sessionId, epoch }) {
    const key = JSON.stringify([principalId, deviceId]);
    const lease = this.#connections.get(key);
    if (!lease || lease.epoch !== epoch || lease.signal.aborted)
      throw unavailable("DEVICE_OFFLINE");
    const check = () => {
      if (this.#connections.get(key) !== lease || lease.signal.aborted)
        throw unavailable("DEVICE_OFFLINE");
    };
    return Object.freeze({
      principalId,
      deviceId,
      sessionId,
      epoch,
      async call(operation, args, signal) {
        check();
        const lifetime = signal
          ? AbortSignal.any([signal, lease.signal])
          : lease.signal;
        lifetime.throwIfAborted();
        const result = await lease.call(
          { sessionId, deviceId, epoch, operation, args },
          lifetime,
        );
        check();
        lifetime.throwIfAborted();
        return result;
      },
    });
  }
}
