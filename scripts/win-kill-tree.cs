using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;

internal static class WinKillTree
{
    const uint TH32CS_SNAPPROCESS = 0x00000002;
    const uint PROCESS_TERMINATE = 0x0001;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct PROCESSENTRY32
    {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "Process32FirstW")]
    static extern bool Process32First(IntPtr snapshot, ref PROCESSENTRY32 entry);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "Process32NextW")]
    static extern bool Process32Next(IntPtr snapshot, ref PROCESSENTRY32 entry);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr process, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);

    static int Main(string[] args)
    {
        if (args.Length == 2 && args[0] == "serve") return Serve(args[1]);
        if (args.Length != 1) return 2;
        uint root;
        if (!uint.TryParse(args[0], out root) || root == 0) return 0;
        KillTree(root);
        return 0;
    }

    // 常駐：逾時當下不再重新建立行程。建立行程本身有時要超過一秒，
    // 2 秒逾時擋不住下一個 1.2 秒步驟。
    static int Serve(string pipeName)
    {
        var pipe = new NamedPipeServerStream(pipeName, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.None);
        pipe.WaitForConnection();
        var reader = new StreamReader(pipe);
        var writer = new StreamWriter(pipe);
        writer.AutoFlush = true;
        try
        {
            writer.WriteLine("ready");
            string line;
            while ((line = reader.ReadLine()) != null)
            {
                uint root;
                int killed = uint.TryParse(line, out root) && root != 0 ? KillTree(root) : 0;
                writer.WriteLine("ok " + killed);
            }
        }
        catch (IOException)
        {
            return 0;
        }
        return 0;
    }

    static int KillTree(uint root)
    {
        uint self = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
        int killed = 0;
        for (int round = 0; round < 2; round++)
        {
            var victims = new List<uint>();
            Collect(root, self, victims);
            victims.Reverse();
            foreach (uint pid in victims)
            {
                if (pid == 0 || pid == self) continue;
                IntPtr handle = OpenProcess(PROCESS_TERMINATE, false, pid);
                if (handle == IntPtr.Zero) continue;
                try
                {
                    if (TerminateProcess(handle, 1)) killed++;
                }
                finally { CloseHandle(handle); }
            }
        }
        return killed;
    }

    static void Collect(uint root, uint self, List<uint> into)
    {
        var children = new Dictionary<uint, List<uint>>();
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return;
        try
        {
            var entry = new PROCESSENTRY32();
            entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
            if (!Process32First(snap, ref entry)) return;
            do
            {
                List<uint> list;
                if (!children.TryGetValue(entry.th32ParentProcessID, out list))
                {
                    list = new List<uint>();
                    children[entry.th32ParentProcessID] = list;
                }
                list.Add(entry.th32ProcessID);
                entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
            }
            while (Process32Next(snap, ref entry));
        }
        finally
        {
            CloseHandle(snap);
        }
        var seen = new HashSet<uint>();
        var stack = new Stack<uint>();
        stack.Push(root);
        while (stack.Count > 0)
        {
            uint pid = stack.Pop();
            if (pid == 0 || pid == self || !seen.Add(pid)) continue;
            into.Add(pid);
            List<uint> kids;
            if (!children.TryGetValue(pid, out kids)) continue;
            foreach (uint kid in kids) stack.Push(kid);
        }
    }
}
