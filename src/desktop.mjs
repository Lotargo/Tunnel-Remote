import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createWebSocketStream, WebSocketServer } from "ws";
import { openSshStream } from "./connect.mjs";
import { loadViewerAssets } from "./viewer-assets.mjs";

function relayDesktop(socket, sshOptions, remotePort) {
  const viewer = createWebSocketStream(socket);
  let child;
  const close = () => {
    viewer.destroy();
    if (child?.exitCode === null && child.signalCode === null) child.kill();
  };
  viewer.on("error", close);
  viewer.once("close", close);
  socket.once("close", close);
  try {
    child = openSshStream(sshOptions, remotePort);
  } catch (error) {
    console.error(error.message);
    close();
    return;
  }
  child.once("error", (error) => {
    console.error(error.code === "ENOENT"
      ? "Установите компонент OpenSSH Client."
      : error.message);
    close();
  });
  child.once("close", close);
  child.stdin.on("error", close);
  child.stdout.on("error", close);
  viewer.pipe(child.stdin);
  child.stdout.pipe(viewer);
}

export async function runDesktop(sshOptions, remotePort) {
  const { html, script } = await loadViewerAssets();
  const id = randomBytes(24).toString("base64url");
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  let host;
  let origin;
  const http = createServer((request, response) => {
    if (request.headers.host !== host || request.method !== "GET") {
      response.writeHead(403).end();
      return;
    }

    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    if (request.url === "/") {
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; " +
          "img-src data:; connect-src ws://" + host + "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      }).end(html);
    } else if (request.url === "/viewer.js") {
      response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }).end(script);
    } else {
      response.writeHead(404).end();
    }
  });

  http.on("upgrade", (request, socket, head) => {
    if (request.headers.host !== host || request.headers.origin !== origin || request.url !== "/vnc/" + id) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(request, socket, head, (client) => relayDesktop(client, sshOptions, remotePort));
  });

  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  host = "127.0.0.1:" + http.address().port;
  origin = "http://" + host;
  const stop = () => {
    for (const client of sockets.clients) client.terminate();
    sockets.close();
    http.close();
    http.closeAllConnections();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    console.log("Рабочий стол " + origin + "/#" + id);
    console.log("Откройте ссылку в браузере на этом ПК. Ctrl+C завершает сеанс.");
    await once(http, "close");
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    if (http.listening) stop();
  }
}
