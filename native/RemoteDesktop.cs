using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Markup;
using System.Windows.Media.Imaging;

internal sealed partial class App
{
    int desktopPort;
    string desktopToken;
    RemoteDesktopWindow desktopWindow;

    void ResetDesktop()
    {
        desktopPort = 0;
        desktopToken = null;
        Show(Get<Button>("OpenDesktop"), false);
        if (desktopWindow != null)
        {
            desktopWindow.ForceClose();
            desktopWindow = null;
        }
    }

    void OpenDesktop()
    {
        if (desktopPort <= 0 || String.IsNullOrEmpty(desktopToken)) return;
        if (desktopWindow != null)
        {
            desktopWindow.FocusWindow();
            return;
        }
        desktopWindow = new RemoteDesktopWindow(window, desktopPort, desktopToken, () => { desktopWindow = null; });
        desktopWindow.Show();
    }
}

internal sealed class RemoteDesktopWindow
{
    readonly Window window;
    readonly Image screen;
    readonly Grid viewport;
    readonly Border dropOverlay;
    readonly TextBlock metrics, placeholder;
    readonly ComboBox quality;
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    readonly object sendLock = new object();
    readonly int port;
    readonly string token;
    readonly Action onClosed;
    TcpClient client;
    NetworkStream stream;
    volatile bool closed;
    int frameW, frameH, screenW, screenH;
    long lastMoveTicks;
    int fpsFrames;
    long fpsSince = Stopwatch.GetTimestamp();
    long statusHoldUntil;
    bool isFullscreen;
    WindowStyle savedStyle;
    WindowState savedState;
    string lastPushedClip;
    string lastPushedFilesKey;
    string lastReceivedFilesKey;

    T Find<T>(string name) where T : FrameworkElement { return (T)window.FindName(name); }

    public RemoteDesktopWindow(Window owner, int port, string token, Action onClosed)
    {
        this.port = port;
        this.token = token;
        this.onClosed = onClosed;
        using (var res = Assembly.GetExecutingAssembly().GetManifestResourceStream("RemoteDesktop.xaml"))
            window = (Window)XamlReader.Load(res);
        window.Resources.MergedDictionaries.Add(owner.Resources);
        window.Icon = owner.Icon;
        window.Width = Math.Min(window.Width, SystemParameters.WorkArea.Width - 40);
        window.Height = Math.Min(window.Height, SystemParameters.WorkArea.Height - 40);

        screen = Find<Image>("Screen");
        viewport = Find<Grid>("Viewport");
        dropOverlay = Find<Border>("DropOverlay");
        metrics = Find<TextBlock>("Metrics");
        placeholder = Find<TextBlock>("Placeholder");
        quality = Find<ComboBox>("Quality");

        quality.SelectionChanged += delegate { SendStart(); };
        Find<Button>("SendWin").Click += delegate { SendInput(new { action = "key", key = "Win" }); viewport.Focus(); };
        Find<Button>("SendAltTab").Click += delegate { SendInput(new { action = "key", key = "Alt+Tab" }); viewport.Focus(); };
        Find<Button>("SendTaskMgr").Click += delegate { SendInput(new { action = "key", key = "Ctrl+Shift+Esc" }); viewport.Focus(); };
        Find<Button>("ClipPush").Click += delegate {
            string[] files;
            bool isCut;
            if (TryGetLocalClipboardFiles(out files, out isCut)) {
                SendPacket(new { op = "push_files", paths = files, target = "clipboard", cut = isCut, autoPaste = false });
                SetStatus("Отправка файлов в буфер удалённого ПК…");
            } else {
                try {
                    if (Clipboard.ContainsText()) {
                        string txt = Clipboard.GetText();
                        lastPushedClip = txt;
                        SendInput(new { action = "clipboard_set", text = txt });
                        SetStatus("Буфер отправлен на удалённый ПК");
                    } else {
                        SetStatus("В локальном буфере нет текста или файлов");
                    }
                } catch { SetStatus("Не удалось прочитать локальный буфер"); }
            }
            viewport.Focus();
        };
        Find<Button>("ClipPull").Click += delegate {
            SendPacket(new { op = "clipboard_get" });
            SetStatus("Запрос буфера с удалённого ПК…");
            viewport.Focus();
        };
        Find<Button>("Fullscreen").Click += delegate { ToggleFullscreen(); viewport.Focus(); };

        viewport.DragEnter += OnDragEnterOver;
        viewport.DragOver += OnDragEnterOver;
        viewport.DragLeave += OnDragLeave;
        viewport.Drop += OnDrop;

        screen.MouseMove += OnMouseMove;
        screen.MouseDown += OnMouseDown;
        screen.MouseUp += OnMouseUp;
        screen.MouseWheel += OnMouseWheel;
        window.PreviewKeyDown += OnKeyDown;
        window.PreviewKeyUp += OnKeyUp;
        window.Closed += delegate { Cleanup(); };
    }

