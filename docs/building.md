# Сборка и тестирование

## Сборка Windows x64

Требования: **Node.js 26+**, **Go 1.26.3+**, штатный `tar.exe` и **.NET Framework 4.8** (`csc.exe`).

```powershell
npm ci
npm run build:rtc
npm test
npm run package:win
```

Готовый портативный архив `tunnel-remote-v<версия>-win-x64.zip` создаётся в `.local/dist`.
Отдельная сборка сервера согласования: `npm run build:signal` -> `.local/dist/signal-server.cjs`.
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
