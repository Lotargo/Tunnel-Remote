<p align="center">
  <img src="docs/assets/tunnel-remote.svg" alt="Tunnel Remote" width="100%">
</p>

<p align="center">
  <strong>Удалённый рабочий стол для Windows и Android без своей VPS, проброса портов и установки - со встроенным ИИ-агентом (MCP).</strong>
</p>

<p align="center">
  <a href="https://github.com/Lotargo/Tunnel-Remote/releases/latest"><img src="https://img.shields.io/github/v/release/Lotargo/Tunnel-Remote?style=flat-square&label=release&color=1f6feb" alt="Release"></a>
  <a href="https://github.com/Lotargo/Tunnel-Remote/releases"><img src="https://img.shields.io/github/downloads/Lotargo/Tunnel-Remote/total?style=flat-square&label=downloads&color=2ea043" alt="Total Downloads"></a>
  <a href="https://github.com/Lotargo/Tunnel-Remote/releases/latest"><img src="https://img.shields.io/github/downloads/Lotargo/Tunnel-Remote/latest/total?style=flat-square&label=latest%20downloads&color=0969da" alt="Latest Release Downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue?style=flat-square" alt="License AGPL-3.0"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20x64%20%7C%20Android-4c566a?style=flat-square" alt="Platforms">
</p>

<p align="center">
  <a href="https://github.com/Lotargo/Tunnel-Remote/releases/download/v0.26.0/tunnel-remote-v0.26.0-win-x64.zip"><strong>Скачать Windows x64 (0.26.0)</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/Lotargo/Tunnel-Remote/releases/download/v0.26.0/TunnelAssistant-v0.9.0.apk"><strong>Скачать Android (0.9.0)</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/Lotargo/Tunnel-Remote/releases/tag/v0.26.0">SHA-256 и все файлы</a>
</p>

---

## Оглавление