    public void Show()
    {
        window.Show();
        window.Activate();
        viewport.Focus();
        var thread = new Thread(ConnectLoop) { IsBackground = true };
        thread.Start();
    }

    public void FocusWindow()
    {
        if (window.WindowState == WindowState.Minimized) window.WindowState = WindowState.Normal;
        window.Show();
        window.Activate();
        viewport.Focus();
    }

    public void ForceClose()
    {
        if (!closed) window.Close();
    }

    void ToggleFullscreen()
    {
        if (!isFullscreen)
        {
            savedStyle = window.WindowStyle;
            savedState = window.WindowState;
            window.WindowStyle = WindowStyle.None;
            window.WindowState = WindowState.Maximized;
            Find<Button>("Fullscreen").Content = "Обычное окно";
            isFullscreen = true;
        }
        else
        {
            window.WindowStyle = savedStyle;
            window.WindowState = savedState;
            Find<Button>("Fullscreen").Content = "На весь экран";
            isFullscreen = false;
        }
    }

    void SendPacket(object payload)
    {
        if (closed) return;
        lock (sendLock)
        {
            if (stream == null) return;
            try
            {
                byte[] bytes = Encoding.UTF8.GetBytes(json.Serialize(payload) + "\n");
                stream.Write(bytes, 0, bytes.Length);
                stream.Flush();
            }
            catch { }
        }
    }

    void SendInput(object cmd)
    {
        SendPacket(new { op = "input", cmd });
    }

    void SendStart()
    {
        int idx = quality.SelectedIndex;
        int w = idx == 0 ? 1280 : idx == 2 ? 1920 : 1600;
        int h = idx == 0 ? 720 : idx == 2 ? 1080 : 900;
        int q = idx == 0 ? 55 : idx == 2 ? 80 : 65;
        int fps = idx == 0 ? 14 : idx == 2 ? 10 : 12;
        SendPacket(new { op = "start", maxWidth = w, maxHeight = h, quality = q, fps });
    }

    bool TryMapPoint(MouseEventArgs e, out int x, out int y)
    {
        x = y = 0;
        if (frameW <= 0 || frameH <= 0 || screen.ActualWidth <= 0 || screen.ActualHeight <= 0) return false;
        Point p = e.GetPosition(screen);
        x = Math.Max(0, Math.Min(frameW - 1, (int)(p.X * frameW / screen.ActualWidth)));
        y = Math.Max(0, Math.Min(frameH - 1, (int)(p.Y * frameH / screen.ActualHeight)));
        return true;
    }

    static string MapButton(MouseButton btn)
    {
        if (btn == MouseButton.Right) return "right";
        if (btn == MouseButton.Middle) return "middle";
        return "left";
    }

    void OnMouseMove(object sender, MouseEventArgs e)
    {
        long now = Stopwatch.GetTimestamp();
        if ((now - lastMoveTicks) * 1000 / Stopwatch.Frequency < 35) return;
        int x, y;
        if (!TryMapPoint(e, out x, out y)) return;
        lastMoveTicks = now;
        SendInput(new { action = "move", x, y, refWidth = frameW, refHeight = frameH });
    }

    void SetStatus(string text, int holdMs = 3500)
    {
        metrics.Text = text;
        statusHoldUntil = Stopwatch.GetTimestamp() + (long)(Stopwatch.Frequency * (holdMs / 1000.0));
    }

