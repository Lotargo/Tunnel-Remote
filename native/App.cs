using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Threading;
using Microsoft.Win32;
using Forms = System.Windows.Forms;

// The window owns one backend over redirected stdio. Closing it releases the
// session even when the owner never presses the disconnect button.
internal sealed partial class App : Forms.IWin32Window
{
    readonly Window window;
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    readonly Process worker = new Process();
    readonly DispatcherTimer timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
    readonly ComboBox grant, network, harness;
    readonly ListBox threads;
    readonly TextBox filter;
    readonly Button toPhone, link, observe, queue, refresh;
    readonly TextBlock pickerInfo;
    readonly string[] providers = { "codex", "opencode", "agy" };
    bool phone, loading, linking;
    string phoneMode, deviceConfig, phoneRoute = "WebRTC";
    int revision;
    string project = "", listInfo = "", reviewToken;
    SessionRow[] sessions = new SessionRow[0];
    SessionRow chosen;
    readonly TextBox incoming, path, endpoint, key, stun, ticket;
    readonly TextBlock phase, heading, hint, code, scope, status, warning, action;
    readonly Button toClient, toHost, start, stop, adapter;
    readonly CheckBox quiet, grantNotebook, workspaceMode;
    readonly Button openBook;
    Notebook book;
    bool serving, running, quitting, dark;
    string config, state, workspaceUrl, selectedFolder = "", selectedProfile = "";
    WorkspaceWindow workspaceWindow;
    long expiry;

    public class SessionRow
    {
        public string token { get; set; }
        public string title { get; set; }
        public string folder { get; set; }
        public string shortId { get; set; }
        public string mode { get; set; }
        public long updated { get; set; }
        public string ModeLabel { get { return mode == "active" ? "В работе" : mode == "loaded" ? "Открыта" : "Сохранена"; } }
        public string Subtitle {
            get {
                string date = updated == 0 ? "" : DateTimeOffset.FromUnixTimeMilliseconds(updated).LocalDateTime.ToString("dd.MM.yyyy HH:mm") + "   ·   ";
                return date + Path.GetFileName(folder.TrimEnd('\\', '/')) + "   ·   " + shortId;
            }
        }
        public string Description { get { return title + "\n" + folder + "\n" + Subtitle; } }
    }

    class Message
    {
        public DeviceBook book { get; set; }
        public bool canRemember { get; set; }
        public string savedRole { get; set; }
        public string savedAccess { get; set; }
        public bool savedWorkspace { get; set; }
        public bool transfers { get; set; }
        public bool manager { get; set; }
        public bool desktop { get; set; }
        public bool full { get; set; }
        public int desktopPort { get; set; }
        public string desktopToken { get; set; }
        public int request { get; set; }
        public ManagerData result { get; set; }
        public TransferEvent transfer { get; set; }
        public bool notebook { get; set; }
        public bool workspace { get; set; }
        public string workspaceUrl { get; set; }
        public bool internet { get; set; }
        public string transport { get; set; }
        public bool canGrantNotebook { get; set; }
        public bool notebookAgent { get; set; }
        public string author { get; set; }
        public string text { get; set; }
        public SessionRow[] rows { get; set; }
        public bool device { get; set; }
        public int revision { get; set; }
        public string token { get; set; }
        public string info { get; set; }
        public string title { get; set; }
        public string details { get; set; }
        public string state { get; set; }
        public string[] addresses { get; set; }
        public string invite { get; set; }
        public string shortCode { get; set; }
        public bool renewing { get; set; }
        public string scope { get; set; }
        public string code { get; set; }
        public string version { get; set; }
        public string updateStatus { get; set; }
        public string updateVersion { get; set; }
        public string installer { get; set; }
        public string sha256 { get; set; }
        public int percent { get; set; }
        public bool manual { get; set; }
        public object mcp { get; set; }
        public long expiry { get; set; }
    }

    T Get<T>(string name) where T : FrameworkElement
    {
        return (T)window.FindName(name);
    }

    static void Show(UIElement element, bool visible)
    {
        element.Visibility = visible ? Visibility.Visible : Visibility.Collapsed;
    }

    public IntPtr Handle { get { return new WindowInteropHelper(window).Handle; } }

    App()
    {
        using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("Panel.xaml"))
            window = (Window)XamlReader.Load(stream);
        var root = new Uri(AppDomain.CurrentDomain.BaseDirectory);
        window.Resources["Sans"] = new FontFamily(root, "./runtime/fonts/#Tunnel Sans, Segoe UI");
        window.Resources["Mono"] = new FontFamily(root, "./runtime/fonts/#Tunnel Mono, Consolas");
        var area = SystemParameters.WorkArea;
        window.Width = Math.Min(window.Width, area.Width);
        window.Height = Math.Min(window.Height, area.Height);

