using System;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using Microsoft.Win32;
using Forms = System.Windows.Forms;

internal sealed partial class App
{
    class TransferEvent
    {
        public string id { get; set; }
        public string name { get; set; }
        public string phase { get; set; }
        public string direction { get; set; }
        public bool agent { get; set; }
        public bool remoteAgent { get; set; }
        public long size { get; set; }
        public long bytes { get; set; }
    }

    string agentFolder, fileConfig;
    TransferEvent transfer;
    int fileSession;

    bool Checked(string name) { return Get<CheckBox>(name).IsChecked == true; }
    void FileCommand(object command) { Send(new { action = "file", command }); }

    void SetupFiles()
    {
        var actions=Get<System.Windows.Controls.Primitives.UniformGrid>("FileActions");
        actions.SizeChanged+=delegate{
            actions.Rows=actions.ActualWidth<310 && Get<Button>("OpenManager").Visibility==Visibility.Visible?2:1;
        };
        Get<Button>("OpenManager").Click += delegate { OpenManager(); };
        Get<Button>("FileToggle").Click += delegate {
            var options = Get<StackPanel>("FileOptions");
            Show(options, options.Visibility!=Visibility.Visible);
            Show(Get<Canvas>("Tunnel"),options.Visibility!=Visibility.Visible);
        };
        foreach (var name in new[] {"FileSend","FileReceive","FileAgentSend","FileAgentReceive"})
            Get<CheckBox>(name).Click += delegate { SetFilePolicy(); };
        Get<Button>("FileFolder").Click += delegate {
            int before = fileSession;
            using (var d = new Forms.FolderBrowserDialog { Description = "Отдельная папка обмена агента", ShowNewFolderButton = true }) {
                if (d.ShowDialog(this) != Forms.DialogResult.OK || before != fileSession) return;
                agentFolder = d.SelectedPath;
                Get<TextBlock>("FileFolderText").Text = agentFolder;
                Get<CheckBox>("FileAgentSend").IsChecked = Get<CheckBox>("FileAgentReceive").IsChecked = false;
                Show(Get<StackPanel>("FileAgent"), true);
                SetFilePolicy();
            }
        };
        Get<Button>("FileMcp").Click += delegate { if (fileConfig != null) CopyText(fileConfig); };
        Get<Button>("FilePick").Click += delegate {
            int before = fileSession;
            var dialog = new OpenFileDialog { Title = "Отправить файл", RestoreDirectory = true };
            if (dialog.ShowDialog(window) == true && before == fileSession)
                FileCommand(new { op = "send", path = dialog.FileName });
        };
        Get<Button>("FileAccept").Click += delegate {
            var item = transfer;
            if (item == null || item.phase != "offer") return;
            var dialog = new SaveFileDialog { FileName = item.name, Title = "Сохранить новый файл", RestoreDirectory = true };
            if (dialog.ShowDialog(window) == true && transfer == item) {
                if (File.Exists(dialog.FileName)) {
                    Get<TextBlock>("FileState").Text = "Файл уже существует. Выберите другое имя.";
                    return;
                }
                FileCommand(new { op = "accept", id = item.id, path = dialog.FileName });
            }
        };
        Get<Button>("FileCancel").Click += delegate {
            if (transfer != null) FileCommand(new { op = "cancel", id = transfer.id });
        };
    }

    void SetFilePolicy()
    {
        var send = Checked("FileSend");
        var receive = Checked("FileReceive");
        if (!send) Get<CheckBox>("FileAgentSend").IsChecked = false;
        if (!receive) Get<CheckBox>("FileAgentReceive").IsChecked = false;
        Get<CheckBox>("FileAgentSend").IsEnabled = send;
        Get<CheckBox>("FileAgentReceive").IsEnabled = receive;
        fileConfig = null;
        Show(Get<Button>("FileMcp"), false);
        var command = new System.Collections.Generic.Dictionary<string,object> {
            {"op","policy"}, {"send",send}, {"receive",receive},
            {"agentSend",Checked("FileAgentSend")}, {"agentReceive",Checked("FileAgentReceive")}
        };
        if (agentFolder != null) command.Add("folder",agentFolder);
        FileCommand(command);
    }

    void ResetFiles()
    {
        ResetManager();
        fileSession++;
        transfer = null;
        agentFolder = fileConfig = null;
        foreach (var name in new[] {"FileSend","FileReceive","FileAgentSend","FileAgentReceive"})
            Get<CheckBox>(name).IsChecked = false;
        foreach (var name in new[] {"FileBox","FileOptions","FileAgent","FileProgress","FileCancel","FileAccept","FileMcp"})
            Show(Get<FrameworkElement>(name),false);
        Get<Button>("FilePick").IsEnabled = false;
        Show(Get<Canvas>("Tunnel"),true);
        Show(Get<TextBlock>("FileState"),false);
        Get<TextBlock>("FileState").Text = "";
        Get<TextBlock>("FileFolderText").Text = "Выбрать папку…";
    }

    void RenderFiles(Message m)
    {
        var label = Get<TextBlock>("FileState");
        Show(label,true);
        if (m.state == "fileError") { label.Text = m.info; return; }
        if (m.state == "filePolicy") {
            fileConfig = m.mcp == null ? null : json.Serialize(new { mcpServers = new { tunnelFiles = m.mcp } });
            Show(Get<Button>("FileMcp"), fileConfig != null);
            Get<Button>("FilePick").IsEnabled = Checked("FileSend") && transfer == null;
            label.Text = fileConfig == null ? "Разрешения обновлены" : "Новая привязка готова. Обновите настройки MCP агента.";
            return;
        }
        var t = m.transfer;
        bool offer = t.phase == "offer";
        bool busy = offer || t.phase == "progress" || t.phase == "waiting" || t.phase == "checking";
        transfer = busy ? t : null;
        string phase = offer ? "Входящий файл" : t.phase == "waiting" ? "Жду согласия" :
            t.phase == "progress" ? (t.direction == "send" ? "Отправка" : "Получение") :
            t.phase == "checking" ? "Проверка SHA-256" :
            t.phase == "complete" ? "Передано · SHA-256 совпадает" :
            t.phase == "expired" ? "Истекло время ожидания" :
            t.phase == "cancelled" ? "Отменено или отклонено" : "Передача не удалась";
        double value = t.size > 0 ? (double)t.bytes / t.size : busy ? 0 : 1;
        label.Text = phase + (t.remoteAgent ? " · от агента" : t.agent ? " · MCP" : "") + "\n" +
            t.name + " · " + t.size.ToString("N0") + " Б" + (busy && !offer ? " · " + value.ToString("P0") : "");
        var bar = Get<ProgressBar>("FileProgress");
        bar.Value = value;
        Show(bar,busy && !offer);
        Show(Get<Button>("FileAccept"),offer);
        Get<Button>("FileCancel").Content = offer ? "Отклонить" : "Отменить передачу";
        Show(Get<Button>("FileCancel"),busy);
        Get<Button>("FilePick").IsEnabled = !busy && Checked("FileSend");
    }
}