    static bool TryGetLocalClipboardFiles(out string[] paths, out bool isCut)
    {
        paths = null;
        isCut = false;
        try
        {
            if (!Clipboard.ContainsFileDropList()) return false;
            var list = Clipboard.GetFileDropList();
            if (list == null || list.Count == 0) return false;
            var arr = new List<string>(list.Count);
            foreach (string p in list) if (!String.IsNullOrEmpty(p)) arr.Add(p);
            if (arr.Count == 0) return false;
            paths = arr.ToArray();
            var effect = Clipboard.GetData("Preferred DropEffect") as MemoryStream;
            if (effect != null && effect.Length >= 1)
            {
                byte[] bytes = effect.ToArray();
                isCut = (bytes[0] & 2) != 0;
            }
            return true;
        }
        catch { return false; }
    }

    void OnDragEnterOver(object sender, DragEventArgs e)
    {
        if (e.Data.GetDataPresent(DataFormats.FileDrop))
        {
            e.Effects = DragDropEffects.Copy;
            dropOverlay.Visibility = Visibility.Visible;
        }
        else
        {
            e.Effects = DragDropEffects.None;
        }
        e.Handled = true;
    }

    void OnDragLeave(object sender, DragEventArgs e)
    {
        dropOverlay.Visibility = Visibility.Collapsed;
    }

    void OnDrop(object sender, DragEventArgs e)
    {
        dropOverlay.Visibility = Visibility.Collapsed;
        if (!e.Data.GetDataPresent(DataFormats.FileDrop)) return;
        var files = e.Data.GetData(DataFormats.FileDrop) as string[];
        if (files == null || files.Length == 0) return;
        SendPacket(new { op = "push_files", paths = files, target = "desktop", cut = false, autoPaste = false });
        SetStatus("Передача файлов на удалённый ПК…", 10000);
        e.Handled = true;
    }

    void SyncClipboardIfChanged(bool force = false)
    {
        string[] files;
        bool isCut;
        if (TryGetLocalClipboardFiles(out files, out isCut))
        {
            string key = (isCut ? "X|" : "C|") + String.Join("|", files);
            if (key == lastReceivedFilesKey) return;
            if (force || key != lastPushedFilesKey)
            {
                lastPushedFilesKey = key;
                SendPacket(new { op = "push_files", paths = files, target = "clipboard", cut = isCut, autoPaste = false });
                SetStatus("Подготовка файлов в буфере удалённого ПК…", 6000);
            }
            return;
        }
        try
        {
            if (!Clipboard.ContainsText()) return;
            string text = Clipboard.GetText();
            if (force || text != lastPushedClip)
            {
                lastPushedClip = text;
                SendInput(new { action = "clipboard_set", text });
            }
        }
        catch { }
    }

    void OnMouseDown(object sender, MouseButtonEventArgs e)
    {
        viewport.Focus();
        if (e.ChangedButton == MouseButton.Right) SyncClipboardIfChanged();
        int x, y;
        if (!TryMapPoint(e, out x, out y)) return;
        screen.CaptureMouse();
        SendInput(new { action = "mousedown", x, y, button = MapButton(e.ChangedButton), refWidth = frameW, refHeight = frameH });
        e.Handled = true;
    }

    void OnMouseUp(object sender, MouseButtonEventArgs e)
    {
        if (screen.IsMouseCaptured) screen.ReleaseMouseCapture();
        int x, y;
        if (!TryMapPoint(e, out x, out y)) return;
        SendInput(new { action = "mouseup", x, y, button = MapButton(e.ChangedButton), refWidth = frameW, refHeight = frameH });
        e.Handled = true;
    }

    void OnMouseWheel(object sender, MouseWheelEventArgs e)
    {
        int x, y;
        if (!TryMapPoint(e, out x, out y)) return;
        int ticks = e.Delta / 120;
        if (ticks == 0) ticks = e.Delta > 0 ? 1 : -1;
        SendInput(new { action = "scroll", x, y, ticks, refWidth = frameW, refHeight = frameH });
        e.Handled = true;
    }

