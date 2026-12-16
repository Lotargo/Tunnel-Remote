# SSH, WebRTC и собственный сервер согласования

Помимо графического приложения, `tunnel-remote.exe` поддерживает CLI-режим для SSH, проброса портов, VNC и автономного WebRTC через собственный сервер согласования.

## Подключение по SSH через OpenTunnel

На удалённом ПК нужен OpenSSH Server с входом по ключу (`PubkeyAuthentication yes`, `PasswordAuthentication no`), на ПК оператора - OpenSSH Client.

```powershell
# На удалённом ПК (маршрут к 127.0.0.1:22)
.\tunnel-remote.exe host

# На ПК оператора
.\tunnel-remote.exe connect https://ssh.example-id.opentunnel.xyz --user operator --identity "$env:USERPROFILE\.ssh\tunnel_ed25519"
.\tunnel-remote.exe forward https://ssh.example-id.opentunnel.xyz --user operator --identity "$env:USERPROFILE\.ssh\tunnel_ed25519" --local-port 18080 --remote-port 8080
.\tunnel-remote.exe desktop https://ssh.example-id.opentunnel.xyz --user operator --identity "$env:USERPROFILE\.ssh\tunnel_ed25519"
```

Для штатного `ssh` / `scp` / `sftp` добавьте в `~/.ssh/config`:

```sshconfig
Host remote-pc
    HostName ssh.example-id.opentunnel.xyz
    User operator
    IdentityFile ~/.ssh/tunnel_ed25519
    IdentitiesOnly yes
    StrictHostKeyChecking yes
    ProxyCommand "C:/Tools/Tunnel Remote/tunnel-remote.exe" proxy https://ssh.example-id.opentunnel.xyz
```

## Собственный сервер согласования и WebRTC без OpenTunnel

```powershell
# 1. Создать ключ пары и файл разрешений для сервера
$pair = "$env:USERPROFILE\.ssh\remote-rtc.key"
.\tunnel-remote.exe rtc-key $pair
.\tunnel-remote.exe rtc-grant $pair --out .\workstation.grants

# 2. Запустить сервер согласования (Node.js 24+, TLS-сертификат)
node signal-server.cjs --bind 192.0.2.10 --port 8443 --cert fullchain.pem --key privkey.pem --grants workstation.grants

# 3. Подключение через свой сервер
.\tunnel-remote.exe host --rtc-key $pair --rtc-server https://signal.example.org:8443
.\tunnel-remote.exe connect https://ssh.example-id.opentunnel.xyz --user operator --identity "$env:USERPROFILE\.ssh\tunnel_ed25519" --rtc-key $pair --rtc-server https://signal.example.org:8443

# 4. Локальная сеть полностью без OpenTunnel
.\tunnel-remote.exe host --transport webrtc --rtc-lan 192.168.1.5:8787 --rtc-key $pair
.\tunnel-remote.exe connect ssh.workstation.lan --user operator --transport webrtc --rtc-lan 192.168.1.5:8787 --rtc-key $pair
```

## Профили и отзыв маршрутов

- `--transport` принимает `auto` (по умолчанию), `webrtc` или `opentunnel`.
- Профили OpenTunnel хранятся в `%LOCALAPPDATA%\TunnelRemote\opentunnel\` (переопределяется через `TUNNEL_REMOTE_DATA_DIR`).
- Удалить маршрут на шлюзе: `.\tunnel-remote.exe revoke` (для SSH) или `.\tunnel-remote.exe revoke --pair` (для интернет-приглашений).
