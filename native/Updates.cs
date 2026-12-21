using System;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Threading;

internal sealed partial class App
{
    readonly DispatcherTimer updateTimer = new DispatcherTimer { Interval = TimeSpan.FromHours(1) };
    Button updateButton;
    string updateState = "idle", notifiedVersion, pendingInstaller, pendingHash;

    void SetupUpdates()
    {
        updateButton = Get<Button>("UpdateButton");
        updateButton.Click += delegate { UpdateClick(); };
        updateTimer.Tick += delegate {
            if (!quitting && updateState != "checking" && updateState != "downloading" && updateState != "ready" && updateState != "install")
                Send(new { action = "updateCheck" });
        };
    }

    void StartUpdateChecks()
    {
        updateButton.IsEnabled = true;
#if LOCAL_DEV
        if (Environment.GetCommandLineArgs().Length == 3) return;
#endif
        Send(new { action = "updateCheck" });
        updateTimer.Start();
    }

    void UpdateClick()
    {
        if (updateState == "available" || updateState == "downloadFailed") Send(new { action = "updateDownload" });
        else if (updateState == "ready") {
            if (running) MessageBox.Show(window, "Завершите соединение перед установкой обновления.", "Tunnel Remote", MessageBoxButton.OK, MessageBoxImage.Information);
            else Send(new { action = "updateInstall" });
        } else Send(new { action = "updateCheck", manual = true });
    }

    void RenderUpdate(Message m)
    {
        updateState = m.updateStatus;
        string version = "v" + m.updateVersion;
        updateButton.IsEnabled = updateState != "checking" && updateState != "downloading" && updateState != "install";
        switch (updateState) {
            case "checking": updateButton.Content = "Проверяем…"; break;
            case "available":
                updateButton.Content = "Обновить до " + version;
                updateButton.ToolTip = "Скачать подписанный установщик новой версии";
                if (inTray && tray != null && notifiedVersion != m.updateVersion)
                    tray.ShowBalloonTip(5000, "Tunnel Remote", "Доступна версия " + version, System.Windows.Forms.ToolTipIcon.Info);
                notifiedVersion = m.updateVersion;
                break;
            case "downloading": updateButton.Content = "Загрузка " + m.percent + "%"; break;
            case "busy":
                updateState = "ready";
                updateButton.Content = "Установить " + version;
                MessageBox.Show(window, "Завершите соединение перед установкой обновления.", "Tunnel Remote", MessageBoxButton.OK, MessageBoxImage.Information);
                break;
            case "ready": updateButton.Content = "Установить " + version; updateButton.ToolTip = "Запустить проверенный установщик"; break;
            case "install":
                if (!ValidInstaller(m.installer, m.sha256)) {
                    Send(new { action = "updateDiscard" });
                    MessageBox.Show(window, "Не удалось проверить скачанный установщик. Загрузите его повторно.", "Tunnel Remote", MessageBoxButton.OK, MessageBoxImage.Error);
                    break;
                }
                pendingInstaller = m.installer;
                pendingHash = m.sha256;
                window.Close();
                break;
            case "downloadFailed": updateButton.Content = "Повторить загрузку"; updateButton.ToolTip = "Установщик не скачан или не прошёл проверку"; break;
            case "current": updateButton.Content = m.manual ? "Обновлений нет" : "Обновления"; updateButton.ToolTip = "Проверить снова"; break;
            case "unavailable": case "failed":
                updateButton.Content = m.manual ? "Повторить проверку" : "Обновления";
                updateButton.ToolTip = "Сведения об обновлениях пока недоступны";
                break;
            default: updateButton.Content = "Обновления"; break;
        }
    }

    static bool ValidInstaller(string file, string sha256)
    {
        try {
            if (!Regex.IsMatch(sha256 ?? "", "^[a-f0-9]{64}$")) return false;
            string directory = Path.GetDirectoryName(Path.GetFullPath(file));
            string parent = Path.GetDirectoryName(directory);
            if (!String.Equals(parent, Path.GetTempPath().TrimEnd('\\'), StringComparison.OrdinalIgnoreCase) ||
                !Path.GetFileName(directory).StartsWith("tunnel-remote-update-", StringComparison.Ordinal) ||
                Path.GetFileName(file) != "Tunnel-Remote-Setup-windows-x64.exe") return false;
            using (var stream = File.OpenRead(file)) using (var hash = SHA256.Create())
                return BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "").ToLowerInvariant() == sha256;
        } catch { return false; }
    }

    void LaunchInstaller()
    {
        if (pendingInstaller == null) return;
        try {
            if (!ValidInstaller(pendingInstaller, pendingHash)) throw new IOException();
            Process.Start(new ProcessStartInfo(pendingInstaller, "/UPDATE") { UseShellExecute = true });
        } catch { MessageBox.Show("Не удалось запустить установщик. Откройте Tunnel Remote и повторите обновление.", "Tunnel Remote", MessageBoxButton.OK, MessageBoxImage.Error); }
    }
}
