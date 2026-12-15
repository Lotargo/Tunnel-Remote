using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;

// Runs only in the owner's interactive Windows session, never in the SSH service.
internal static class ComputerHost
{
    class Settings
    {
        public string mode { get; set; }
        public int minutes { get; set; }
        public int[] pids { get; set; }
    }
    class Command
    {
        public string action { get; set; }
        public string revision { get; set; }
        public string text { get; set; }
        public string key { get; set; }
        public string button { get; set; }
        public int x { get; set; }
        public int y { get; set; }
        public int toX { get; set; }
        public int toY { get; set; }
        public int ticks { get; set; }
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Mouse { public int x, y, data; public uint flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)]
    struct Keyboard { public ushort code, scan; public uint flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Explicit)]
    struct Payload
    {
        [FieldOffset(0)] public Mouse mouse;
        [FieldOffset(0)] public Keyboard keyboard;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Input { public uint kind; public Payload data; }

    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr handle, int command);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr handle);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr handle, uint flags);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr handle, out int pid);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] events, int size);
    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder value, int length, out int needed);

    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly Dictionary<int, Process> apps = new Dictionary<int, Process>();
    static readonly Stopwatch duration = new Stopwatch();
    static TimeSpan limit;
    static volatile bool active;
    static bool interact;
    static string revision;
    static TimeSpan captured;
    static IntPtr foreground;
    static Rectangle bounds;
    static Size imageSize;
    static AutomationElement focus;
    static Dictionary<IntPtr, System.Windows.Rect> windows;

    static void Require(bool ok)
    {
        if (!ok) throw new InvalidOperationException("Desktop action unavailable");
    }

    static bool Interactive()
    {
        var handle = OpenInputDesktop(0, false, 1);
        if (handle == IntPtr.Zero) return false;
        try
        {
            int needed;
            var name = new StringBuilder(128);
            return GetUserObjectInformation(handle, 2, name, 256, out needed) &&
                name.ToString().Equals("Default", StringComparison.OrdinalIgnoreCase);
        }
        finally { CloseDesktop(handle); }
    }

    static bool Shared(IntPtr handle)
    {
        int id;
        Process app;
        return handle != IntPtr.Zero && GetWindowThreadProcessId(handle, out id) != 0 &&
            apps.TryGetValue(id, out app) && !app.HasExited;
    }

    static void Check()
    {
        Require(active && duration.Elapsed < limit && Interactive());
    }

    static object Screenshot()
    {
        revision = null;
        foreground = GetForegroundWindow();
        focus = null;
        if (Shared(foreground)) focus = AutomationElement.FocusedElement;
        windows = new Dictionary<IntPtr, System.Windows.Rect>();
        if (interact)
        {
            foreach (var app in apps.Values)
            {
                if (app.HasExited) continue;
                app.Refresh();
                var hwnd = app.MainWindowHandle;
                if (Shared(hwnd)) windows[hwnd] = AutomationElement.FromHandle(hwnd).Current.BoundingRectangle;
            }
            if (Shared(foreground)) windows[foreground] = AutomationElement.FromHandle(foreground).Current.BoundingRectangle;
        }
        bounds = Screen.PrimaryScreen.Bounds;
        Require(bounds.Width > 0 && bounds.Height > 0 && (long)bounds.Width * bounds.Height <= 36000000);
        var scale = Math.Min(1.0, Math.Min(1600.0 / bounds.Width, 1000.0 / bounds.Height));
        imageSize = new Size((int)(bounds.Width * scale), (int)(bounds.Height * scale));
        string png;
        using (var bitmap = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format24bppRgb))
        using (var stream = new MemoryStream())
        {
            using (var g = Graphics.FromImage(bitmap))
                g.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size, CopyPixelOperation.SourceCopy);
            using (var small = new Bitmap(bitmap, imageSize)) small.Save(stream, ImageFormat.Png);
            png = Convert.ToBase64String(stream.ToArray());
        }
        Check();
        Require(bounds == Screen.PrimaryScreen.Bounds && foreground == GetForegroundWindow());
        revision = Guid.NewGuid().ToString("N");
        captured = duration.Elapsed;
        return new { ok = true, revision, width = imageSize.Width, height = imageSize.Height,
            inputReady = Shared(foreground), png };
    }

    static Point Pixel(int x, int y)
    {
        Require(x >= 0 && y >= 0 && x < imageSize.Width && y < imageSize.Height);
        return new Point(bounds.X + (int)((x + 0.5) * bounds.Width / imageSize.Width),
            bounds.Y + (int)((y + 0.5) * bounds.Height / imageSize.Height));
    }

    static void ValidateWindow(IntPtr hwnd)
    {
        Require(Shared(hwnd) && windows.ContainsKey(hwnd) &&
            AutomationElement.FromHandle(hwnd).Current.BoundingRectangle == windows[hwnd]);
    }

    static IntPtr Target(Point at)
    {
        return GetAncestor(WindowFromPoint(at), 2);
    }

    static Input MouseEvent(uint flags, int data = 0)
    {
        var value = new Input();
        value.data.mouse.flags = flags;
        value.data.mouse.data = data;
        return value;
    }

    static Input Move(Point at)
    {
        var screen = SystemInformation.VirtualScreen;
        var value = MouseEvent(0x8000 | 0x4000 | 1);
        value.data.mouse.x = (int)(((at.X - screen.X) + 0.5) * 65536 / screen.Width);
        value.data.mouse.y = (int)(((at.Y - screen.Y) + 0.5) * 65536 / screen.Height);
        return value;
    }

    static void Pointer(Command command, List<Input> events)
    {
        var point = Pixel(command.x, command.y);
        var target = Target(point);
        ValidateWindow(target);
        events.Add(Move(point));
        switch (command.action)
        {
            case "move": break;
            case "scroll":
                Require(target == foreground && command.ticks >= -10 && command.ticks <= 10 && command.ticks != 0);
                events.Add(MouseEvent(0x0800, 120 * command.ticks));
                break;
            case "click":
                Require(command.button == "left" || command.button == "right" || command.button == "double");
                bool right = command.button == "right";
                for (int i = 0; i < (command.button == "double" ? 2 : 1); i++)
                {
                    events.Add(MouseEvent(right ? 8u : 2u));
                    events.Add(MouseEvent(right ? 16u : 4u));
                }
                break;
            case "drag":
                var end = Pixel(command.toX, command.toY);
                Require(target == foreground);
                events.Add(MouseEvent(2));
                for (int i = 1; i <= 24; i++)
                {
                    var p = new Point(point.X + (end.X - point.X) * i / 24, point.Y + (end.Y - point.Y) * i / 24);
                    Require(Target(p) == target);
                    events.Add(Move(p));
                }
                events.Add(MouseEvent(4));
                break;
            default: throw new InvalidOperationException();
        }
        Require(Target(point) == target);
    }

    static Input Key(int code, bool up, bool unicode = false)
    {
        var value = new Input { kind = 1 };
        if (unicode) value.data.keyboard.scan = (ushort)code;
        else value.data.keyboard.code = (ushort)code;
        bool extended = (code >= 33 && code <= 40) || code == 46;
        value.data.keyboard.flags = (up ? 2u : 0u) | (unicode ? 4u : extended ? 1u : 0u);
        return value;
    }

    static readonly Dictionary<string, int> keys = new Dictionary<string, int> {
        {"Enter", 13}, {"Tab", 9}, {"Shift+Tab", 9}, {"Escape", 27}, {"Backspace", 8},
        {"Delete", 46}, {"Space", 32}, {"Left", 37}, {"Right", 39}, {"Up", 38}, {"Down", 40},
        {"Home", 36}, {"End", 35}, {"PageUp", 33}, {"PageDown", 34},
        {"Ctrl+A", 65}, {"Ctrl+Z", 90}, {"Ctrl+Y", 89}
    };

    static void KeyboardInput(Command command, List<Input> events)
    {
        ValidateWindow(foreground);
        var now = AutomationElement.FocusedElement;
        int pid;
        GetWindowThreadProcessId(foreground, out pid);
        Require(focus != null && now != null && Automation.Compare(focus, now) &&
            now.Current.ProcessId == pid && !now.Current.IsPassword && now.Current.IsEnabled);
        if (command.action == "type")
        {
            Require(command.text.Length > 0 && command.text.Length <= 512 && !command.text.Any(Char.IsControl));
            foreach (char ch in command.text) {
                events.Add(Key(ch, false, true));
                events.Add(Key(ch, true, true));
            }
        }
        else
        {
            int code = keys[command.key];
            int modifier = command.key.StartsWith("Ctrl+") ? 17 : command.key == "Shift+Tab" ? 16 : 0;
            if (modifier != 0) events.Add(Key(modifier, false));
            events.Add(Key(code, false));
            events.Add(Key(code, true));
            if (modifier != 0) events.Add(Key(modifier, true));
        }
    }

    static object Execute(string line)
    {
        Check();
        var command = Json.Deserialize<Command>(Encoding.UTF8.GetString(Convert.FromBase64String(line)));
        if (command.action == "screenshot") return Screenshot();
        var token = revision;
        revision = null;
        if (!interact || token == null || token != command.revision ||
            (duration.Elapsed - captured).TotalSeconds > 45)
            return new { ok = false, reason = "revision" };
        var events = new List<Input>();
        if (command.action == "type" || command.action == "key") KeyboardInput(command, events);
        else Pointer(command, events);
        Check();
        Require(GetForegroundWindow() == foreground && Screen.PrimaryScreen.Bounds == bounds);
        foreach (int key in new[] { 1, 2, 4, 16, 17, 18, 91, 92 }) Require(GetAsyncKeyState(key) >= 0);
        Require(SendInput((uint)events.Count, events.ToArray(), Marshal.SizeOf(typeof(Input))) == events.Count);
        return new { ok = true };
    }

    internal static int Run(string json, string pipe)
    {
        var settings = Json.Deserialize<Settings>(json);
        int session = Process.GetCurrentProcess().SessionId;
        Require(session != 0 && Environment.UserInteractive && Interactive());
        Require(SetProcessDpiAwarenessContext(new IntPtr(-4)));
        interact = settings.mode == "interact";
        Require((interact || settings.mode == "view") && settings.minutes >= 1 && settings.minutes <= 60 &&
            settings.pids.Length <= 8 && (settings.pids.Length != 0) == interact);
        foreach (int pid in settings.pids)
        {
            var app = Process.GetProcessById(pid);
            Require(app.SessionId == session && app.MainWindowHandle != IntPtr.Zero && !app.HasExited);
            apps.Add(pid, app);
        }
        limit = TimeSpan.FromMinutes(settings.minutes);
        new Thread(() => { Console.ReadLine(); Environment.Exit(0); }) { IsBackground = true }.Start();
        var owner = new Thread(() => ShowConsent(pipe));
        owner.SetApartmentState(ApartmentState.STA);
        owner.Start();
        owner.Join();
        return 0;
    }

    static void ShowConsent(string pipe)
    {
        Application.EnableVisualStyles();
        var screen = Screen.PrimaryScreen.WorkingArea;
        var panel = new Form {
            Text = "Tunnel Remote / Computer Use", TopMost = true,
            StartPosition = FormStartPosition.Manual, FormBorderStyle = FormBorderStyle.FixedDialog,
            MaximizeBox = false, MinimizeBox = false, ClientSize = new Size(480, 320),
            BackColor = Color.White, Font = new Font("Segoe UI", 10)
        };
        panel.Location = new Point(screen.Left + (screen.Width - panel.Width) / 2, screen.Top + 35);
        var label = new Label { Dock = DockStyle.Fill, Padding = new Padding(12), AutoEllipsis = true };
        label.Text = "Агент увидит весь основной экран, включая уведомления." + Environment.NewLine +
            "Доступ на " + (int)limit.TotalMinutes + " мин. " +
            (interact ? "Ввод мышью и клавиатурой:" + Environment.NewLine +
                String.Join(Environment.NewLine, apps.Select(a => a.Value.ProcessName + "   PID " + a.Key)) :
                "Только просмотр.") + Environment.NewLine + "Для отмены закройте окно.";
        var button = new Button { Dock = DockStyle.Bottom, Height = 50,
            Text = interact ? "Разрешить показ экрана и управление" : "Разрешить показ экрана" };
        panel.Controls.Add(label);
        panel.Controls.Add(button);
        // The helper inherits a hidden console startup flag. The consent UI must
        // be explicitly visible and remain visible throughout a share.
        panel.Shown += delegate { ShowWindow(panel.Handle, 5); panel.Activate(); };
        var timer = new System.Windows.Forms.Timer { Interval = 300 };
        timer.Tick += delegate {
            if (!Interactive() || !IsWindowVisible(panel.Handle) || panel.WindowState == FormWindowState.Minimized ||
                (active && (duration.Elapsed >= limit ||
                (interact && apps.Values.All(app => app.HasExited))))) panel.Close();
        };
        panel.FormClosing += delegate { active = false; };
        button.Click += delegate {
            if (active) { panel.Close(); return; }
            duration.Start();
            active = true;
            label.Visible = false;
            panel.Text = interact ? "Tunnel Remote / Управление" : "Tunnel Remote / Просмотр";
            panel.ClientSize = new Size(270, 44);
            panel.Location = new Point(screen.Right - panel.Width - 8, screen.Top + 8);
            button.Dock = DockStyle.Fill;
            button.BackColor = Color.Firebrick;
            button.ForeColor = Color.White;
            button.Text = "Остановить показ экрана";
            new Thread(() => {
                try { WindowHost.Listen(pipe, Execute); }
                catch { Environment.Exit(1); }
            }) { IsBackground = true }.Start();
        };
        timer.Start();
        Application.Run(panel);
        active = false;
    }
}
