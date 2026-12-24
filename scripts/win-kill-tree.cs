using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;

internal static class WinKillTree
{
    const uint TH32CS_SNAPPROCESS = 0x00000002;
    const uint PROCESS_TERMINATE = 0x0001;
    const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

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

    struct Ident
    {
        public uint Pid;
        public long Creation;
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

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);

    static int Main(string[] args)
    {
        if (args.Length == 2 && args[0] == "serve") return Serve(args[1]);
        if (args.Length != 1) return 2;
        uint root;
        if (!uint.TryParse(args[0], out root) || root == 0) return 0;
        long creation;
        if (!TryCreation(root, out creation))
        {
            Console.Error.WriteLine("win-kill-tree skip pid=" + root + " reason=unbound");
            return 0;
        }
        Console.WriteLine(KillTree(root, creation));
        return 0;
    }

    // 常駐：逾時當下不再重新建立行程。建立行程本身有時要超過一秒。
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
                writer.WriteLine(Handle(line));
            }
        }
        catch (IOException)
        {
            return 0;
        }
        return 0;
    }

    static string Handle(string line)
    {
        if (line == null) return "ok 0 skip=1 reason=bad-request";
        string trimmed = line.Trim();
        if (trimmed.StartsWith("bind "))
        {
            uint pid;
            if (!uint.TryParse(trimmed.Substring(5).Trim(), out pid) || pid == 0) return "bound miss";
            long creation;
            if (!TryCreation(pid, out creation)) return "bound miss";
            return "bound " + creation.ToString();
        }
        if (trimmed.StartsWith("kill "))
        {
            string[] parts = trimmed.Split(new char[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
            uint pid;
            long creation;
            if (parts.Length < 3 || !uint.TryParse(parts[1], out pid) || !long.TryParse(parts[2], out creation))
            {
                return "ok 0 skip=1 reason=bad-request";
            }
            return KillTree(pid, creation);
        }
        return "ok 0 skip=1 reason=bad-request";
    }

    static string KillTree(uint root, long rootCreation)
    {
        long now;
        if (!TryCreation(root, out now) || now != rootCreation)
        {
            Console.Error.WriteLine("win-kill-tree skip pid=" + root + " reason=creation expected=" + rootCreation + " actual=" + now);
            return "ok 0 skip=1 reason=creation pid=" + root;
        }
        uint self = (uint)Process.GetCurrentProcess().Id;
        int killed = 0;
        int skipped = 0;
        var notes = new List<string>();
        for (int round = 0; round < 2; round++)
        {
            long again;
            if (!TryCreation(root, out again) || again != rootCreation)
            {
                skipped++;
                notes.Add(root + ":creation");
                Console.Error.WriteLine("win-kill-tree skip pid=" + root + " reason=creation");
                break;
            }
            var victims = new List<Ident>();
            Collect(root, rootCreation, self, victims);
            victims.Reverse();
            foreach (Ident victim in victims)
            {
                if (victim.Pid == 0 || victim.Pid == self) continue;
                string skip = KillIfSame(victim);
                if (skip == null) killed++;
                else
                {
                    skipped++;
                    notes.Add(victim.Pid + ":" + skip);
                    Console.Error.WriteLine("win-kill-tree skip pid=" + victim.Pid + " reason=" + skip);
                }
            }
        }
        string detail = notes.Count == 0 ? "" : " " + string.Join(",", notes.ToArray());
        return "ok " + killed + " skip=" + skipped + detail;
    }

    // 用收集當下打開到的建立時間當身分。殺之前再查一次，對不上就不殺。
    static string KillIfSame(Ident victim)
    {
        IntPtr handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, false, victim.Pid);
        if (handle == IntPtr.Zero) return "open";
        try
        {
            long creation;
            long exit;
            long kernel;
            long user;
            if (!GetProcessTimes(handle, out creation, out exit, out kernel, out user) || creation != victim.Creation)
            {
                return "creation";
            }
            if (!TerminateProcess(handle, 1)) return "terminate";
            return null;
        }
        finally
        {
            CloseHandle(handle);
        }
    }

    static void Collect(uint root, long rootCreation, uint self, List<Ident> into)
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
        var stack = new Stack<Ident>();
        var rootIdent = new Ident();
        rootIdent.Pid = root;
        rootIdent.Creation = rootCreation;
        stack.Push(rootIdent);
        while (stack.Count > 0)
        {
            Ident current = stack.Pop();
            if (current.Pid == 0 || current.Pid == self || !seen.Add(current.Pid)) continue;
            long live;
            if (!TryCreation(current.Pid, out live) || live != current.Creation) continue;
            into.Add(current);
            List<uint> kids;
            if (!children.TryGetValue(current.Pid, out kids)) continue;
            foreach (uint kid in kids)
            {
                long kidCreation;
                if (!TryCreation(kid, out kidCreation)) continue;
                // 子行程的建立時間早於這次綁到的父行程，代表父行程編號已被別人重用。
                if (kidCreation < current.Creation) continue;
                var child = new Ident();
                child.Pid = kid;
                child.Creation = kidCreation;
                stack.Push(child);
            }
        }
    }

    static bool TryCreation(uint pid, out long creation)
    {
        creation = 0;
        IntPtr handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (handle == IntPtr.Zero) return false;
        try
        {
            long exit;
            long kernel;
            long user;
            if (!GetProcessTimes(handle, out creation, out exit, out kernel, out user)) return false;
            return creation != 0;
        }
        finally
        {
            CloseHandle(handle);
        }
    }
}
