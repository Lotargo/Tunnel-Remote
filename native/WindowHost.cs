using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

// Runs in the owner's interactive session. The SSH process never receives a window handle.
internal static class WindowHost
{
    public class Rule { public string id { get; set; } public string action { get; set; } }
    public class Policy
    {
        public string executable { get; set; }
        public string mode { get; set; }
        public Rule[] controls { get; set; }
    }
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 9 * 1024 * 1024 };
    static Process target;
    static IntPtr handle;
    static Policy policy;
    static string revision, previous;

    static bool Alive()
    {
        lock (target)
        {
            target.Refresh();
            return !target.HasExited && target.MainWindowHandle == handle;
        }
    }

    static AutomationElement Root()
    {
        if (!Alive()) throw new InvalidOperationException();
        var root = AutomationElement.FromHandle(handle);
        if (root.Current.ProcessId != target.Id || root.Current.IsOffscreen || !root.Current.IsEnabled)
            throw new InvalidOperationException();
        return root;
    }

    static object Inspect(AutomationElement root, Rule rule, out AutomationElement element, out string digest)
    {
        element = null;
        digest = null;
        var found = root.FindAll(TreeScope.Descendants,
            new PropertyCondition(AutomationElement.AutomationIdProperty, rule.id));
        if (found.Count != 1) return null;
        var item = found[0];
        var info = item.Current;
        if (info.ProcessId != target.Id || info.IsPassword || info.IsOffscreen) return null;
        var type = info.ControlType;
        if (type != ControlType.Text && type != ControlType.Button && type != ControlType.Edit) return null;
        if (rule.action == "fill" && type != ControlType.Edit) return null;
        if (rule.action == "invoke" && type != ControlType.Button) return null;
        string text = type == ControlType.Edit
            ? ((ValuePattern)item.GetCurrentPattern(ValuePattern.Pattern)).Current.Value : info.Name;
        // Changes beyond the preview limit must also invalidate the snapshot.
        using (var sha = System.Security.Cryptography.SHA256.Create())
            digest = Convert.ToBase64String(sha.ComputeHash(Utf8.GetBytes(text)));
        int length = Math.Min(text.Length, 1024);
        if (length > 0 && Char.IsHighSurrogate(text[length - 1])) length--;
        element = item;
        return new {
            id = rule.id, action = rule.action, enabled = info.IsEnabled,
            text = text.Substring(0, length), truncated = text.Length > length
        };
    }

    static string Capture(string[] parts, out object[] rows, out AutomationElement selected)
    {
        var root = Root();
        rows = new object[policy.controls.Length];
        var identity = new int[rows.Length][];
        var digests = new string[rows.Length];
        selected = null;
        for (int i = 0; i < rows.Length; i++)
        {
            AutomationElement item;
            Rule rule = policy.controls[i];
            rows[i] = Inspect(root, rule, out item, out digests[i]);
            if (item == null) continue;
            identity[i] = item.GetRuntimeId();
            if (parts.Length >= 3 && rule.id == parts[1] && rule.action == parts[0]) selected = item;
        }
        return Json.Serialize(new { rows, identity, digests });
    }

    static object Execute(string line)
    {
        var parts = line.Split(' ');
        bool snapshot = line == "snapshot";
        if (!snapshot && (policy.mode != "interact" || parts.Length < 3 || parts[2] != revision))
            return new { ok = false, reason = "revision" };
        revision = null;
        object[] rows;
        AutomationElement selected;
        string state = Capture(parts, out rows, out selected);
        if (snapshot)
        {
            // UIA providers may update individual controls at different times. Issue an
            // actionable revision only after two consecutive reads agree. Never retry a write.
            if (policy.mode == "interact")
            {
                for (int attempt = 0; attempt < 3; attempt++)
                {
                    Thread.Sleep(40);
                    string next = Capture(parts, out rows, out selected);
                    if (state == next) break;
                    if (attempt == 2) return new { ok = false, reason = "changed" };
                    state = next;
                }
            }
            previous = state;
            revision = Guid.NewGuid().ToString("N");
            return new { ok = true, revision, controls = rows.Where(x => x != null).ToArray() };
        }
        if (state != previous) return new { ok = false, reason = "changed" };
        if (selected == null || !Alive() || !selected.Current.IsEnabled ||
            selected.Current.IsPassword || selected.Current.IsOffscreen)
            return new { ok = false, reason = "unavailable" };
        if (parts[0] == "invoke" && parts.Length == 3)
        {
            ((InvokePattern)selected.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
        }
        else if (parts[0] == "fill" && parts.Length == 4)
        {
            var value = Utf8.GetString(Convert.FromBase64String(parts[3]));
            if (value.Length > 1024 || value.Any(Char.IsControl)) throw new InvalidOperationException();
            var field = (ValuePattern)selected.GetCurrentPattern(ValuePattern.Pattern);
            if (field.Current.IsReadOnly) throw new InvalidOperationException();
            field.SetValue(value);
        }
        else throw new InvalidOperationException();
        return new { ok = true };
    }

    static void Serve(NamedPipeServerStream pipe, Func<string, object> execute)
    {
        while (true)
        {
            pipe.WaitForConnection();
            try
            {
                var line = new StringBuilder();
                int c;
                while ((c = pipe.ReadByte()) != '\n')
                {
                    if (c < 32 || c > 126 || line.Length >= 262144) throw new IOException();
                    line.Append((char)c);
                }
                string result;
                try { result = Json.Serialize(execute(line.ToString())); }
                catch (Exception) { result = "{\"ok\":false}"; }
                var bytes = Utf8.GetBytes(result + "\n");
                pipe.Write(bytes, 0, bytes.Length);
                pipe.WaitForPipeDrain();
            }
            catch (IOException) { }
            finally { pipe.Disconnect(); }
        }
    }

    [MTAThread]
    static int Main(string[] args)
    {
        try
        {
            Console.InputEncoding = Utf8;
            Console.OutputEncoding = Utf8;
            if (args[0] == "desktop") return ComputerHost.Run(Console.ReadLine(), args[1]);
            if (args[0] == "full-desktop") return FullDesktopHost.Run(args[1]);
            policy = Json.Deserialize<Policy>(Console.ReadLine());
            target = Process.GetProcessById(Int32.Parse(args[0]));
            var session = Process.GetCurrentProcess().SessionId;
            if (session == 0 || !Environment.UserInteractive || target.SessionId != session)
                throw new InvalidOperationException("Run share-window in the interactive session of the app.");
            if (!String.Equals(target.MainModule.FileName, policy.executable, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("The selected process does not match the configured executable.");
            handle = target.MainWindowHandle;
            if (handle == IntPtr.Zero) throw new InvalidOperationException("A visible main window is required.");
            // Exit on loss of the parent or original window, even while waiting for a client.
            new Thread(() => { Console.ReadLine(); Environment.Exit(0); }) { IsBackground = true }.Start();
            new Thread(() => {
                try { while (Alive()) Thread.Sleep(250); } catch (Exception) { }
                Environment.Exit(0);
            }) { IsBackground = true }.Start();

            Root();
            Listen(args[1], Execute);
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("Window host: " + error.Message);
            return 1;
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    struct SecurityAttributes
    {
        public int length;
        public IntPtr descriptor;
        public int inherit;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafePipeHandle CreateNamedPipe(string path, uint openMode, uint pipeMode, uint instances,
        uint outputSize, uint inputSize, uint timeout, ref SecurityAttributes security);

    static SafePipeHandle LocalPipe(string name)
    {
        // A local OpenSSH child can have a network logon token. Enforce locality
        // on the pipe itself, in addition to the owner's exclusive SID grant.
        const uint Duplex = 3, FirstInstance = 0x80000, RejectRemoteClients = 8;
        var acl = new PipeSecurity();
        acl.SetAccessRuleProtection(true, false);
        acl.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User,
            PipeAccessRights.FullControl, AccessControlType.Allow));
        var bytes = GCHandle.Alloc(acl.GetSecurityDescriptorBinaryForm(), GCHandleType.Pinned);
        try
        {
            var security = new SecurityAttributes {
                length = Marshal.SizeOf(typeof(SecurityAttributes)), descriptor = bytes.AddrOfPinnedObject()
            };
            var handle = CreateNamedPipe(@"\\.\pipe\" + name, Duplex | FirstInstance,
                RejectRemoteClients, 1, 8192, 8192, 0, ref security);
            if (handle.IsInvalid) throw new IOException("Cannot create the local owner pipe.");
            return handle;
        }
        finally { bytes.Free(); }
    }

    internal static void Listen(string name, Func<string, object> execute)
    {
        using (var handle = LocalPipe(name))
        using (var pipe = new NamedPipeServerStream(PipeDirection.InOut, false, false, handle))
        {
            Console.WriteLine("READY");
            Serve(pipe, execute);
        }
    }
}