        SetupFiles();
        grant = Get<ComboBox>("Grant");
        network = Get<ComboBox>("Network");
        incoming = Get<TextBox>("Incoming");
        path = Get<TextBox>("Source");
        endpoint = Get<TextBox>("Endpoint");
        key = Get<TextBox>("KeyFile");
        stun = Get<TextBox>("Stun");
        ticket = Get<TextBox>("Ticket");
        phase = Get<TextBlock>("Phase");
        heading = Get<TextBlock>("Heading");
        hint = Get<TextBlock>("Hint");
        code = Get<TextBlock>("Code");
        scope = Get<TextBlock>("Scope");
        status = Get<TextBlock>("Status");
        warning = Get<TextBlock>("Warning");
        action = Get<TextBlock>("ActionText");
        toClient = Get<Button>("ToClient");
        toHost = Get<Button>("ToHost");
        start = Get<Button>("Start");
        stop = Get<Button>("Stop");
        adapter = Get<Button>("Adapter");
        quiet = Get<CheckBox>("Quiet");
        grantNotebook = Get<CheckBox>("GrantNotebook");
        workspaceMode = Get<CheckBox>("WorkspaceMode");
        SetupDevices();
        SetupUpdates();
        Get<Button>("OpenWorkspace").Click += delegate { OpenWorkspace(); };
        Get<Button>("RevokeNotebook").Click += delegate { Send(new { action = "revokeNotebook" }); };
        openBook = Get<Button>("OpenBook");
        try { quiet.IsChecked = Object.Equals(Registry.GetValue(ThemeKey, "Quiet", 0), 1); }
        catch { quiet.IsChecked = false; }
        quiet.Click += delegate {
            if (quiet.IsChecked == true) BookLabel(false);
            try { Registry.SetValue(ThemeKey, "Quiet", quiet.IsChecked == true ? 1 : 0); }
            catch { Warn("Тихий режим действует до закрытия окна. Не удалось сохранить настройку."); }
        };
        openBook.Click += delegate {
            if (book == null) return;
            BookLabel(false);
            book.Open();
        };
        Get<Button>("OpenDesktop").Click += delegate { OpenDesktop(); };
        toPhone = Get<Button>("ToPhone");
        harness = Get<ComboBox>("Harness");
        threads = Get<ListBox>("Threads");
        link = Get<Button>("Link");
        observe = Get<Button>("Observe");
        queue = Get<Button>("Queue");
        refresh = Get<Button>("Refresh");
        filter = Get<TextBox>("Filter");
        pickerInfo = Get<TextBlock>("PickerInfo");
        harness.Items.Add("Codex");
        harness.Items.Add("OpenCode");
        harness.Items.Add("Antigravity");
        harness.SelectedIndex = 0;
        harness.SelectionChanged += delegate { Scan(); };
        refresh.Click += delegate { Scan(); };
        filter.TextChanged += delegate { FilterSessions(); };
        threads.SelectionChanged += delegate { Selection(); };
        link.Click += delegate { BindPhone("bridge"); };
        observe.Click += delegate { BindPhone("observe"); };
        queue.Click += delegate { BindPhone("queue"); };
        Get<Button>("Project").Click += delegate {
            using (var d = new Forms.FolderBrowserDialog { Description = "Проект OpenCode", ShowNewFolderButton = false }) {
                if (d.ShowDialog(this) == Forms.DialogResult.OK) { project = d.SelectedPath; Scan(); }
            }
        };
        Get<Button>("ResetProject").Click += delegate { project = ""; Scan(); };
        Get<Button>("Allow").Click += delegate { Respond(true); };
        Get<Button>("Reject").Click += delegate { Respond(false); };

        DrawTunnel();
        dark = ReadTheme();
        ApplyTheme();
        window.SourceInitialized += delegate { SetCaption(); };
        Get<Button>("Theme").Click += delegate {
            dark = !dark;
            ApplyTheme();
            SetCaption();
            try { Registry.SetValue(ThemeKey, "Theme", dark ? "dark" : "light"); }
            catch (Exception) { Warn("Не удалось сохранить тему. Она действует до закрытия окна."); }
        };
        toClient.Click += delegate { Choose(false); };
        toHost.Click += delegate { Choose(true); };
        toPhone.Click += delegate { Choose(false, true); };
        Get<ComboBox>("PhoneMode").SelectionChanged += delegate { if (phone && !running) Choose(false, true); };
        Get<Button>("Paste").Click += delegate {
            try {
                string text = Clipboard.GetText().Trim();
                if (text.Length == 0 || text.Length > incoming.MaxLength || text.Contains("\n") || text.Contains("\r")) {
                    Warn("Скопируйте одну строку приглашения с хоста."); return;
                }
                incoming.Text = text;
            } catch (ExternalException) { Warn("Буфер обмена недоступен."); }
        };
        Get<Button>("Browse").Click += PickPath;
        Get<Button>("BrowseKey").Click += delegate { PickFile(key, "Ключ пары|*.key|Все файлы|*.*"); };
        Get<Button>("Copy").Click += delegate { CopyText(ticket.Text); };
        adapter.Click += delegate { CopyText(phone ? deviceConfig : config); };
        stop.Click += delegate { Send(new { action = "stop" }); };
        start.Click += Begin;

        grant.Items.Add("Полный доступ к ПК");
        grant.Items.Add("Чтение папки");
        grant.Items.Add("Профиль MCP");
        grant.SelectionChanged += delegate {
            bool needSource = grant.SelectedIndex > 0;
            Show(Get<Border>("SourceBox"), needSource);
            if (needSource) {
                path.Tag = grant.SelectedIndex == 1 ? "Путь к папке" : "Путь к профилю JSON";
                path.Text = grant.SelectedIndex == 1 ? selectedFolder : selectedProfile;
            }
            Show(warning, false);
        };
        path.TextChanged += delegate {
            if (grant.SelectedIndex == 1) selectedFolder = path.Text;
            else if (grant.SelectedIndex == 2) selectedProfile = path.Text;
        };
        grant.SelectedIndex = 0;
        network.SelectionChanged += delegate {
            Show(Get<StackPanel>("Server"), IsServer);
            Show(Get<TextBlock>("Note"), !IsServer);
            Get<ScrollViewer>("Body").InvalidateMeasure();
            Get<TextBlock>("Note").Text = IsInternet ? "Сначала прямое соединение WebRTC. Если оно недоступно, данные пойдут через OpenTunnel." :
                (string)network.SelectedItem == "127.0.0.1" ? "Только для проверки на этом компьютере." :
                "Выберите адрес этого ПК в общей сети.";
            Show(warning, false);
        };
        foreach (var field in new[] { incoming, path, endpoint, key, stun })
            field.TextChanged += delegate { Show(warning, false); };

