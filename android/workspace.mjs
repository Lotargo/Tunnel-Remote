// Termux is the project host. Only the paired PC starts the agent runtimes.
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { PairSession } from "../src/pairing.mjs";

if (process.platform !== "android" || !process.stdin.isTTY || !process.stdout.isTTY) {
  throw new Error("Запустите из интерактивного терминала Termux.");
}
const args = process.argv.slice(2);
const full = args.length === 1 && args[0] === "--full";
if (!full && !(args.length === 2 && args[0] === "--read" && args[1])) {
  throw new Error("Укажите --read <папка> для чтения или --full для файлов и команд Termux.");
}
console.log(full ? "Полный доступ к файлам и командам в пределах прав Termux." : "Только чтение выбранной папки.");
console.log("Оставьте терминал открытым. Для отключения нажмите Ctrl+C.");
const input = createInterface({ input: process.stdin, output: process.stdout });
const session = new PairSession(message => {
  switch (message.state) {
    case "starting": return console.log("Создаю приглашение…");
    case "inviting":
      console.log("На ПК выберите «Клиент» и включите рабочую область с ИИ-агентами.");
      return console.log("Одноразовое приглашение", message.shortCode || message.invite);
    case "verify":
      console.log("Код на Android", message.code);
      return input.question("Введите код, показанный на ПК, или нажмите Enter для отмены. ", answer => {
        if (answer.trim() !== message.code) return session.stop();
        void session.confirm().catch(() => session.stop("failed"));
      });
    case "waiting": return console.log("Ожидаю подтверждения на ПК…");
    case "connected":
      console.log("Откройте ссылку в браузере этого телефона. Не пересылайте её.");
      return console.log(message.workspaceUrl);
    case "closed": console.log("Соединение закрыто."); break;
    case "expired": console.log("Время подключения истекло."); break;
    default:
      process.exitCode = 1;
      console.error("Не удалось подключиться.", message.state);
  }
  input.close();
});
input.on("SIGINT", () => session.stop());
input.once("close", () => session.stop());
process.once("SIGTERM", () => session.stop());
await session.start({ action: "host", internet: true, workspace: true,
  ...(full ? { full } : { folder: resolve(args[1]) }) }).catch(() => session.stop("failed"));
