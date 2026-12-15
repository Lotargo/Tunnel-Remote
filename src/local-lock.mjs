import { once } from "node:events";
import { createServer } from "node:net";

export async function withLocalLock(name, busyMessage, run) {
  const endpoint = (process.platform === "win32" ? "\\\\.\\pipe\\" : "\0") + name;
  const lock = createServer((peer) => peer.destroy());
  lock.listen({ path: endpoint, exclusive: true });
  try {
    await once(lock, "listening");
  } catch (error) {
    if (error.code === "EADDRINUSE") throw new Error(busyMessage, { cause: error });
    throw error;
  }
  try {
    return await run();
  } finally {
    await new Promise((resolve) => lock.close(resolve));
  }
}
