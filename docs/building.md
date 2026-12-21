# Сборка и тестирование

## Сборка Windows x64

Требования: **Node.js 26+**, **Go 1.26.3+**, штатный `tar.exe` и **.NET Framework 4.8** (`csc.exe`).

Для сборки окна рабочей области автоматически загружается закреплённая версия WebView2 SDK с NuGet и проверяется её SHA-256. Библиотеки SDK включаются в портативный архив и установщик. Для запуска окна нужен установленный [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/).

```powershell
npm ci
npm run build:rtc
npm test
npm run package:win
```

Готовый портативный архив `tunnel-remote-v<версия>-win-x64.zip` создаётся в `.local/dist`.
Отдельная сборка сервера согласования: `npm run build:signal` -> `.local/dist/signal-server.cjs`.

## Установщик и обновления Windows

Для установщика требуется NSIS 3 (доступен `makensis.exe` в PATH, стандартной папке установки или `%LOCALAPPDATA%/tauri/NSIS`). Путь к другому компилятору можно задать в `TR_NSIS`.

```powershell
npm run package:win
npm run package:installer
```

Установщик `Tunnel-Remote-Setup-windows-x64.exe` создаётся в `.local/dist/v<версия>`. Он устанавливает приложение для текущего пользователя, регистрирует его в списке установленных программ и создаёт ярлык в меню «Пуск». Обновление сохраняет каталог установки, настройки, ключи туннеля, доверенные устройства и переписку. Данные хранятся отдельно в профиле пользователя. При занятой папке установщик предлагает закрыть приложение и инструменты MCP.

Для релизов с обновлением через приложение требуется закрытый ключ Ed25519. На компьютере выпуска один раз выполните `npm run update:key`. Ключ хранится вне репозитория в `%LOCALAPPDATA%/Lotargo/TunnelRemoteSigning/update-key.dpapi` и защищён Windows DPAPI текущего пользователя. Сохраните резервную копию ключа и возможность его восстановления в том же профиле Windows. В исходниках находится только открытый ключ. Скрипт откажется подменять настроенный ключ.

```powershell
npm run package:release
```

Команда собирает ZIP, установщик и подписанный файл `tunnel-remote-update.json`. Для каждого нового стабильного релиза с Windows загрузите в GitHub Releases установщик и этот файл с неизменными именами, а также портативный ZIP. Тег должен быть `v<версия>`. Подписанные сведения связывают версию, размер и SHA-256 установщика. Приложение проверяет подпись и файл до запуска установки. Подпись обновления не заменяет Authenticode.

Локальный запуск UI из исходников:

```powershell
npm run build:window
npm run build:app
npm start -- app
```

## Сборка Android APK

```powershell
node android/build.mjs assistant
node android/build.mjs lists
node android/build.mjs workspace
```

Для сборки [Tunnel Workspace](../android/workspace/README.md) также понадобятся Python и curl.exe.

Подробности по окружению Android SDK - в [android/assistant/README.md](../android/assistant/README.md#сборка-и-проверка).

## Переменные окружения для интеграционных тестов

| Переменная | Что проверяет |
| --- | --- |
| `TR_RTC_TEST=1` | Сквозное сопряжение через WebRTC на loopback (включая `full` и `paired` MCP). |
| `TR_SSH_TEST=1` | Локальный TLS/SSH и собственный сервер согласования (нужны `ssh`, `ssh-keygen`, `openssl`). |
| `TR_EXE=<путь>` | Прогон тестов с распакованным `tunnel-remote.exe`. |
| `TR_OPENCODE=<путь>` | Интеграция с CLI OpenCode v2. |
| `TR_BROWSER=<путь>` | Тесты Playwright на локальном стенде (Chrome / Edge). |
| `TR_WINDOW_VM=WIN-TUNNEL-LAB` + `TR_WINDOW_TEST=1` | Тесты Windows UI Automation внутри изолированной ВМ (см. [computer-use-lab.md](computer-use-lab.md)). |
