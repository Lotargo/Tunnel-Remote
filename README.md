<p align="center">
  <img src="docs/assets/tunnel-remote.svg" alt="Tunnel Remote" width="100%">
</p>

<p align="center">
  <strong>Удалённый рабочий стол, обмен файлами и работа с ИИ-агентами на Windows и Android.</strong><br>
  Для подключения через интернет не нужны свой сервер и проброс портов.
</p>

<p align="center">
  <a href="https://github.com/Lotargo/Tunnel-Remote/releases/latest"><img src="https://img.shields.io/github/v/release/Lotargo/Tunnel-Remote?style=flat-square&label=release&color=1f6feb" alt="Release"></a>
  <a href="https://github.com/Lotargo/Tunnel-Remote/releases"><img src="https://img.shields.io/github/downloads/Lotargo/Tunnel-Remote/total?style=flat-square&label=downloads&color=2ea043" alt="Total Downloads"></a>
  <a href="https://github.com/Lotargo/Tunnel-Remote/releases/latest"><img src="https://img.shields.io/github/downloads/Lotargo/Tunnel-Remote/latest/total?style=flat-square&label=latest%20downloads&color=0969da" alt="Latest Release Downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue?style=flat-square" alt="License AGPL-3.0"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20x64%20%7C%20Android-4c566a?style=flat-square" alt="Platforms">
</p>

<p align="center">
  <a href="https://github.com/Lotargo/Tunnel-Remote/releases/latest/download/Tunnel-Remote-Setup-windows-x64.exe"><strong>Установщик Windows x64</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/Lotargo/Tunnel-Remote/releases/download/v0.30.0/tunnel-remote-v0.30.0-win-x64.zip"><strong>Портативная версия (0.30.0)</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/Lotargo/Tunnel-Remote/releases/download/v0.30.0/TunnelWorkspace-v0.4.0.apk"><strong>Tunnel Workspace для Android (0.4.0)</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/Lotargo/Tunnel-Remote/releases/latest">SHA-256 и все файлы</a>
</p>

<p align="center">
  <a href="docs/assets/workspace-overview.png"><img src="docs/assets/workspace-overview.png" width="100%" alt="Рабочая область Tunnel Remote с историей чатов, ответом агента и изменениями Git перед коммитом"></a><br>
  <sub><b>Рабочая область · предварительная версия</b><br>Демонстрационный проект с историей чатов, ответом агента и правками перед коммитом.</sub>
</p>

<p align="center">
  <a href="#быстрый-старт">Быстрый старт</a> &nbsp;·&nbsp;
  <a href="#возможности">Возможности</a> &nbsp;·&nbsp;
  <a href="#галерея">Галерея</a> &nbsp;·&nbsp;
  <a href="#документация">Документация</a> &nbsp;·&nbsp;
  <a href="#лицензия">Лицензия</a>
</p>

## Быстрый старт

