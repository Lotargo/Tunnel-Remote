import { execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import packageInfo from "../package.json" with { type: "json" };

const root = fileURLToPath(new URL("../", import.meta.url));
const publicFile = join(root, "src", "update-public-key.mjs");
const keyDirectory = join(process.env.LOCALAPPDATA || "", "Lotargo", "TunnelRemoteSigning");
const privateFile = join(keyDirectory, "update-key.dpapi");

function dpapi(bytes, operation) {
  if (process.platform !== "win32" || !process.env.LOCALAPPDATA) throw new Error("Для ключа обновлений требуется Windows DPAPI.");
  const command = `Add-Type -AssemblyName System.Security; $buffer = New-Object IO.MemoryStream; ` +
    `[Console]::OpenStandardInput().CopyTo($buffer); ` +
    `$result = [Security.Cryptography.ProtectedData]::${operation}($buffer.ToArray(), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser); ` +
    `[Console]::OpenStandardOutput().Write($result, 0, $result.Length)`;
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; " + command],
    { input: bytes, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
}

async function optionalRead(path) {
  return readFile(path).catch(error => { if (error.code !== "ENOENT") throw error; });
}

async function loadKey(initialize) {
  const configured = await optionalRead(publicFile);
  let protectedKey = await optionalRead(privateFile);
  if (!protectedKey) {
    if (configured || !initialize) throw new Error("Восстановите существующий закрытый ключ обновлений. Замена ключа нарушит обновление выпущенных версий.");
    await mkdir(keyDirectory, { recursive: true });
    const { privateKey } = generateKeyPairSync("ed25519");
    const der = privateKey.export({ type: "pkcs8", format: "der" });
    try { protectedKey = dpapi(der, "Protect"); }
    finally { der.fill(0); }
    await writeFile(privateFile, protectedKey, { flag: "wx", mode: 0o600 });
  }
  const der = dpapi(protectedKey, "Unprotect");
  let key;
  try { key = createPrivateKey({ key: der, type: "pkcs8", format: "der" }); }
  finally { der.fill(0); }
  const publicKey = createPublicKey(key).export({ type: "spki", format: "pem" });
  const source = `// Public key for Tunnel Remote release updates.\nexport const updatePublicKey = ${JSON.stringify(publicKey)};\n`;
  if (!configured) {
    if (!initialize) throw new Error("Сначала настройте открытый ключ обновлений.");
    await writeFile(publicFile, source, { flag: "wx" });
  } else if (configured.toString("utf8").replaceAll("\r\n", "\n") !== source) {
    throw new Error("Закрытый ключ не соответствует открытому ключу проекта.");
  }
  return key;
}

if (process.argv[2] === "init") {
  await loadKey(true);
  console.log("Ключ обновлений настроен. Закрытый ключ защищён DPAPI текущего пользователя.");
} else if (process.argv[2] === "sign") {
  const key = await loadKey(false);
  const { installerName, manifestName, verifyManifest, updateMetadata } = await import("../src/updates.mjs");
  const version = packageInfo.version;
  const directory = join(root, ".local", "dist", "v" + version);
  const asset = join(directory, installerName);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(asset)) hash.update(chunk);
  const metadata = updateMetadata.parse({ product: "tunnel-remote", platform: "windows-x64", version,
    size: (await stat(asset)).size, sha256: hash.digest("hex") });
  const payload = Buffer.from(JSON.stringify(metadata));
  const manifest = JSON.stringify({ payload: payload.toString("base64"), signature: sign(null, payload, key).toString("base64") }, null, 2) + "\n";
  verifyManifest(manifest);
  await writeFile(join(directory, manifestName), manifest);
  console.log("Подписаны данные обновления для версии " + version);
} else {
  throw new Error("Используйте init или sign.");
}