| Раздел | Содержание |
| --- | --- |
| [Возможности](#возможности) | Ключевые функции Tunnel Remote |
| [Быстрый старт](#быстрый-старт) | Подключение двух ПК за 4 шага |
| [Галерея](#галерея) | Снимки интерфейса Windows и Android |
| [Документация](#документация) | Подробные руководства в `docs/` |
| [Лицензия](#лицензия) | GNU AGPL-3.0 |

---

## Возможности

- **Живой удалённый экран** - 720p / 900p / 1080p, полный ввод мышью и клавиатурой, полноэкранный режим, кнопки `Win`, `Alt+Tab`, `Диспетчер` (`Ctrl+Shift+Esc`).
- **Drag & Drop и буфер обмена файлов** - перетаскивание файлов и папок прямо на окно экрана; двусторонние `Ctrl+C`, `Ctrl+X`, `Ctrl+V` и ПКМ для текста, файлов и папок.
- **Фоновый ИИ-агент (MCP)** - работает параллельно с окном экрана через `tunnel-remote.exe paired`: терминал PowerShell/cmd, все диски, скриншоты, ввод и буфер обмена.
- **Прямой WebRTC без своей VPS** - P2P-соединение между ПК с автоматическим резервом через OpenTunnel; поддерживаются локальная сеть и свой сервер согласования.
- **Файловый менеджер, блокнот и трей** - двухпанельный менеджер с паузой и докачкой, общий блокнот с тихим режимом и сворачивание в трей Windows.
- **Android (Tunnel Assistant)** - продолжение чатов Codex, OpenCode и Antigravity с телефона, обмен файлами и действия на устройстве через `android_request`.

В текущей разработке доступна отдельная [рабочая область Codex и OpenCode](docs/agent-workspace-shell.md) с собственным журналом клиентских чатов и выполнением операций через подтверждённое соединение.

---

## Быстрый старт

1. Распакуйте [tunnel-remote-v0.26.0-win-x64.zip](https://github.com/Lotargo/Tunnel-Remote/releases/download/v0.26.0/tunnel-remote-v0.26.0-win-x64.zip) целиком на обоих ПК (`Tunnel Remote.exe`, `tunnel-remote.exe` и папка `runtime`).
2. На удалённом ПК откройте **Хост -> Создать приглашение** (по умолчанию выбраны «Полный доступ к ПК» и «Интернет · автоматически»). Появятся **6 цифр** и полная строка `TR2`.
3. На вашем ПК откройте **Клиент**, введите **6 цифр** (или строку `TR2`), нажмите **Подключиться** и сверьте 6 цифр подтверждения на обоих экранах.
4. Нажмите **Удалённый экран** для управления рабочим столом и/или **Копировать MCP** для подключения ИИ-агента.

---

## Галерея

<details>
<summary><strong>Показать скриншоты интерфейса (Windows и Android)</strong></summary>

<br>

<table>
  <tr>
    <td align="center" width="50%">
      <a href="docs/assets/windows-host.png"><img src="docs/assets/windows-host.png" alt="Вкладка Хост"></a><br>
      <sub><b>Хост</b> · выбор доступа и создание приглашения</sub>
    </td>
    <td align="center" width="50%">
      <a href="docs/assets/windows-client.png"><img src="docs/assets/windows-client.png" alt="Вкладка Клиент"></a><br>
      <sub><b>Клиент</b> · подключение по коду или строке приглашения</sub>
    </td>
  </tr>
  <tr>
    <td align="center">
      <a href="docs/assets/windows-manager.png"><img src="docs/assets/windows-manager.png" alt="Файловый менеджер"></a><br>
      <sub><b>Файловый менеджер</b> · две панели, права доступа и очередь с докачкой</sub>
    </td>
    <td align="center">
      <a href="docs/assets/windows-connected.png"><img src="docs/assets/windows-connected.png" alt="Активный сеанс и блокнот"></a><br>
      <sub><b>Активный сеанс</b> · общий блокнот, тихий режим и сворачивание в трей</sub>
    </td>
  </tr>
  <tr>
    <td align="center">
      <a href="docs/assets/windows-phone-internet.png"><img src="docs/assets/windows-phone-internet.png" alt="Подключение Android"></a><br>
      <sub><b>Android на Windows</b> · подключение телефона через интернет</sub>
    </td>
    <td align="center">
      <a href="docs/assets/android-manager.png"><img src="docs/assets/android-manager.png" width="48%" alt="Tunnel Assistant на Android"></a>
      <a href="docs/assets/android-chat.png"><img src="docs/assets/android-chat.png" width="48%" alt="Чат агента на Android"></a><br>
      <sub><b>Tunnel Assistant</b> · файлы и чаты Codex / OpenCode / Antigravity</sub>
    </td>
  </tr>
</table>

</details>

---

## Документация

| Руководство | Описание |
| --- | --- |
| [Удалённый экран и файлы](docs/remote-desktop.md) | Подключение по 6 цифрам / `TR2`, окно экрана, Drag & Drop, буфер файлов, сети и трей |
| [ИИ-агент и MCP](docs/mcp.md) | Фоновое администрирование (`paired` MCP), список инструментов и ограниченные профили (MXC, OpenCode, VM, Browser, Window) |
| [Файловый менеджер и блокнот](docs/file-manager.md) | Двухпанельный менеджер с докачкой, `tunnelManager`, одиночная передача файлов и `notebook_*` |
| [SSH и свой сервер](docs/ssh-and-self-hosted.md) | CLI-режим SSH/VNC/forward, `signal-server.cjs` и автономный WebRTC без OpenTunnel |
| [Tunnel Assistant (Android)](android/assistant/README.md) | Подключение Android, чаты агентов и инструмент `android_request` |
| [Сборка и тестирование](docs/building.md) | Сборка Windows x64, Android APK и интеграционные тесты |

---

## Лицензия

Проект распространяется под лицензией **GNU Affero General Public License v3.0 (AGPL-3.0)** - подробности в файле [LICENSE](LICENSE).