    void OnKeyDown(object sender, KeyEventArgs e)
    {
        if (quality.IsDropDownOpen) return;
        Key key = e.Key == Key.System ? e.SystemKey : e.Key;
        if (key == Key.F11 && (Keyboard.Modifiers & ModifierKeys.Control) != 0)
        {
            ToggleFullscreen();
            e.Handled = true;
            return;
        }
        int vk = KeyInterop.VirtualKeyFromKey(key);
        if (vk <= 0 || vk > 255) return;
        bool ctrl = (Keyboard.Modifiers & ModifierKeys.Control) != 0 && (Keyboard.Modifiers & ModifierKeys.Alt) == 0;
        if (ctrl && key == Key.V && !e.IsRepeat)
        {
            string[] files;
            bool isCut;
            if (TryGetLocalClipboardFiles(out files, out isCut))
            {
                string fileKey = (isCut ? "X|" : "C|") + String.Join("|", files);
                if (fileKey != lastReceivedFilesKey)
                {
                    lastPushedFilesKey = fileKey;
                    SendPacket(new { op = "push_files", paths = files, target = "clipboard", cut = isCut, autoPaste = true });
                    SetStatus("Копирование файлов на удалённый ПК…", 10000);
                    e.Handled = true;
                    return;
                }
            }
            SyncClipboardIfChanged(true);
        }
        SendInput(new { action = "keydown", vk });
        if (ctrl && (key == Key.C || key == Key.X) && !e.IsRepeat)
        {
            var timer = new System.Windows.Threading.DispatcherTimer { Interval = TimeSpan.FromMilliseconds(350) };
            timer.Tick += delegate { timer.Stop(); SendPacket(new { op = "clipboard_get" }); };
            timer.Start();
        }
        e.Handled = true;
    }

    void OnKeyUp(object sender, KeyEventArgs e)
    {
        if (quality.IsDropDownOpen) return;
        Key key = e.Key == Key.System ? e.SystemKey : e.Key;
        int vk = KeyInterop.VirtualKeyFromKey(key);
        if (vk <= 0 || vk > 255) return;
        SendInput(new { action = "keyup", vk });
        e.Handled = true;
    }

    static bool ReadExact(Stream s, byte[] buf, int count)
    {
        int offset = 0;
        while (offset < count)
        {
            int n = s.Read(buf, offset, count - offset);
            if (n <= 0) return false;
            offset += n;
        }
        return true;
    }