В разделе [«Мои устройства»](docs/devices.md) можно проверить статусы, сохранить доверенную пару при подключении по приглашению или выполнить сопряжение по ID и постоянному паролю. Сопряжение по паролю доступно начиная с Tunnel Remote 0.30.0 и Tunnel Workspace 0.4.0. На Android активное соединение [работает в фоне](android/workspace/README.md#работа-в-фоне).

### Подключить два ПК

1. На обоих ПК запустите установщик Windows x64 из [последнего релиза](https://github.com/Lotargo/Tunnel-Remote/releases/latest) или распакуйте портативный ZIP целиком и запустите `Tunnel Remote.exe`. Оставьте `tunnel-remote.exe` и папку `runtime` рядом с приложением.
2. На удалённом ПК откройте **Хост**, выберите вид доступа и нажмите **Создать приглашение**.
3. На своём ПК откройте **Клиент**, введите шестизначный код или строку `TR2` и нажмите **Подключиться**. Сверьте код подтверждения на обоих экранах.
4. После подтверждения нажмите **Удалённый экран** для управления рабочим столом или **Копировать MCP** для подключения агента.

Начиная с 0.29.0, Windows-приложение проверяет новые релизы при запуске и затем раз в час. Кнопка **Обновления** позволяет проверить версию вручную, скачать проверенный установщик и установить обновление после завершения сеанса. Доверенные устройства и настройки сохраняются. Для перехода со старой портативной версии один раз запустите установщик. В дальнейшем он обновляет установленную копию.

### Выбрать приложение для Android

- **[Tunnel Assistant](android/assistant/README.md)** · [Скачать APK 0.9.0](https://github.com/Lotargo/Tunnel-Remote/releases/download/v0.30.0/TunnelAssistant-v0.9.0.apk). Продолжайте с телефона чат, начатый на ПК, и обменивайтесь файлами. Команды проекта выполняются на ПК. Для действий на телефоне агент использует `android_request`.
- **[Tunnel Workspace](android/workspace/README.md)** · [Скачать APK 0.4.0](https://github.com/Lotargo/Tunnel-Remote/releases/download/v0.30.0/TunnelWorkspace-v0.4.0.apk). Предварительная версия для Android 10 и новее (ARM64 и x86-64). Пишите код, запускайте тесты и делайте коммиты на самом телефоне. Агент подключается через туннель и использует авторизацию на ПК.

## Возможности

- **Удалённый экран Windows.** Управляйте мышью и клавиатурой, переключайтесь в полноэкранный режим и выбирайте 720p, 900p или 1080p. Для системных команд есть кнопки `Win`, `Alt+Tab` и `Ctrl+Shift+Esc`.
- **Файлы и блокнот.** Перетаскивайте папки на окно удалённого экрана или используйте общий буфер обмена. В двухпанельном менеджере можно приостановить передачу и продолжить с места остановки. Во время сеанса доступны общий блокнот, тихий режим и сворачивание в трей.
- **Соединение.** Приложение сначала пробует установить прямое соединение WebRTC между ПК. Если оно недоступно, трафик идёт через OpenTunnel. Можно работать в локальной сети или запустить свой сервер согласования.
- **Фоновый агент через MCP.** Команда `tunnel-remote.exe paired` подключает агента к подтверждённому сеансу. В зависимости от профиля ему доступны терминал, файлы, снимки экрана, ввод и буфер обмена.

### Рабочая область с ИИ-агентами

В [рабочей области](docs/agent-workspace-shell.md) для каждого чата можно выбрать **Codex, OpenCode или Antigravity**. На Windows она открывается в отдельном окне, которое можно закрыть и восстановить из панели соединения или трея. Общие лимиты аккаунтов Codex и Antigravity синхронизируются с сервером агентов. Рядом с перепиской открываются браузер и Git. Здесь можно проверить страницу, сравнить версии файлов, собрать коммит и отправить его в удалённый репозиторий.

В [Tunnel Workspace для Android](android/workspace/README.md) редактор, Node.js и Git работают прямо на телефоне. Локальные файлы и консоль доступны и после отключения от ПК. Для работы с агентом нужен активный туннель.

## Галерея

Нажмите на снимок, чтобы открыть его в полном размере.

<details>
<summary><strong>Windows</strong> · подключение, доступ и передача файлов</summary>

На снимках показана сборка с поддержкой рабочей области. Для сеанса с агентами включите соответствующие переключатели на обоих ПК.

<table>
  <tr>
    <td align="center" valign="top" width="50%">
      <a href="docs/assets/windows-host.png"><img src="docs/assets/windows-host.png" width="100%" alt="Создание приглашения с включённой рабочей областью"></a><br>
      <sub><b>Хост</b> · выберите доступ к проекту</sub>
    </td>
    <td align="center" valign="top" width="50%">
      <a href="docs/assets/windows-client.png"><img src="docs/assets/windows-client.png" width="100%" alt="Поле кода и переключатель предоставления ИИ-агентов"></a><br>
      <sub><b>Клиент</b> · подключите своих агентов</sub>
    </td>
  </tr>
  <tr>
    <td align="center" valign="top" width="50%">
      <a href="docs/assets/windows-connected.png"><img src="docs/assets/windows-connected.png" width="100%" alt="Активное соединение WebRTC и кнопка отключения"></a><br>
      <sub><b>Сеанс</b> · общий блокнот и тихий режим</sub>
    </td>
    <td align="center" valign="top" width="50%">
      <a href="docs/assets/windows-manager.png"><img src="docs/assets/windows-manager.png" width="100%" alt="Копирование архива между компьютерами с возможностью паузы"></a><br>
      <sub><b>Файлы</b> · две панели и очередь передач</sub>
    </td>
  </tr>
</table>

</details>

<details>
<summary><strong>Рабочая область агентов</strong> · модели, подтверждения, браузер и Git</summary>

На демонстрационном проекте видно, как проверить расчёт в браузере и посмотреть, какие строки изменились в коммите.

<table>
  <tr>
    <td align="center" valign="top" width="50%">
      <a href="docs/assets/workspace-providers.png"><img src="docs/assets/workspace-providers.png" width="100%" alt="Меню выбора Codex, OpenCode и Antigravity"></a><br>
      <sub><b>Движок</b> · выбирается для нового чата</sub>
    </td>
    <td align="center" valign="top" width="50%">
      <a href="docs/assets/workspace-model.png"><img src="docs/assets/workspace-model.png" width="100%" alt="Ползунок уровня рассуждения Gemini в Antigravity"></a><br>
      <sub><b>Модель</b> · настройка уровня рассуждения</sub>
    </td>
  </tr>
  <tr>
    <td align="center" valign="top" width="50%">
      <a href="docs/assets/workspace-access.png"><img src="docs/assets/workspace-access.png" width="100%" alt="Ручное, автоматическое одобрение и полный доступ"></a><br>
      <sub><b>Доступ</b> · три режима подтверждения</sub>
    </td>
    <td align="center" valign="top" width="50%">
      <a href="docs/assets/workspace-approval.png"><img src="docs/assets/workspace-approval.png" width="100%" alt="Запрос на запуск node --test в текущем чате"></a><br>
      <sub><b>Команда</b> · разрешить или отклонить</sub>
    </td>
  </tr>
  <tr>
    <td align="center" valign="top" width="50%">
      <a href="docs/assets/workspace-browser.png"><img src="docs/assets/workspace-browser.png" width="100%" alt="Вкладка с калькулятором и обсуждение результата"></a><br>
      <sub><b>Браузер</b> · проверка страницы рядом с чатом</sub>
    </td>
    <td align="center" valign="top" width="50%">
      <a href="docs/assets/workspace-history.png"><img src="docs/assets/workspace-history.png" width="100%" alt="Сравнение версий функции и теста в истории Git"></a><br>
      <sub><b>Git</b> · история и изменения в коммите</sub>
    </td>
  </tr>
</table>

</details>

<details>
<summary><strong>Android</strong> · разработка в Tunnel Workspace и связь с ПК в Tunnel Assistant</summary>

### Tunnel Workspace

На эмуляторе Android 14 агент Antigravity создал в пустом репозитории `split-bill` утилиту для деления счёта. Команда `node cli.mjs 100 3` вернула `[34,33,33]`. После отключения туннеля в консоли телефона повторно прошли **8 из 8 тестов**. Коммит `6f2d482` сохранился в ветке `main`.

<table>
  <tr>
    <td align="center" valign="top" width="33%">
      <a href="docs/assets/android-workspace.png"><img src="docs/assets/android-workspace.png" width="100%" alt="Выбран проект split-bill с Node.js и Git"></a><br>
      <sub><b>Проект</b></sub>
    </td>
    <td align="center" valign="top" width="33%">
      <a href="docs/assets/android-files.png"><img src="docs/assets/android-files.png" width="100%" alt="Пять файлов проекта в памяти приложения"></a><br>
      <sub><b>Файлы</b></sub>
    </td>
    <td align="center" valign="top" width="33%">
      <a href="docs/assets/android-editor.png"><img src="docs/assets/android-editor.png" width="100%" alt="Открытый package.json с командой для запуска тестов"></a><br>
      <sub><b>Редактор</b></sub>
    </td>
  </tr>
  <tr>
    <td align="center" valign="top" width="33%">
      <a href="docs/assets/android-approval.png"><img src="docs/assets/android-approval.png" width="100%" alt="Запрос разрешения на тесты и запуск утилиты"></a><br>
      <sub><b>Запрос</b></sub>
    </td>
    <td align="center" valign="top" width="33%">
      <a href="docs/assets/android-result.png"><img src="docs/assets/android-result.png" width="100%" alt="Ответ агента с результатами тестов и хешем коммита"></a><br>
      <sub><b>Отчёт</b></sub>
    </td>
    <td align="center" valign="top" width="33%">
      <a href="docs/assets/android-tests.png"><img src="docs/assets/android-tests.png" width="100%" alt="Ветка main, коммит 6f2d482 и восемь успешных тестов в локальной консоли"></a><br>
      <sub><b>Консоль</b></sub>
    </td>
  </tr>
</table>

### Tunnel Assistant

<table>
  <tr>
    <td align="center" width="50%">
      <a href="docs/assets/windows-phone-internet.png"><img src="docs/assets/windows-phone-internet.png" width="100%" alt="Вкладка Телефон на ПК и выбор способа подключения"></a><br>
      <sub><b>На ПК</b> · приглашение для Tunnel Assistant</sub>
    </td>
    <td align="center" width="50%">
      <a href="docs/assets/android-manager.png"><img src="docs/assets/android-manager.png" width="46%" alt="Файловый менеджер Tunnel Assistant"></a>
      <a href="docs/assets/android-chat.png"><img src="docs/assets/android-chat.png" width="46%" alt="Чат Codex в Tunnel Assistant"></a><br>
      <sub><b>На телефоне</b> · обмен файлами и чат</sub>
    </td>
  </tr>
</table>

</details>

## Документация

| Руководство | Описание |
| --- | --- |
| [Удалённый экран и файлы](docs/remote-desktop.md) | Подключение по 6 цифрам / `TR2`, окно экрана, Drag & Drop, буфер файлов, сети и трей |
| [ИИ-агент и MCP](docs/mcp.md) | Фоновое администрирование (`paired` MCP), список инструментов и ограниченные профили (MXC, OpenCode, VM, Browser, Window) |
| [Файловый менеджер и блокнот](docs/file-manager.md) | Двухпанельный менеджер с докачкой, `tunnelManager`, одиночная передача файлов и `notebook_*` |
| [SSH и свой сервер](docs/ssh-and-self-hosted.md) | CLI-режим SSH/VNC/forward, `signal-server.cjs` и автономный WebRTC без OpenTunnel |
| [Рабочая область агентов](docs/agent-workspace-shell.md) | Выбор движка, режимы доступа, Git и встроенный браузер |
| [Tunnel Workspace (Android)](android/workspace/README.md) | Разработка на телефоне, сборка APK и запуск на эмуляторе |
| [Tunnel Assistant (Android)](android/assistant/README.md) | Подключение Android, чаты агентов и инструмент `android_request` |
| [Сборка и тестирование](docs/building.md) | Сборка Windows x64, Android APK и интеграционные тесты |

## Лицензия

Проект распространяется под лицензией **GNU Affero General Public License v3.0 (AGPL-3.0)**. Подробности в файле [LICENSE](LICENSE).
