# Разработка на Android без ПК

Эксперимент запускается из Termux. Сопряжение, доступ к ПК и вход в аккаунт OpenAI не нужны. В Tunnel Assistant отдельного режима разработки пока нет.

## Подготовка

Установите [Termux из официального источника](https://github.com/termux/termux-app#installation). Откройте его и обновите окружение целиком, чтобы версии OpenSSL и программ совпали.

```sh
pkg update && pkg upgrade
pkg install nodejs-lts npm git codex llama-cpp curl
```

Для локального архива `tunnel-android-lab.tar.gz` в папке Download разрешите Termux доступ к хранилищу командой `termux-setup-storage`. Распакуйте в новый каталог в домашней папке Termux. Если исходники уже там, достаточно перейти в корень проекта.

```sh
mkdir -p ~/tunnel-lab && cd ~/tunnel-lab
tar -xzf ~/storage/downloads/tunnel-android-lab.tar.gz
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
```

Скачайте [Qwen2.5 Coder 0.5B Instruct Q4_K_M](https://huggingface.co/Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF) один раз. Файл занимает 491 МБ. При несовпадении SHA-256 остановитесь.

```sh
curl -fL 'https://huggingface.co/Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF/resolve/main/qwen2.5-coder-0.5b-instruct-q4_k_m.gguf' -o ~/coder.gguf
echo "1d9614638d18024d0fbb36575a15f1302a3adf044df10345688ec4f6e1c4ff32  $HOME/coder.gguf" | sha256sum -c -
```

## Запуск без сети

Можно включить авиарежим и отключить Wi-Fi. Выполните в каталоге с исходниками.

```sh
node android/lab/on-device.mjs --probe
node --test --test-concurrency=1 test/android-assistant.test.mjs test/android-relay.test.mjs test/android-on-device.test.mjs test/agent-workspace.test.mjs test/agent-workspace-git.test.mjs test/agent-workspace-full.test.mjs
```

Первый сценарий создаёт отдельный Git-репозиторий `~/timer-lab-*` и проверяет, что исходная функция проваливает четыре теста из пяти. Временный профиль Codex запускает настоящий `app-server`. Наш транспорт передаёт задачу через локальный адаптер на 127.0.0.1. Модель через `llama-completion` генерирует арифметическое выражение. Адаптер упаковывает его в единственный заранее выбранный вызов инструмента Codex. Инструмент проверяет синтаксис, записывает функцию и запускает тесты. После пяти успешных проверок модуль WorkspaceGit показывает разницу, индексирует файл и делает локальный коммит. Сценарий проверяет чистоту дерева. Репозиторий остаётся для изучения, временный профиль удаляется.

Флаг `--probe` дополнительно спрашивает модель до и после правки, нужно ли продолжать. Ответ выводится отдельно и не управляет инструментами. Без флага выполняется только генерация кода.

На эмуляторе Android 14 x86_64 с Node.js 24.24.0, Git 2.56.1, Codex CLI 0.178.0 и llama.cpp 1.2.0 модель сгенерировала верное выражение примерно за 10 секунд. В обоих опросах выбрала FINISH, включая случай четырёх ошибок. Проверка показывает, что на Android работают инструменты и локальная генерация. Способность самостоятельно вести проект, работа облачного провайдера и скорость на физическом ARM64-телефоне остаются непроверенными.
