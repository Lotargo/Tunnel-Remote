# ИИ-агент и фоновое администрирование (MCP)

В активном сеансе сопряжения нажмите **Копировать MCP** на клиенте и добавьте сервер `tunnelRemote` в конфигурацию вашего агента (Codex, Claude Code, OpenCode, Antigravity и др.):

```json
{
  "mcpServers": {
    "tunnelRemote": {
      "command": "C:\\Path\\To\\tunnel-remote.exe",
      "args": ["paired"]
    }
  }
}
```

Агент работает **в фоне параллельно с окном удалённого экрана** - вы можете наблюдать за рабочим столом или пользоваться им, пока агент выполняет команды, читает логи и правит файлы.

## Инструменты в режиме «Полный доступ к ПК»

| Категория | Инструменты | Описание |
| --- | --- | --- |
| **Информация** | `remote_info` | Версия, режим доступа (`full`) и активные возможности. |
| **Терминал** | `shell_exec` | Выполнение любых команд в PowerShell / cmd (UTF-8, произвольный `cwd`, таймаут, `exitCode`, `stdout`, `stderr`). |
| **Файловая система** | `fs_drives`, `fs_list`, `fs_read`, `fs_write`, `fs_mkdir`, `fs_move`, `fs_delete` | Полный доступ ко всем дискам (`C:\`, `D:\`, ...), чтение/запись текста и base64, создание папок, перемещение, удаление. |
| **Экран и ввод** | `computer_screenshot`, `computer_move`, `computer_click`, `computer_scroll`, `computer_drag`, `computer_type`, `computer_key` | Скриншоты PNG, управление мышью, ввод Unicode/кириллицы и любые сочетания клавиш (`Win+R`, `Alt+Tab`, `Ctrl+C`, `F1`-`F12`). |
| **Буфер обмена** | `clipboard_read`, `clipboard_write` | Чтение и запись текста в буфер обмена удалённого ПК. |
| **Блокнот** | `notebook_read`, `notebook_write`, `notebook_wait` | Доступны, если хост включил разрешение для блокнота при сверке кода. |

## Ограниченные профили доступа (JSON)

Если нужен ограниченный доступ с политикой `permissions.default: "deny"` и правилами `allow` / `ask` / `deny`, выберите на хосте **«Чтение папки»** или **«Профиль MCP»** (либо подключайтесь через SSH командой `tunnel-remote.exe agent`).

Готовые примеры профилей в корне репозитория и релизного ZIP:

| Файл | Назначение |
| --- | --- |
| [mcp.agent.example.json](../mcp.agent.example.json) | Единый профиль: `files`, `opencode`, `browser`, `window`. |
| [mcp.mxc.example.json](../mcp.mxc.example.json) | Запуск OpenCode внутри песочницы Codex MXC (`tools` / `plan` / `build`). |
| [mcp.workstation.example.json](../mcp.workstation.example.json) | Рабочая станция с правилами `allow` / `ask` / `deny`. |
| [mcp.computer.example.json](../mcp.computer.example.json) | Ограниченный Computer Use с привязкой к конкретным PID (`share-desktop --pid <номер>`). |
| [mcp.vm.example.json](../mcp.vm.example.json) | Изолированная одноразовая ВМ Windows в Docker + KVM (`Dockerfile.vm`, `vm_start` / `vm_stop`). |

Для действий с эффектом `ask` на хосте запускается консоль подтверждений `tunnel-remote.exe review --config <путь>`, для ограниченного окна - `share-window --pid <номер>`, для ограниченного показа экрана - `share-desktop --pid <номер>`.
