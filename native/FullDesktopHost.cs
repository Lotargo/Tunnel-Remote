using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

// Unrestricted full-desktop helper for attended "Full PC Access" sessions.
// Runs in the host's interactive Windows session and exits when parent stdin closes.
internal static class FullDesktopHost
{
    class Command
    {
        public string action { get; set; }
        public string format { get; set; }
        public int quality { get; set; }
        public int maxWidth { get; set; }
        public int maxHeight { get; set; }
        public int refWidth { get; set; }
        public int refHeight { get; set; }
        public string text { get; set; }
        public string key { get; set; }
        public string button { get; set; }
        public int x { get; set; }
        public int y { get; set; }
        public int toX { get; set; }
        public int toY { get; set; }
        public int ticks { get; set; }
        public bool horizontal { get; set; }
        public int vk { get; set; }
        public bool extended { get; set; }
        public string[] paths { get; set; }
        public bool cut { get; set; }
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
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] events, int size);
    [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();

    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
    static readonly ImageCodecInfo JpegCodec = ImageCodecInfo.GetImageEncoders()
        .FirstOrDefault(c => c.FormatID == ImageFormat.Jpeg.Guid);
    static Size lastImageSize;
    static uint lastClipSeq = GetClipboardSequenceNumber();

    static Point MapPoint(int x, int y, int refW, int refH)
    {
        var bounds = Screen.PrimaryScreen.Bounds;
        int w = refW > 0 ? refW : (lastImageSize.Width > 0 ? lastImageSize.Width : bounds.Width);
        int h = refH > 0 ? refH : (lastImageSize.Height > 0 ? lastImageSize.Height : bounds.Height);
        int clampedX = Math.Max(0, Math.Min(w - 1, x));
        int clampedY = Math.Max(0, Math.Min(h - 1, y));
        return new Point(
            bounds.X + (int)((clampedX + 0.5) * bounds.Width / w),
            bounds.Y + (int)((clampedY + 0.5) * bounds.Height / h));
    }

    static Input MouseEvent(uint flags, int data = 0)
    {
        var value = new Input { kind = 0 };
        value.data.mouse.flags = flags;
        value.data.mouse.data = data;
        return value;
    }

    static Input MoveEvent(Point at)
    {
        var screen = SystemInformation.VirtualScreen;
        var value = MouseEvent(0x8000 | 0x4000 | 1);
        value.data.mouse.x = (int)(((at.X - screen.X) + 0.5) * 65536 / Math.Max(1, screen.Width));
        value.data.mouse.y = (int)(((at.Y - screen.Y) + 0.5) * 65536 / Math.Max(1, screen.Height));
        return value;
    }

    static bool IsExtendedKey(int vk)
    {
        return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E ||
            vk == 0x5B || vk == 0x5C || vk == 0x5D || vk == 0xA3 || vk == 0xA5 || vk == 0x6F;
    }

    static Input KeyEvent(int code, bool up, bool unicode = false, bool forceExtended = false)
    {
        var value = new Input { kind = 1 };
        if (unicode) value.data.keyboard.scan = (ushort)code;
        else value.data.keyboard.code = (ushort)code;
        bool extended = !unicode && (forceExtended || IsExtendedKey(code));
        value.data.keyboard.flags = (up ? 2u : 0u) | (unicode ? 4u : extended ? 1u : 0u);
        return value;
    }

    static void Dispatch(List<Input> events)
    {
        if (events.Count == 0) return;
        SendInput((uint)events.Count, events.ToArray(), Marshal.SizeOf(typeof(Input)));
    }

    static object Screenshot(Command command)
    {
        var bounds = Screen.PrimaryScreen.Bounds;
        int maxW = command.maxWidth > 0 ? Math.Min(command.maxWidth, 3840) : 1600;
        int maxH = command.maxHeight > 0 ? Math.Min(command.maxHeight, 2160) : 1000;
        double scale = Math.Min(1.0, Math.Min((double)maxW / bounds.Width, (double)maxH / bounds.Height));
        var size = new Size(Math.Max(1, (int)Math.Round(bounds.Width * scale)),
            Math.Max(1, (int)Math.Round(bounds.Height * scale)));
        lastImageSize = size;
        bool jpeg = String.Equals(command.format, "jpeg", StringComparison.OrdinalIgnoreCase);
        long quality = command.quality > 0 ? Math.Max(10, Math.Min(95, command.quality)) : 65;

        string data;
        using (var bitmap = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format24bppRgb))
        using (var stream = new MemoryStream())
        {
            using (var g = Graphics.FromImage(bitmap))
                g.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size, CopyPixelOperation.SourceCopy);

            Bitmap target = bitmap;
            Bitmap resized = null;
            if (size.Width != bounds.Width || size.Height != bounds.Height)
            {
                resized = new Bitmap(size.Width, size.Height, PixelFormat.Format24bppRgb);
                using (var g = Graphics.FromImage(resized))
                {
                    g.InterpolationMode = jpeg ? InterpolationMode.Bilinear : InterpolationMode.HighQualityBicubic;
                    g.DrawImage(bitmap, 0, 0, size.Width, size.Height);
                }
                target = resized;
            }
            try
            {
                if (jpeg && JpegCodec != null)
                {
                    using (var enc = new EncoderParameters(1))
                    {
                        enc.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
                        target.Save(stream, JpegCodec, enc);
                    }
                }
                else
                {
                    target.Save(stream, ImageFormat.Png);
                }
            }
            finally
            {
                if (resized != null) resized.Dispose();
            }
            data = Convert.ToBase64String(stream.ToArray());
        }

        uint seq = GetClipboardSequenceNumber();
        bool clipChanged = seq != lastClipSeq;
        return new
        {
            ok = true,
            width = size.Width,
            height = size.Height,
            screenWidth = bounds.Width,
            screenHeight = bounds.Height,
            format = jpeg ? "jpeg" : "png",
            clipChanged,
            data
        };
    }

    static uint ButtonDown(string button)
    {
        if (button == "right") return 0x0008;
        if (button == "middle") return 0x0020;
        return 0x0002;
    }

    static uint ButtonUp(string button)
    {
        if (button == "right") return 0x0010;
        if (button == "middle") return 0x0040;
        return 0x0004;
    }

    static readonly Dictionary<string, int> KeyMap = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase)
    {
        {"ctrl", 0x11}, {"control", 0x11}, {"lctrl", 0xA2}, {"rctrl", 0xA3},
        {"shift", 0x10}, {"lshift", 0xA0}, {"rshift", 0xA1},
        {"alt", 0x12}, {"lalt", 0xA4}, {"ralt", 0xA5},
        {"win", 0x5B}, {"meta", 0x5B}, {"super", 0x5B}, {"lwin", 0x5B}, {"rwin", 0x5C},
        {"enter", 0x0D}, {"return", 0x0D}, {"tab", 0x09}, {"esc", 0x1B}, {"escape", 0x1B},
        {"backspace", 0x08}, {"bs", 0x08}, {"delete", 0x2E}, {"del", 0x2E}, {"insert", 0x2D}, {"ins", 0x2D},
        {"space", 0x20}, {"left", 0x25}, {"up", 0x26}, {"right", 0x27}, {"down", 0x28},
        {"home", 0x24}, {"end", 0x23}, {"pageup", 0x21}, {"pgup", 0x21}, {"pagedown", 0x22}, {"pgdn", 0x22},
        {"printscreen", 0x2C}, {"prtsc", 0x2C}, {"pause", 0x13}, {"capslock", 0x14}, {"numlock", 0x90},
        {"f1", 0x70}, {"f2", 0x71}, {"f3", 0x72}, {"f4", 0x73}, {"f5", 0x74}, {"f6", 0x75},
        {"f7", 0x76}, {"f8", 0x77}, {"f9", 0x78}, {"f10", 0x79}, {"f11", 0x7A}, {"f12", 0x7B},
        {"minus", 0xBD}, {"equal", 0xBB}, {"plus", 0xBB}, {"comma", 0xBC}, {"period", 0xBE},
        {"slash", 0xBF}, {"backslash", 0xDC}, {"semicolon", 0xBA}, {"quote", 0xDE}, {"grave", 0xC0},
        {"lbracket", 0xDB}, {"rbracket", 0xDD}, {"apps", 0x5D}, {"menu", 0x5D}
    };

    static int ResolveKey(string token)
    {
        int vk;
        if (KeyMap.TryGetValue(token, out vk)) return vk;
        if (token.Length == 1)
        {
            char c = Char.ToUpperInvariant(token[0]);
            if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return (int)c;
        }
        throw new InvalidOperationException("Unknown key: " + token);
    }

    static T RunSta<T>(Func<T> work)
    {
        T result = default(T);
        Exception error = null;
        var thread = new Thread(() =>
        {
            try { result = work(); }
            catch (Exception ex) { error = ex; }
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        thread.Join(5000);
        if (error != null) throw error;
        return result;
    }

    static object Execute(string line)
    {
        try { return ExecuteInner(line); }
        catch (Exception ex) { return new { ok = false, error = ex.GetType().Name + ": " + ex.Message }; }
    }

    static object ExecuteInner(string line)
    {
        var command = Json.Deserialize<Command>(Encoding.UTF8.GetString(Convert.FromBase64String(line)));
        if (command == null || String.IsNullOrEmpty(command.action))
            throw new InvalidOperationException("Missing action");

        switch (command.action)
        {
            case "screenshot":
                return Screenshot(command);

            case "move":
            {
                var pt = MapPoint(command.x, command.y, command.refWidth, command.refHeight);
                Dispatch(new List<Input> { MoveEvent(pt) });
                return new { ok = true };
            }

            case "click":
            {
                var pt = MapPoint(command.x, command.y, command.refWidth, command.refHeight);
                var events = new List<Input> { MoveEvent(pt) };
                string btn = command.button ?? "left";
                bool dbl = btn == "double";
                string actual = dbl ? "left" : btn;
                uint down = ButtonDown(actual), up = ButtonUp(actual);
                for (int i = 0; i < (dbl ? 2 : 1); i++)
                {
                    events.Add(MouseEvent(down));
                    events.Add(MouseEvent(up));
                }
                Dispatch(events);
                return new { ok = true };
            }

            case "mousedown":
            {
                var pt = MapPoint(command.x, command.y, command.refWidth, command.refHeight);
                Dispatch(new List<Input> { MoveEvent(pt), MouseEvent(ButtonDown(command.button ?? "left")) });
                return new { ok = true };
            }

            case "mouseup":
            {
                var pt = MapPoint(command.x, command.y, command.refWidth, command.refHeight);
                Dispatch(new List<Input> { MoveEvent(pt), MouseEvent(ButtonUp(command.button ?? "left")) });
                return new { ok = true };
            }

            case "scroll":
            {
                var pt = MapPoint(command.x, command.y, command.refWidth, command.refHeight);
                uint flag = command.horizontal ? 0x1000u : 0x0800u;
                Dispatch(new List<Input> { MoveEvent(pt), MouseEvent(flag, 120 * command.ticks) });
                return new { ok = true };
            }

            case "drag":
            {
                var start = MapPoint(command.x, command.y, command.refWidth, command.refHeight);
                var end = MapPoint(command.toX, command.toY, command.refWidth, command.refHeight);
                string btn = command.button ?? "left";
                var events = new List<Input> { MoveEvent(start), MouseEvent(ButtonDown(btn)) };
                for (int i = 1; i <= 20; i++)
                {
                    var p = new Point(start.X + (end.X - start.X) * i / 20, start.Y + (end.Y - start.Y) * i / 20);
                    events.Add(MoveEvent(p));
                }
                events.Add(MouseEvent(ButtonUp(btn)));
                Dispatch(events);
                return new { ok = true };
            }

            case "type":
            {
                string text = command.text ?? "";
                var events = new List<Input>();
                for (int i = 0; i < text.Length; i++)
                {
                    char ch = text[i];
                    if (ch == '\r')
                    {
                        if (i + 1 < text.Length && text[i + 1] == '\n') i++;
                        events.Add(KeyEvent(0x0D, false));
                        events.Add(KeyEvent(0x0D, true));
                    }
                    else if (ch == '\n')
                    {
                        events.Add(KeyEvent(0x0D, false));
                        events.Add(KeyEvent(0x0D, true));
                    }
                    else if (ch == '\t')
                    {
                        events.Add(KeyEvent(0x09, false));
                        events.Add(KeyEvent(0x09, true));
                    }
                    else
                    {
                        events.Add(KeyEvent(ch, false, true));
                        events.Add(KeyEvent(ch, true, true));
                    }
                }
                Dispatch(events);
                return new { ok = true };
            }

            case "key":
            {
                string raw = (command.key ?? "").Trim();
                if (raw.Length == 0) throw new InvalidOperationException("Empty key");
                var parts = raw.Split(new[] { '+' }, StringSplitOptions.RemoveEmptyEntries);
                var codes = parts.Select(p => ResolveKey(p.Trim())).ToArray();
                var events = new List<Input>();
                for (int i = 0; i < codes.Length; i++) events.Add(KeyEvent(codes[i], false));
                for (int i = codes.Length - 1; i >= 0; i--) events.Add(KeyEvent(codes[i], true));
                Dispatch(events);
                return new { ok = true };
            }

            case "keydown":
            {
                if (command.vk <= 0 || command.vk > 255) throw new InvalidOperationException("Invalid vk");
                Dispatch(new List<Input> { KeyEvent(command.vk, false, false, command.extended) });
                return new { ok = true };
            }

            case "keyup":
            {
                if (command.vk <= 0 || command.vk > 255) throw new InvalidOperationException("Invalid vk");
                Dispatch(new List<Input> { KeyEvent(command.vk, true, false, command.extended) });
                return new { ok = true };
            }

            case "clipboard_get":
            {
                lastClipSeq = GetClipboardSequenceNumber();
                return RunSta<object>(() =>
                {
                    for (int i = 0; i < 5; i++)
                    {
                        try
                        {
                            if (Clipboard.ContainsFileDropList())
                            {
                                var files = Clipboard.GetFileDropList();
                                var list = new List<string>(files.Count);
                                foreach (string f in files) if (!String.IsNullOrEmpty(f)) list.Add(f);
                                bool isCut = false;
                                var effect = Clipboard.GetData("Preferred DropEffect") as MemoryStream;
                                if (effect != null && effect.Length >= 1)
                                {
                                    byte[] bytes = effect.ToArray();
                                    isCut = (bytes[0] & 2) != 0;
                                }
                                lastClipSeq = GetClipboardSequenceNumber();
                                return new { ok = true, kind = "files", paths = list.ToArray(), cut = isCut };
                            }
                            string text = Clipboard.ContainsText() ? Clipboard.GetText(TextDataFormat.UnicodeText) : "";
                            lastClipSeq = GetClipboardSequenceNumber();
                            return new { ok = true, kind = "text", text };
                        }
                        catch { Thread.Sleep(40); }
                    }
                    return new { ok = true, kind = "text", text = "" };
                });
            }

            case "clipboard_set":
            {
                string text = command.text ?? "";
                RunSta(() =>
                {
                    if (text.Length == 0) Clipboard.Clear();
                    else Clipboard.SetDataObject(text, true, 5, 50);
                    lastClipSeq = GetClipboardSequenceNumber();
                    return true;
                });
                return new { ok = true };
            }

            case "clipboard_set_files":
            {
                var paths = command.paths ?? new string[0];
                bool isCut = command.cut;
                RunSta(() =>
                {
                    var sc = new System.Collections.Specialized.StringCollection();
                    foreach (string p in paths) if (!String.IsNullOrEmpty(p)) sc.Add(p);
                    var data = new DataObject();
                    data.SetFileDropList(sc);
                    byte effect = (byte)(isCut ? 2 : 1);
                    data.SetData("Preferred DropEffect", new MemoryStream(new byte[] { effect, 0, 0, 0 }));
                    Clipboard.SetDataObject(data, true, 5, 50);
                    lastClipSeq = GetClipboardSequenceNumber();
                    return true;
                });
                return new { ok = true };
            }

            default:
                throw new InvalidOperationException("Unknown action: " + command.action);
        }
    }

    internal static int Run(string pipe)
    {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
        new Thread(() => { Console.ReadLine(); Environment.Exit(0); }) { IsBackground = true }.Start();
        WindowHost.Listen(pipe, Execute);
        return 0;
    }
}