        Choose(false);
        timer.Tick += delegate { Countdown(); };
        window.Loaded += OnPanelLoaded;
        window.Closing += delegate {
            quitting = true;
            DisposeTray();
            CloseBook();
            timer.Stop();
            updateTimer.Stop();
            try { worker.StandardInput.Close(); } catch (InvalidOperationException) { }
            if (pendingInstaller != null) {
                try { worker.WaitForExit(10000); } catch (InvalidOperationException) { }
            }
        };
    }

    void OnPanelLoaded(object sender, RoutedEventArgs e)
    {
        // Restoring a hidden WPF window must never start another panel engine.
        window.Loaded -= OnPanelLoaded;
        try { SetupTray(); tray.Visible = true; }
        catch (System.ComponentModel.Win32Exception) { DisposeTray(); }
        Launch();
    }

    bool IsServer { get { return network.SelectedIndex == network.Items.Count - 1; } }
    bool IsInternet { get { return network.SelectedIndex == 0; } }

    void BookLabel(bool unread)
    {
        Get<TextBlock>("BookLabel").Text = unread ? "Общий блокнот  ·  Новые записи" : "Общий блокнот";
    }

    void CloseBook()
    {
        if (workspaceWindow != null) { workspaceWindow.EndSession(); workspaceWindow = null; }
        workspaceUrl = null;
        Show(Get<Button>("OpenWorkspace"), false);
        ResetDesktop();
        ResetFiles();
        grantNotebook.IsChecked = false;
        Show(grantNotebook, false);
        Show(Get<StackPanel>("AgentAccess"), false);
        if (book != null) book.Close();
        book = null;
        BookLabel(false);
        Show(openBook, false);
    }

    void Countdown()
    {
        long remaining = expiry - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        if (remaining <= 0) {
            timer.Stop();
            ticket.Clear();
            Get<TextBlock>("ShortCode").Text = "";
            Show(Get<StackPanel>("ShortCodeBox"), false);
            Show(Get<StackPanel>("Invitation"), false);
            phase.Text = "Время приглашения истекло";
            return;
        }
        long left = (remaining + 999) / 1000;
        phase.Text = String.Format(phone ? "Ожидаем телефон   {0}:{1:00}" : "Ожидаем клиента   {0}:{1:00}", left / 60, left % 60);
    }

    bool PhoneInternet { get { return phone && Get<ComboBox>("PhoneMode").SelectedIndex == 0; } }

    void Choose(bool isHost, bool isPhone = false)
    {
        if (running || (state != null && !start.IsEnabled)) return;
        if (phone != isPhone) incoming.Clear();
        phone = isPhone;
        Show(quiet, !phone);
        Show(Get<Expander>("Devices"), !phone);
        Show(Get<CheckBox>("RequestTrust"), !phone && !isHost);
        ResetPhone();
        serving = isHost;
        toHost.Tag = isHost ? "selected" : "";
        toClient.Tag = isHost || phone ? "" : "selected";
        toPhone.Tag = phone ? "selected" : "";
        Show(Get<StackPanel>("Client"), !isHost);
        Show(Get<StackPanel>("PhoneNetwork"), phone);
        Show(Get<StackPanel>("IncomingGroup"), !PhoneInternet);
        Show(Get<StackPanel>("Host"), isHost);
        Show(workspaceMode, !phone);
        workspaceMode.Content = isHost ? "Рабочая область с ИИ-агентами" : "Предоставить ИИ-агентов этому устройству";
        if (phone) workspaceMode.IsChecked = false;
        Show(Get<StackPanel>("Live"), false);
        Show(warning, false);
        Show(adapter, !isHost && !phone);
        action.Text = isHost || PhoneInternet ? "Создать приглашение" : "Подключиться";
        heading.Text = isHost ? "Открыть доступ\nк этому ПК" : "Подключиться\nк другому ПК";
        hint.Text = isHost ? "Выберите, что будет доступно агенту. Подключение потребует вашего подтверждения." :
            "На другом компьютере выберите «Хост» и создайте приглашение. Вставьте его в поле справа.";
        if (phone) {
            heading.Text = "Подключить\nтелефон";
            phoneRoute = "WebRTC";
            hint.Text = PhoneInternet ? "Создайте приглашение для Tunnel Assistant. Если прямое соединение WebRTC недоступно, подключимся через OpenTunnel." :
                "В общей сети Wi-Fi откройте Tunnel Assistant, нажмите «Подключить ПК» и создайте локальное приглашение. Вставьте его сюда.";
        }
        if (state != null) status.Text = "Готов к подключению";
        Get<ScrollViewer>("Body").ScrollToTop();
    }

    void ResetPhone()
    {
        deviceConfig = null;
        if (phone) Show(adapter, false);
        reviewToken = null;
        chosen = null;
        sessions = new SessionRow[0];
        loading = linking = false;
        Show(Get<StackPanel>("Picker"), false);
        Show(Get<StackPanel>("Approval"), false);
        Get<TextBlock>("ReviewData").Text = "";
        threads.ItemsSource = null;
        filter.Clear();
        project = "";
    }

    void BindPhone(string mode)
    {
        var row = threads.SelectedItem as SessionRow;
        if (row == null || loading || linking || state != "phoneReady") return;
        chosen = row;
        phoneMode = mode;
        SetLinking(true);
        Send(new { action = mode, token = row.token });
    }

    void SetLinking(bool value)
    {
        linking = value;
        threads.IsEnabled = filter.IsEnabled = harness.IsEnabled = !value;
        Get<DockPanel>("ProjectRow").IsEnabled = !value;
        refresh.IsEnabled = !value && !loading;
        Selection();
    }

    void Scan()
    {
        if (!phone || state != "phoneReady" || linking) return;
        Show(warning, false);
        bool scoped = harness.SelectedIndex == 1;
        hint.Text = harness.SelectedIndex == 0 ?
            "Для открытого чата Desktop выберите «Просмотр» или «Очередь». «Продолжить» запускает сессию отдельно. Сначала завершите её в Desktop." :
            "Телефон сможет давать поручения выбранному агенту с его правами. Для сохранённого чата сначала завершите работу в другом клиенте.";
        Show(Get<DockPanel>("ProjectRow"), scoped);
        Show(Get<Button>("ResetProject"), scoped && project != "");
        Get<TextBlock>("ProjectLabel").Text = project == "" ? "Выбрать папку проекта…" : Path.GetFileName(project);
        Get<Button>("Project").ToolTip = project;
        chosen = null;
        sessions = new SessionRow[0];
        loading = true;
        listInfo = "";
        filter.Clear();
        SetLinking(false);
        FilterSessions();
        var scan = new Dictionary<string, object> {
            {"action","sessions"}, {"provider",providers[harness.SelectedIndex]}, {"revision",++revision}
        };
        if (scoped && project != "") scan.Add("folder", project);
        Send(scan);
    }

    void FilterSessions()
    {
        var filtered = new List<SessionRow>();
        string query = filter.Text.Trim();
        foreach (var row in sessions)
            if (row.Description.IndexOf(query, StringComparison.OrdinalIgnoreCase) >= 0) filtered.Add(row);
        threads.ItemsSource = filtered;
        threads.SelectedIndex = -1;
        Show(threads, filtered.Count > 0);
        phase.Text = loading ? "Ищем сессии…" : "Сессии · " + filtered.Count;
        Selection();
    }

    void Selection()
    {
        var row = threads.SelectedItem as SessionRow;
        link.IsEnabled = row != null && !loading && !linking;
        bool saved = !linking && harness.SelectedIndex == 0 && row != null && row.mode == "saved";
        Show(observe, saved);
        Show(queue, saved);
        link.Content = linking ? "Подключаем…" : saved ? "Продолжить" : "Подключить сессию";
        pickerInfo.Text = row != null ? row.folder :
            loading ? "Запрашиваем список у агента на этом ПК." :
            sessions.Length == 0 ? listInfo :
            threads.Items.Count == 0 ? "Совпадений нет. Измените запрос." : listInfo;
    }

    void Respond(bool allow)
    {
        if (reviewToken == null || state != "bridgeActive") return;
        string token = reviewToken;
        reviewToken = null;
        Show(Get<StackPanel>("Approval"), false);
        Get<TextBlock>("ReviewData").Text = "";
        Send(new { action = "decision", token = token, allow = allow });
    }

    bool PhoneMessage(Message m)
    {
        if (m.state == "phoneReady") {
            state = "phoneReady";
            running = true;
            Show(Get<StackPanel>("Live"), true);
            Show(Get<StackPanel>("Picker"), true);
            Show(Get<StackPanel>("Invitation"), false);
            Show(start, false);
            Show(code, false);
            Show(scope, false);
            stop.Content = "Отключить";
            stop.Margin = new Thickness(0);
            Grid.SetColumnSpan(stop, 1);
            stop.Margin = new Thickness(0,0,8,0);
            heading.Text = "Выберите\nсессию";
            status.Text = phoneRoute + "  ·  Список виден только на этом ПК";
            Scan();
        } else if (m.state == "sessions") {
            if (state != "phoneReady" || m.revision != revision) return true;
            loading = false;
            sessions = m.rows ?? new SessionRow[0];
            listInfo = m.info;
            if (sessions.Length == 0 && !listInfo.StartsWith("Не удалось"))
                listInfo = "Сессий нет. Откройте чат в агенте и обновите список." +
                    (harness.SelectedIndex == 1 ? " Можно выбрать другую папку." : "");
            refresh.IsEnabled = true;
            FilterSessions();
        } else if (m.state == "bridgeStarting") {
            SetLinking(true);
        } else if (m.state == "bridgeError") {
            SetLinking(false);
            Warn(m.info);
        } else if (m.state == "bridgeActive") {
            state = m.state;
            Grid.SetColumnSpan(stop, 2);
            stop.Margin = new Thickness(0);
            Show(warning, false);
            Show(Get<StackPanel>("Picker"), false);
            heading.Text = "Телефон\nна связи";
            hint.Text = phoneMode == "queue" ? "«На ПК» добавит поручение в очередь чата с правами агента. Оставьте чат открытым. Отключение не удалит сообщение." :
                phoneMode == "observe" ? "На телефоне нажмите «Смотреть текущую задачу Codex». Сообщения могут приходить с задержкой. Управление остаётся на ПК." :
                "Отправляйте сообщения кнопкой «На ПК». Запросы разрешений появятся в этом окне." +
                (chosen.mode == "saved" ? "" : " На телефоне также доступен просмотр текущей задачи.");
            phase.Text = harness.SelectedItem.ToString() + "  /  " + chosen.title;
            scope.Text = chosen.folder + "\n" + chosen.Subtitle;
            if (m.device) {
                scope.Text += "\n\nAndroid  ·  Разрешения настраиваются на телефоне.";
                if (m.mcp != null) {
                    deviceConfig = json.Serialize(new { mcpServers = new { tunnelAndroid = m.mcp } });
                    Show(adapter, true);
                }
            }
            Show(scope, true);
            status.Text = (phoneMode == "queue" ? "Очередь Codex  ·  " : phoneMode == "observe" ? "Только просмотр  ·  " : "") +
                phoneRoute + "  ·  До 15 минут";
        } else if (m.state == "approval" && state == "bridgeActive") {
            reviewToken = m.token;
            Get<TextBlock>("ReviewTitle").Text = m.title;
            Get<TextBlock>("ReviewData").Text = m.details;
            Show(Get<StackPanel>("Approval"), true);
            status.Text = "Нужно подтверждение  ·  Через 90 секунд запрос будет отклонён";
            Get<Button>("Reject").BringIntoView();
        } else if (m.state == "resolved") {
            if (reviewToken == null || reviewToken == m.token) {
                reviewToken = null;
                Show(Get<StackPanel>("Approval"), false);
                Get<TextBlock>("ReviewData").Text = "";
                status.Text = "Телефон подключён  ·  " + phoneRoute;
            }
        } else return false;
        return true;
    }

    void PickPath(object sender, RoutedEventArgs e)
    {
        if (grant.SelectedIndex == 1) {
            using (var d = new Forms.FolderBrowserDialog { Description = "Папка для чтения", ShowNewFolderButton = false }) {
                if (d.ShowDialog(this) == Forms.DialogResult.OK) path.Text = d.SelectedPath;
            }
        } else if (grant.SelectedIndex == 2) PickFile(path, "Профиль MCP|*.json");
    }

    void PickFile(TextBox target, string filter)
    {
        var dialog = new OpenFileDialog { Filter = filter, RestoreDirectory = true };
        if (dialog.ShowDialog(window) == true) target.Text = dialog.FileName;
    }

    void Warn(string text)
    {
        warning.Text = text;
        Show(warning, true);
        warning.BringIntoView();
    }

    void CopyText(string data)
    {
        try {
            Clipboard.SetText(data);
            status.Text = "Скопировано в буфер обмена";
        } catch (ExternalException) { Warn("Не удалось скопировать. Проверьте буфер обмена."); }
    }

    const string ThemeKey = @"HKEY_CURRENT_USER\Software\TunnelRemote";

    static bool ReadTheme()
    {
        try {
            string saved = Registry.GetValue(ThemeKey, "Theme", null) as string;
            if (saved == "light" || saved == "dark") return saved == "dark";
            return (int)Registry.GetValue(
                @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
                "AppsUseLightTheme", 0) == 0;
        } catch { return true; }
    }

    [DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

    void SetCaption()
    {
        int value = dark ? 1 : 0;
        DwmSetWindowAttribute(Handle, 20, ref value, sizeof(int));
    }

    void Paint(string name, string night, string day)
    {
        var brush = new SolidColorBrush((Color)ColorConverter.ConvertFromString(dark ? night : day));
        brush.Freeze();
        window.Resources[name] = brush;
    }

    void ApplyTheme()
    {
        Paint("FmPage", "#0E1117", "#F2F5F9");
        Paint("FmSurface", "#191D25", "#FFFFFF");
        Paint("FmButton", "#242A35", "#F4F6FA");
        Paint("FmLine", "#303746", "#DDE3EC");
        Paint("FmText", "#A9B4C7", "#536379");
        Paint("FmInk", "#0B1C20", "#FFFFFF");
        Paint("Mint", "#66E3C0", "#007962");
        Paint("MintTint", "#203C39", "#D8F5ED");
        Paint("Violet", "#B6A1FF", "#6744CA");
        Paint("VioletTint", "#332C4C", "#EDE7FF");
        Paint("FmBlue", "#83B4FF", "#346AC9");
        Paint("Page", "#000", "#FFF");
        Paint("Surface", "#131313", "#F9F9F9");
        Paint("Hover", "#14FFFFFF", "#0F0D0D0D");
        Paint("Active", "#282828", "#EDEDED");
        Paint("Bright", "#FFF", "#0D0D0D");
        Paint("Strong", "#EDEDED", "#181818");
        Paint("Secondary", "#9F9F9F", "#5D5D5D");
        Paint("Muted", "#8F8F8F", "#767676");
        Paint("Subtle", "#17FFFFFF", "#140D0D0D");
        Paint("Outline", "#29FFFFFF", "#290D0D0D");
        Paint("Pill", "#FFF", "#131313");
        Paint("Inverse", "#131313", "#FFF");
        Paint("PillHover", "#E5E5E5", "#303030");
        Paint("Error", "#FF9A94", "#A32622");
        Show(Get<FrameworkElement>("Sun"), dark);
        Show(Get<FrameworkElement>("Moon"), !dark);
        Get<Button>("Theme").ToolTip = dark ? "Включить светлую тему" : "Включить тёмную тему";
    }

    void DrawTunnel()
    {
        var canvas = Get<Canvas>("Tunnel");
        // A succession of rings joins the two endpoints. Draw in logical pixels
        // so the fine lines stay sharp when Windows scales the display.
        var drawing = new GeometryGroup();
        for (int i = 0; i <= 20; i++) {
            double t = i / 20.0;
            double radius = 41 - 22 * Math.Sin(Math.PI * t);
            var ring = new EllipseGeometry(new Point(34 + t * 142, 44), radius * .55, radius);
            ring.Transform = new RotateTransform(22 * (1 - 2 * t), ring.Center.X, ring.Center.Y);
            drawing.Children.Add(ring);
        }
        var shape = new System.Windows.Shapes.Path { Data = drawing, StrokeThickness = 1.15 };
        shape.SetResourceReference(System.Windows.Shapes.Shape.StrokeProperty, "Strong");
        canvas.Children.Add(shape);
        var icon = new DrawingGroup();
        using (var dc = icon.Open()) {
            dc.DrawRoundedRectangle(Brushes.Black, null, new Rect(0, 0, 32, 32), 7, 7);
            var pen = new Pen(Brushes.White, 2.4);
            dc.DrawEllipse(null, pen, new Point(12, 16), 7, 9);
            dc.DrawEllipse(null, pen, new Point(20, 16), 7, 9);
        }
        window.Icon = new DrawingImage(icon);
    }

    void Begin(object sender, RoutedEventArgs e)
    {
        if (running) {
            if (state == "verify") {
                start.IsEnabled = false;
                Send(new { action = "confirm", notebookAgent = serving && grantNotebook.IsVisible && grantNotebook.IsChecked == true,
                    remember = serving && Get<CheckBox>("TrustPeer").IsChecked == true });
                grantNotebook.IsEnabled = false;
            }
            return;
        }
        if (PhoneInternet) {
            start.IsEnabled = false;
            Send(new { action = "phoneInvite" });
            return;
        }
        if (!serving) {
            if (incoming.Text.Trim().Length == 0) { Warn("Вставьте приглашение с хоста."); return; }
            start.IsEnabled = false;
            Send(new { action = "client", invite = incoming.Text.Trim(), phone = phone, workspace = !phone && workspaceMode.IsChecked == true,
                remember = !phone && Get<CheckBox>("RequestTrust").IsChecked == true });
            Get<CheckBox>("RequestTrust").IsChecked = false;
            return;
        }
        var values = new Dictionary<string, object> { { "action", "host" } };
        if (workspaceMode.IsChecked == true) values["workspace"] = true;
        if (grant.SelectedIndex == 0) {
            values["full"] = true;
        } else {
            string source = path.Text.Trim();
            if (grant.SelectedIndex == 1 ? !Directory.Exists(source) : !File.Exists(source)) {
                Warn("Выберите существующую папку или профиль MCP."); return;
            }
            values[grant.SelectedIndex == 1 ? "folder" : "profile"] = Path.GetFullPath(source);
        }
        if (IsInternet) values["internet"] = true;
        else if (IsServer) {
            if (!File.Exists(key.Text.Trim()) || !endpoint.Text.Trim().StartsWith("https://", StringComparison.OrdinalIgnoreCase)) {
                Warn("Проверьте HTTPS-адрес сервера и путь к ключу пары."); return;
            }
            values["hostKey"] = Path.GetFullPath(key.Text.Trim());
            values["endpoint"] = endpoint.Text.Trim().TrimEnd('/');
            if (stun.Text.Trim().Length != 0) values["stun"] = stun.Text.Trim();
        } else values["bind"] = network.SelectedItem.ToString();
        start.IsEnabled = false;
        Send(values);
    }

    void Send(object message)
    {
        try {
            byte[] line = Encoding.UTF8.GetBytes(json.Serialize(message) + "\n");
            worker.StandardInput.BaseStream.Write(line, 0, line.Length);
            worker.StandardInput.BaseStream.Flush();
        } catch { Disconnected(); }
    }

    void OpenWorkspace()
    {
        Uri url;
        if (!Uri.TryCreate(workspaceUrl, UriKind.Absolute, out url) || url.Scheme != "http" ||
            url.Host != "127.0.0.1" || url.Port <= 0 || url.AbsolutePath != "/" || String.IsNullOrEmpty(url.Fragment)) return;
        try {
            if (workspaceWindow == null) workspaceWindow = new WorkspaceWindow(url) { Icon = window.Icon };
            workspaceWindow.ShowWindow();
        }
        catch { Warn("Не удалось открыть рабочую область."); }
    }

    void Disconnected()
    {
        CloseBook();
        timer.Stop();
        updateTimer.Stop();
        updateButton.IsEnabled = false;
        state = "unavailable";
        running = false;
        UpdateTray();
        start.IsEnabled = stop.IsEnabled = adapter.IsEnabled = false;
        toHost.IsEnabled = toClient.IsEnabled = toPhone.IsEnabled = false;
        ResetPhone();
        Show(Get<StackPanel>("Live"), false);
        Show(start, false);
        Show(stop, false);
        status.Text = "Нет соединения";
        Warn("Модуль соединения недоступен. Проверьте комплект файлов и перезапустите приложение.");
    }

    void Launch()
    {
        string file = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "tunnel-remote.exe");
        string args = "panel-engine";
#if LOCAL_DEV
        var argv = Environment.GetCommandLineArgs();
        if (argv.Length == 3) { file = argv[1]; args = "\"" + argv[2] + "\" panel-engine"; }
#endif
        worker.StartInfo = new ProcessStartInfo(file, args) {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
            RedirectStandardOutput = true, StandardOutputEncoding = Encoding.UTF8,
            RedirectStandardError = true, WorkingDirectory = AppDomain.CurrentDomain.BaseDirectory
        };
        worker.OutputDataReceived += (sender, e) => {
            if (quitting) return;
            try {
                window.Dispatcher.BeginInvoke((Action)delegate {
                    if (quitting || state == "unavailable") return;
                    if (e.Data == null) { Disconnected(); return; }
                    try { Render(json.Deserialize<Message>(e.Data)); }
                    catch { Disconnected(); worker.StandardInput.Close(); }
                });
            } catch (InvalidOperationException) { }
        };
        try {
            worker.Start();
            worker.BeginErrorReadLine();
            worker.BeginOutputReadLine();
        } catch { Disconnected(); }
    }

    void Render(Message m)
    {
        if (m.state == "update") { RenderUpdate(m); return; }
        if (m.state == "devices") { RenderDevices(m.book); return; }
        if (m.savedRole != null) {
            Choose(m.savedRole == "host");
            workspaceMode.IsChecked = m.savedWorkspace;
            status.Text = "Подключение · " + m.savedAccess;
        }
        RenderPanel(m);
        if (tray == null || quitting) return;
        if (m.state == "managerEvent" || m.state == "managerResult" || m.state == "note") return;
        UpdateTray();
        if (inTray && (m.state == "verify" || m.state == "approval" ||
            (m.state == "transfer" && m.transfer != null && m.transfer.phase == "offer")))
            RestorePanel();
    }

    void RenderPanel(Message m)
    {
        if (m.manager) Show(Get<Button>("OpenManager"),true);
        if (m.state == "managerEvent" || m.state == "managerResult") { RenderManager(m); return; }
        if (m.transfers) Show(Get<StackPanel>("FileBox"), true);
        if (m.state == "transfer" || m.state == "fileError" || m.state == "filePolicy") {
            RenderFiles(m);
            return;
        }
        if (m.state == "notebookRevoked") {
            Show(Get<StackPanel>("AgentAccess"), false);
            if (book != null) book.AgentAccess(false);
            status.Text = "Доступ агента к блокноту отозван. Для повторного разрешения нужен новый сеанс.";
            return;
        }
        if (m.state == "note") {
            if (book != null) {
                bool mine = m.author == (serving ? "host" : "client");
                book.Append(m.author, m.text, mine, quiet.IsChecked == true);
                if (!mine && !book.Visible && quiet.IsChecked != true) BookLabel(true);
            }
            return;
        }
        if (phone && PhoneMessage(m)) return;
        state = m.state;
        if (state == "ready") {
            Get<TextBlock>("Version").Text = "v" + m.version;
            config = json.Serialize(new { mcpServers = new { tunnelRemote = m.mcp } });
            network.Items.Add("Интернет · автоматически");
            foreach (string address in m.addresses) network.Items.Add(address);
            network.Items.Add("Свой сервер HTTPS");
            network.SelectedIndex = 0;
            status.Text = "Готов к подключению";
            adapter.IsEnabled = start.IsEnabled = true;
            DeviceCommand(new { op = "open" });
            StartUpdateChecks();
            return;
        }
        timer.Stop();
        running = state == "starting" || state == "inviting" || state == "verify" ||
            state == "connected" || state == "streaming" || state == "offline" || state == "waiting";
        bool verify = state == "verify";
        Get<CheckBox>("TrustPeer").IsChecked = false;
        Show(Get<CheckBox>("TrustPeer"), verify && m.canRemember);
        grantNotebook.IsChecked = false;
        grantNotebook.IsEnabled = verify;
        Show(grantNotebook, verify && serving && m.canGrantNotebook);
        toClient.IsEnabled = !running || (!serving && !phone);
        toHost.IsEnabled = !running || serving;
        toPhone.IsEnabled = !running || phone;
        start.IsEnabled = !running || verify;
        Show(start, start.IsEnabled);
        Show(stop, running);
        Grid.SetColumnSpan(stop, verify ? 1 : 2);
        stop.Margin = new Thickness(0, 0, verify ? 10 : 0, 0);
        stop.Content = verify ? "Отклонить" : "Отключить";
        ticket.Clear();
        code.Text = "";
        Get<TextBlock>("ShortCode").Text = "";
        Show(Get<StackPanel>("ShortCodeBox"), false);
        if (!running) {
            CloseBook();
            scope.Text = "";
            Choose(serving, phone);
            if (state == "closed") status.Text = "Сеанс завершён. Создайте новое приглашение.";
            else if (state == "expired") Warn("Время истекло. Создайте новое приглашение.");
            else if (state == "denied") Warn("Сервер отклонил ключ. Проверьте разрешение и версию сервера.");
            else if (state == "busy") Warn("Этот ключ уже используется другим хостом.");
            else if (state == "internetError") Warn("Не удалось подключиться через интернет. Проверьте доступ к OpenTunnel. " +
                (phone ? "В общей сети выберите «Локальная сеть»." : "В общей сети можно выбрать локальный адрес хоста."));
            else if (state == "phoneError") Warn("Нужен Tunnel Assistant 0.3.0 с поддержкой трансляции. Проверьте приглашение.");
            else if (state == "bridgeLost") Warn("Связь с агентом потеряна. Проверьте задачу на ПК перед повторным подключением.");
            else if (state == "workspaceMismatch") Warn("Включите режим рабочей области на обоих компьютерах и повторите подключение.");
            else Warn(serving ? "Не удалось открыть сеанс. Проверьте профиль доступа, сеть и папку runtime." :
                "Проверьте приглашение, доступность хоста и часы обоих компьютеров.");
            return;
        }
        Show(warning, false);
        Show(Get<StackPanel>("Client"), false);
        Show(Get<StackPanel>("Host"), false);
        Show(workspaceMode, false);
        Show(Get<CheckBox>("RequestTrust"), false);
        Show(Get<StackPanel>("Live"), true);
        Show(Get<StackPanel>("Invitation"), state == "inviting");
        Show(code, verify);
        if (state == "connected" && m.workspace) {
            phase.Text = serving ? "Рабочая область подключена" : "Сервер агентов подключён";
            scope.Text = serving ? "Создавайте чаты и работайте с агентами на этом ПК." : "Чаты и инструменты привязаны к подтверждённому клиенту.";
            status.Text = "Закрытие соединения остановит рабочие операции.";
            Show(adapter, false);
            bool newWorkspace = !String.IsNullOrEmpty(m.workspaceUrl) && workspaceUrl != m.workspaceUrl;
            if (newWorkspace) {
                if (workspaceWindow != null) { workspaceWindow.EndSession(); workspaceWindow = null; }
                workspaceUrl = m.workspaceUrl;
            }
            Show(Get<Button>("OpenWorkspace"), !String.IsNullOrEmpty(workspaceUrl));
            if (newWorkspace) OpenWorkspace();
            Show(scope, true);
            return;
        }
        string route = m.transport == "relay" ? "Ретранслятор OpenTunnel" :
            m.transport == "direct" ? "Напрямую через WebRTC" : null;
        Get<ScrollViewer>("Body").ScrollToTop();
        status.Text = "Закрытие окна завершит сеанс";
        if (state == "starting" || state == "offline") {
            heading.Text = m.renewing ? "Обновляем\nприглашение" : state == "offline" ? "Сервер пока\nнедоступен" : "Устанавливаем\nсоединение";
            hint.Text = m.renewing ? "Срок действия предыдущего приглашения истёк. Создаём новое." :
                state == "offline" ? "Повторяем подключение до истечения приглашения." :
                m.internet && (serving || phone) ? "Готовим приглашение через OpenTunnel. При первом запуске выпуск сертификата может занять несколько минут." :
                m.internet ? "Проверяем прямое соединение. Если оно недоступно, подключимся через OpenTunnel." : "Проверяем настройки WebRTC.";
            phase.Text = m.renewing ? "Обновление приглашения" : "Подключение";
            scope.Text = serving ? (grant.SelectedIndex == 0 ? "Полный доступ к ПК" : path.Text) : "";
        } else if (state == "inviting") {
            expiry = m.expiry;
            heading.Text = phone ? "Приглашение\nдля телефона" : "Приглашение\nдля клиента";
            hint.Text = phone ? "Передайте строку на телефон по доверенному каналу. В Tunnel Assistant нажмите «Подключить ПК», вставьте приглашение и подключитесь через интернет." :
                !String.IsNullOrEmpty(m.shortCode) ? "Введите 6 цифр на клиенте или передайте полную строку приглашения." :
                "Передайте строку по доверенному каналу. На другом ПК выберите «Клиент» и вставьте её в поле приглашения.";
            if (!String.IsNullOrEmpty(m.shortCode) && m.shortCode.Length == 6) {
                Get<TextBlock>("ShortCode").Text = m.shortCode.Insert(3, " ");
                Show(Get<StackPanel>("ShortCodeBox"), true);
            }
            ticket.Text = m.invite;
            scope.Text = phone ? m.scope : (grant.SelectedIndex == 0 ? m.scope : m.scope + Environment.NewLine + path.Text);
            timer.Start();
            Countdown();
        } else if (verify) {
            incoming.Clear();
            if (phone) phoneRoute = route ?? "WebRTC";
            phase.Text = route ?? "Код сверки";
            heading.Text = phone ? "Сверьте код\nс телефоном" : "Сверьте код\nна обоих ПК";
            hint.Text = "Подтвердите соединение, только если все шесть цифр совпадают. Если коды разные, отклоните запрос.";
            code.Text = m.code.Insert(3, " ");
            action.Text = serving ? "Разрешить доступ" : "Код совпадает";
        } else if (state == "waiting") {
            phase.Text = "Проверка пары";
            heading.Text = "Ожидаем\nподтверждения";
            hint.Text = phone ? "Нажмите «Разрешить обмен» в Tunnel Assistant." : "Второй участник должен подтвердить соединение.";
        } else {
            if (m.desktop && !serving && m.desktopPort > 0 && !String.IsNullOrEmpty(m.desktopToken)) {
                desktopPort = m.desktopPort;
                desktopToken = m.desktopToken;
                Show(Get<Button>("OpenDesktop"), true);
            }
            if (m.notebook && !phone && book == null) {
                book = new Notebook(window, text => Send(new { action = "note", text }));
                Show(openBook, true);
            }
            if (book != null) {
                book.AgentAccess(m.notebookAgent);
                Show(Get<StackPanel>("AgentAccess"), m.notebookAgent);
                Show(Get<Button>("RevokeNotebook"), serving && m.notebookAgent);
            }
            phase.Text = route ?? "WebRTC подключён";
            heading.Text = serving ? "Доступ\nразрешён" : state == "streaming" ? "Агент\nподключён" : "Всё готово\nк работе";
            hint.Text = serving ? "Клиент может использовать выбранные разрешения. Чтобы отозвать их, нажмите «Отключить»." :
                state == "streaming" ? (m.transport == "relay" ? "Агент подключён к хосту через зашифрованный канал OpenTunnel." :
                    "Агент работает через прямое соединение с хостом.") :
                "Откройте удалённый экран или скопируйте настройки MCP для подключения агента.";
            if (!serving) scope.Text = m.desktop ? "Полный доступ к ПК: экран, управление, терминал и файлы." : "Один агент на сеанс. Доступ ограничен профилем хоста.";
            status.Text = (m.full || m.desktop ? "Сеанс до 12 часов." : "Сеанс до 60 минут.") + " Закрытие окна завершит соединение.";
        }
        Show(scope, !String.IsNullOrEmpty(scope.Text));
    }

    [STAThread]
    static void Main()
    {
        var application = new Application();
        var panel = new App();
        application.Run(panel.window);
        panel.LaunchInstaller();
    }
}
