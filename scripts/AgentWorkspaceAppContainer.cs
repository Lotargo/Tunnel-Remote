using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

internal static class AgentWorkspaceAppContainer
{
    [StructLayout(LayoutKind.Sequential)] struct SidAndAttributes { public IntPtr Sid; public uint Attributes; }
    [StructLayout(LayoutKind.Sequential)] struct SecurityCapabilities { public IntPtr AppContainerSid, Capabilities; public uint Count, Reserved; }
    [StructLayout(LayoutKind.Sequential)] struct StartupInfo
    {
        public uint Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
        public ushort ShowWindow, ReservedSize;
        public IntPtr ReservedBytes, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)] struct StartupInfoEx { public StartupInfo Startup; public IntPtr Attributes; }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }
    [StructLayout(LayoutKind.Sequential)] struct JobBasicLimits
    {
        public long ProcessTime, JobTime; public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; }
    [StructLayout(LayoutKind.Sequential)] struct JobLimits
    {
        public JobBasicLimits Basic; public IoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("userenv.dll", CharSet=CharSet.Unicode)] static extern int CreateAppContainerProfile(string name, string display, string description, IntPtr capabilities, uint count, out IntPtr sid);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode)] static extern int DeleteAppContainerProfile(string name);
    [DllImport("advapi32.dll")] static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int id);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(string app, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string cwd, ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JobLimits limits, uint length);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    static void Check(bool success, string operation)
    {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error(), operation);
    }
    static string Quote(string value)
    {
        StringBuilder text = new StringBuilder("\"");
        int slashes = 0;
        foreach (char character in value)
        {
            if (character == '\\') { slashes++; continue; }
            text.Append('\\', character == '"' ? slashes * 2 + 1 : slashes);
            text.Append(character); slashes = 0;
        }
        text.Append('\\', slashes * 2).Append('"');
        return text.ToString();
    }
    static IntPtr Allocate<T>(T value)
    {
        IntPtr pointer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(T)));
        Marshal.StructureToPtr(value, pointer, false);
        return pointer;
    }
    static void AddAttribute(IntPtr list, int attribute, IntPtr value, int length)
    {
        Check(UpdateProcThreadAttribute(list, 0, (IntPtr)attribute, value, (IntPtr)length, IntPtr.Zero, IntPtr.Zero), "UpdateProcThreadAttribute");
    }

    static int Run(string profile, string root, string program, string[] arguments, bool isolate)
    {
        IntPtr sid = IntPtr.Zero, capability = IntPtr.Zero, capabilities = IntPtr.Zero, handles = IntPtr.Zero, list = IntPtr.Zero, job = IntPtr.Zero;
        ProcessInfo process = new ProcessInfo();
        GCHandle capabilityPin = new GCHandle();
        bool created = false, listReady = false;
        try
        {
            if (isolate)
            {
                int hr = CreateAppContainerProfile(profile, profile, "Temporary Tunnel Remote agent workspace", IntPtr.Zero, 0, out sid);
                Marshal.ThrowExceptionForHR(hr); created = true;
                var directory = new DirectoryInfo(root);
                DirectorySecurity security = directory.GetAccessControl();
                security.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(sid), FileSystemRights.Modify, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
                directory.SetAccessControl(security);
                var internet = new SecurityIdentifier("S-1-15-3-1");
                byte[] binarySid = new byte[internet.BinaryLength]; internet.GetBinaryForm(binarySid, 0);
                capabilityPin = GCHandle.Alloc(binarySid, GCHandleType.Pinned);
                capability = Allocate(new SidAndAttributes { Sid = capabilityPin.AddrOfPinnedObject(), Attributes = 4 });
                capabilities = Allocate(new SecurityCapabilities { AppContainerSid = sid, Capabilities = capability, Count = 1 });
            }
            IntPtr size = IntPtr.Zero;
            int attributeCount = isolate ? 2 : 1;
            InitializeProcThreadAttributeList(IntPtr.Zero, attributeCount, 0, ref size);
            list = Marshal.AllocHGlobal(size);
            Check(InitializeProcThreadAttributeList(list, attributeCount, 0, ref size), "InitializeProcThreadAttributeList"); listReady = true;
            if (isolate) AddAttribute(list, 0x00020009, capabilities, Marshal.SizeOf(typeof(SecurityCapabilities)));

            var startup = new StartupInfoEx();
            startup.Startup.Size = (uint)Marshal.SizeOf(typeof(StartupInfoEx));
            startup.Startup.Flags = 0x100;
            startup.Startup.Input = GetStdHandle(-10);
            startup.Startup.Output = GetStdHandle(-11);
            startup.Startup.Error = GetStdHandle(-12);
            IntPtr[] inherited = { startup.Startup.Input, startup.Startup.Output, startup.Startup.Error };
            foreach (IntPtr handle in inherited) Check(SetHandleInformation(handle, 1, 1), "SetHandleInformation");
            handles = Marshal.AllocHGlobal(IntPtr.Size * inherited.Length);
            Marshal.Copy(inherited, 0, handles, inherited.Length);
            AddAttribute(list, 0x00020002, handles, IntPtr.Size * inherited.Length);
            startup.Attributes = list;

            job = CreateJobObject(IntPtr.Zero, null); Check(job != IntPtr.Zero, "CreateJobObject");
            JobLimits limits = new JobLimits(); limits.Basic.Flags = 0x2000;
            Check(SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(JobLimits))), "SetInformationJobObject");
            var command = new StringBuilder(Quote(program));
            foreach (string argument in arguments) command.Append(' ').Append(Quote(argument));
            Check(CreateProcess(program, command, IntPtr.Zero, IntPtr.Zero, true, 0x00080000 | 0x08000000 | 4, IntPtr.Zero, root, ref startup, out process), "CreateProcess AppContainer");
            Check(AssignProcessToJobObject(job, process.Process), "AssignProcessToJobObject");
            Check(ResumeThread(process.Thread) != uint.MaxValue, "ResumeThread");
            WaitForSingleObject(process.Process, uint.MaxValue);
            uint exitCode; Check(GetExitCodeProcess(process.Process, out exitCode), "GetExitCodeProcess");
            return (int)exitCode;
        }
        finally
        {
            if (process.Process != IntPtr.Zero) { TerminateProcess(process.Process, 1); CloseHandle(process.Process); }
            if (process.Thread != IntPtr.Zero) CloseHandle(process.Thread);
            if (job != IntPtr.Zero) CloseHandle(job);
            if (listReady) DeleteProcThreadAttributeList(list);
            foreach (IntPtr pointer in new [] { list, capability, capabilities, handles }) if (pointer != IntPtr.Zero) Marshal.FreeHGlobal(pointer);
            if (capabilityPin.IsAllocated) capabilityPin.Free();
            if (sid != IntPtr.Zero) FreeSid(sid);
            if (created) DeleteAppContainerProfile(profile);
        }
    }
    static int Main(string[] args)
    {
        try
        {
            if (args.Length < 2 || !args[1].StartsWith("TunnelRemote.Lab.", StringComparison.Ordinal)) throw new ArgumentException("Expected temporary lab identity");
            if (args[0] == "delete" && args.Length == 2) { DeleteAppContainerProfile(args[1]); return 0; }
            if ((args[0] != "run" && args[0] != "inference-job" && args[0] != "agy-job") || args.Length < 4) throw new ArgumentException("Expected runtime launch arguments");
            string root = Path.GetFullPath(args[2]).TrimEnd(Path.DirectorySeparatorChar);
            string program = Path.GetFullPath(args[3]);
            if (!program.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) throw new ArgumentException("Program outside private root");
            string[] arguments = new string[args.Length - 4]; Array.Copy(args, 4, arguments, 0, arguments.Length);
            // AGY is a trusted installed program. A job controls its lifetime,
            // while its private CLI profile enforces the tool restrictions.
            if (args[0] == "agy-job") {
                if (!String.Equals(Path.GetFileName(program), "agy.exe", StringComparison.OrdinalIgnoreCase) ||
                    arguments.Length == 0 || arguments[0] != "acp") throw new ArgumentException("Expected AGY ACP");
                return Run(args[1], Directory.GetCurrentDirectory(), program, arguments, false);
            }
            return Run(args[1], root, program, arguments, args[0] == "run");
        }
        catch (Exception error) { Console.Error.WriteLine(error.Message); return 1; }
    }
}
