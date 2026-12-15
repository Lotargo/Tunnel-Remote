import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { parseArgs } from "node:util";
import { createSignalServer } from "../src/signal-server.mjs";

async function main() {
  const { values } = parseArgs({ options: {
    grants: { type: "string" }, cert: { type: "string" }, key: { type: "string" },
    bind: { type: "string", default: "127.0.0.1" }, port: { type: "string", default: "8443" },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log("node signal-server.cjs --grants pairs.grants --cert fullchain.pem --key privkey.pem [--bind 127.0.0.1] [--port 8443]");
    return;
  }
  if (!values.grants || !values.cert || !values.key) throw new Error("Укажите --grants, --cert и --key.");
  if (!isIP(values.bind) || !/^[1-9]\d{0,4}$/.test(values.port) || Number(values.port) > 65535) {
    throw new Error("Проверьте IP и порт.");
  }
  const broker = createSignalServer({
    grants: await readFile(values.grants, "utf8"),
    cert: await readFile(values.cert),
    key: await readFile(values.key),
  });
  broker.server.listen(Number(values.port), values.bind);
  await once(broker.server, "listening");
  console.log("Сервер согласования WebRTC готов. Порт " + values.port);
  process.once("SIGINT", broker.close);
  process.once("SIGTERM", broker.close);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