    void ConnectLoop()
    {
        try
        {
            var tcp = new TcpClient { NoDelay = true };
            tcp.Connect("127.0.0.1", port);
            var ns = tcp.GetStream();
            lock (sendLock)
            {
                if (closed) { tcp.Close(); return; }
                client = tcp;
                stream = ns;
            }
            byte[] auth = Encoding.UTF8.GetBytes(token + "\n");
            ns.Write(auth, 0, auth.Length);
            ns.Flush();
            window.Dispatcher.BeginInvoke((Action)SendStart);

            byte[] header = new byte[5];
            while (!closed)
            {
                if (!ReadExact(ns, header, 5)) break;
                byte type = header[0];
                int len = (header[1] << 24) | (header[2] << 16) | (header[3] << 8) | header[4];
                if (len <= 0 || len > 16 * 1024 * 1024) break;
                byte[] payload = new byte[len];
                if (!ReadExact(ns, payload, len)) break;

                if (type == 1 && len > 8)
                {
                    int w = (payload[0] << 8) | payload[1];
                    int h = (payload[2] << 8) | payload[3];
                    int sw = (payload[4] << 8) | payload[5];
                    int sh = (payload[6] << 8) | payload[7];
                    var bmp = new BitmapImage();
                    using (var ms = new MemoryStream(payload, 8, len - 8, false))
                    {
                        bmp.BeginInit();
                        bmp.CacheOption = BitmapCacheOption.OnLoad;
                        bmp.StreamSource = ms;
                        bmp.EndInit();
                    }
                    bmp.Freeze();
                    fpsFrames++;
                    long now = Stopwatch.GetTimestamp();
                    double elapsed = (double)(now - fpsSince) / Stopwatch.Frequency;
                    string label = null;
                    if (elapsed >= 1.0)
                    {
                        double fps = fpsFrames / elapsed;
                        fpsFrames = 0;
                        fpsSince = now;
                        label = String.Format("{0}×{1}  ·  {2:0.0} FPS", sw > 0 ? sw : w, sh > 0 ? sh : h, fps);
                    }
                    window.Dispatcher.BeginInvoke((Action)delegate {
                        if (closed) return;
                        frameW = w;
                        frameH = h;
                        screenW = sw;
                        screenH = sh;
                        screen.Source = bmp;
                        if (placeholder.Visibility != Visibility.Collapsed)
                            placeholder.Visibility = Visibility.Collapsed;
                        if (label != null && Stopwatch.GetTimestamp() >= statusHoldUntil) metrics.Text = label;
                    });
                }
                else if (type == 2)
                {
                    string raw = Encoding.UTF8.GetString(payload);
                    var msg = json.Deserialize<Dictionary<string, object>>(raw);
                    if (msg == null || !msg.ContainsKey("op")) continue;
                    string op = msg["op"] != null ? msg["op"].ToString() : "";
                    if (op == "clipboard")
                    {
                        string text = msg.ContainsKey("text") && msg["text"] != null ? msg["text"].ToString() : "";
                        window.Dispatcher.BeginInvoke((Action)delegate {
                            try {
                                if (text.Length > 0) {
                                    lastPushedClip = text;
                                    Clipboard.SetDataObject(text, true);
                                }
                                SetStatus(text.Length > 0 ? "Буфер скопирован с удалённого ПК" : "Буфер удалённого ПК пуст");
                            } catch { }
                        });
                    }
                    else if (op == "clipboard_files" && msg.ContainsKey("paths"))
                    {
                        var rawPaths = msg["paths"] as System.Collections.IEnumerable;
                        bool isCut = msg.ContainsKey("cut") && Equals(msg["cut"], true);
                        var pathList = new List<string>();
                        if (rawPaths != null && !(msg["paths"] is string))
                        {
                            foreach (object item in rawPaths)
                                if (item != null && !String.IsNullOrEmpty(item.ToString())) pathList.Add(item.ToString());
                        }
                        int count = msg.ContainsKey("count") ? Convert.ToInt32(msg["count"]) : pathList.Count;
                        if (pathList.Count > 0)
                        {
                            var paths = pathList.ToArray();
                            window.Dispatcher.BeginInvoke((Action)delegate {
                                try {
                                    var sc = new System.Collections.Specialized.StringCollection();
                                    foreach (string p in paths) sc.Add(p);
                                    var data = new DataObject();
                                    data.SetFileDropList(sc);
                                    byte eff = (byte)(isCut ? 2 : 1);
                                    data.SetData("Preferred DropEffect", new MemoryStream(new byte[] { eff, 0, 0, 0 }));
                                    lastReceivedFilesKey = (isCut ? "X|" : "C|") + String.Join("|", paths);
                                    Clipboard.SetDataObject(data, true);
                                    SetStatus(isCut
                                        ? "Файлы вырезаны с удалённого ПК (" + count + ") · нажмите Ctrl+V у себя"
                                        : "Файлы скопированы с удалённого ПК (" + count + ") · нажмите Ctrl+V у себя", 6000);
                                } catch { SetStatus("Не удалось записать файлы в локальный буфер"); }
                            });
                        }
                    }
                    else if (op == "fx_status")
                    {
                        string text = msg.ContainsKey("text") && msg["text"] != null ? msg["text"].ToString() : "";
                        if (text.Length > 0)
                            window.Dispatcher.BeginInvoke((Action)delegate { SetStatus(text, 4000); });
                    }
                }
            }
        }
        catch { }
        finally
        {
            if (!closed)
            {
                window.Dispatcher.BeginInvoke((Action)delegate {
                    if (!closed) metrics.Text = "Соединение закрыто";
                });
            }
        }
    }

    void Cleanup()
    {
        if (closed) return;
        closed = true;
        lock (sendLock)
        {
            try
            {
                if (stream != null)
                {
                    byte[] stop = Encoding.UTF8.GetBytes("{\"op\":\"stop\"}\n");
                    stream.Write(stop, 0, stop.Length);
                    stream.Flush();
                }
            }
            catch { }
            try { if (stream != null) stream.Close(); } catch { }
            try { if (client != null) client.Close(); } catch { }
            stream = null;
            client = null;
        }
        onClosed();
    }
}
