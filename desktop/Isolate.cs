// Native Windows boundary for embedded tools. The broker never runs a tool
// with its own token. Every transition is checked before the first instruction.
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using P = System.IntPtr;

internal static class Isolate {
    static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;
    static readonly P Null = P.Zero;
    const string Kernel = "kernel32.dll";
    const int StartupUseStdHandles = 0x100;
    const int HandleList = 0x20002, SecurityCapabilities = 0x20009, JobList = 0x2000D,
        ChildProcessPolicy = 0x2000E;

    [StructLayout(LayoutKind.Sequential)]
    struct Startup {
        public int size;
        public P reserved, desktop, title;
        public uint x, y, width, height, columns, rows, fill, flags;
        public ushort show, pad;
        public P data, stdin, stdout, stderr, attributes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public P process, thread; public int pid, tid; }

    [DllImport("userenv.dll", CharSet=CharSet.Unicode)]
    static extern int DeriveAppContainerSidFromAppContainerName(string name, out P sid);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode)]
    static extern int CreateAppContainerProfile(string name, string displayName, string description, P caps, int count, out P sid);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode)]
    static extern int DeleteAppContainerProfile(string name);
    [DllImport("kernelbase.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool DeriveCapabilitySidsFromName(string name, out P groups, out int count, out P caps, out int num);
    [DllImport(Kernel, SetLastError=true)]
    static extern P CreateJobObjectW(P attrs, P name);
    [DllImport(Kernel, SetLastError=true)]
    static extern bool SetInformationJobObject(P job, int cls, byte[] data, uint length);
    [DllImport(Kernel)] static extern bool TerminateJobObject(P job, int code);
    [DllImport(Kernel, CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool DefineDosDeviceW(int flags, string name, string target);
    [DllImport(Kernel, CharSet=CharSet.Unicode, SetLastError=true)]
    static extern P CreateFileW(string name, uint access, int share, P attrs, int disposition, int flags, P template);
    [DllImport(Kernel, SetLastError=true)]
    static extern bool InitializeProcThreadAttributeList(P list, int count, uint flags, ref P bytes);
    [DllImport(Kernel, SetLastError=true)]
    static extern bool UpdateProcThreadAttribute(P list, int flags, P key, P value, P bytes, P old, P returned);
    [DllImport(Kernel, SetLastError=true, CharSet=CharSet.Unicode)]
    static extern bool CreateProcessW(string exe, StringBuilder command, P processAttrs, P threadAttrs,
        bool inherit, uint flags, P env, string cwd, ref Startup si, out ProcessInfo pi);
    [DllImport(Kernel, SetLastError=true)]
    static extern bool DuplicateHandle(P source, P input, P target, out P copy, int access, bool inherit, int flags);
    [DllImport(Kernel)] static extern P GetStdHandle(int stream);
    [DllImport(Kernel)] static extern bool CloseHandle(P handle);
    [DllImport(Kernel, SetLastError=true)] static extern uint ResumeThread(P thread);
    [DllImport(Kernel, SetLastError=true)] static extern int WaitForSingleObject(P process, uint ms);
    [DllImport(Kernel, SetLastError=true)] static extern bool GetExitCodeProcess(P process, out int code);
    [DllImport("advapi32.dll", SetLastError=true)]
    static extern bool OpenProcessToken(P process, uint rights, out P token);
    [DllImport("advapi32.dll", SetLastError=true)]
    static extern bool GetTokenInformation(P token, int kind, out int value, int size, out int bytes);

    static void Check(bool ok, string step) {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), step + " (" + Marshal.GetLastWin32Error() + ")");
    }
    // Broker lifetime is one child. Buffers backing process attributes and SIDs
    // must stay alive until CreateProcess returns and are released on broker exit.
    static P Allocate(int bytes) {
        var p = Marshal.AllocHGlobal(bytes);
        Marshal.Copy(new byte[bytes], 0, p, bytes);
        return p;
    }
    static P Number(int value) {
        var p = Allocate(4);
        Marshal.WriteInt32(p, value);
        return p;
    }
    static P Handles(params P[] handles) {
        var p = Allocate(handles.Length * P.Size);
        Marshal.Copy(handles, 0, p, handles.Length);
        return p;
    }
    static void Attribute(P list, int key, P value, int size) {
        Check(UpdateProcThreadAttribute(list, 0, (P)key, value, (P)size, Null, Null), "attribute " + key);
    }
    static P Inherit(P stream) {
        P child;
        Check(DuplicateHandle((P)(-1), stream, (P)(-1), out child, 0, true, 2), "standard stream");
        return child;
    }

    // One private named capability per shipped runtime. It grants only read
    // access to that tool tree and carries no built-in network or library rights.
    static P ReadCapability(string tool) {
        P groups, caps;
        int ng, nc;
        Check(DeriveCapabilitySidsFromName("corelatexEmbedded" + tool + "Read", out groups, out ng, out caps, out nc)
            && nc == 1, "tool capability");
        return Marshal.ReadIntPtr(caps);
    }

    static P RuntimeCapability(string tool) {
        P sid = ReadCapability(tool);
        Grant(Path.Combine(Root, tool), new SecurityIdentifier(sid), FileSystemRights.ReadAndExecute);
        return sid;
    }

    static void Grant(string path, SecurityIdentifier sid, FileSystemRights rights) {
        var dir = new DirectoryInfo(path);
        if (!dir.Exists || (dir.Attributes & FileAttributes.ReparsePoint) != 0)
            throw new IOException("不可用的隔离目录 " + path);
        var acl = dir.GetAccessControl(AccessControlSections.Access);
        const InheritanceFlags both = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
        foreach (FileSystemAccessRule ace in acl.GetAccessRules(true, false, typeof(SecurityIdentifier))) {
            if (ace.IdentityReference.Equals(sid) && ace.AccessControlType == AccessControlType.Allow &&
                (ace.FileSystemRights & rights) == rights && ace.InheritanceFlags == both) return;
        }
        acl.AddAccessRule(new FileSystemAccessRule(sid, rights, both, PropagationFlags.None, AccessControlType.Allow));
        dir.SetAccessControl(acl);
    }

    static void Quote(StringBuilder cmd, string arg) {
        if (cmd.Length > 0) cmd.Append(' ');
        cmd.Append('"');
        int n = 0;
        foreach (var ch in arg) {
            if (ch == '\\') { ++n; continue; }
            cmd.Append('\\', ch == '"' ? 2*n+1 : n).Append(ch);
            n = 0;
        }
        cmd.Append('\\', n*2).Append('"');
    }

    static int Main(string[] args) {
        try {
            if (args.Length == 1 && args[0] == "--prepare") {
                foreach (var component in new[] {"python", "tex", "poppler"})
                    if (Directory.Exists(Path.Combine(Root, component))) RuntimeCapability(component);
                return 0;
            }
            if (args.Length < 6 || P.Size != 8) throw new ArgumentException("Windows x64 required");
            string tool = args[0], scope = args[1], cwd = args[2], read = args[3], write = args[4], exe = args[5];
            bool prepareTex = tool == "--prepare-tex" && args.Length == 6;
            if (prepareTex) tool = "tex";
            bool python = tool == "python";
            if (!python && tool != "tex" && tool != "poppler") throw new ArgumentException("tool");
            var home = Environment.GetEnvironmentVariable("HOME");
            var name = "CoreLatex." + tool + "." + (python ? Guid.NewGuid().ToString("N") : scope);
            var capability = ReadCapability(tool);
            var embeddedTool = Path.Combine(Root, tool);
            if (exe.StartsWith(embeddedTool + @"\", StringComparison.OrdinalIgnoreCase)) {
                Grant(embeddedTool, new SecurityIdentifier(capability), FileSystemRights.ReadAndExecute);
            } else if (tool != "tex") {
                var tools = Environment.GetEnvironmentVariable("CORELATEX_TOOLS_DIR");
                if (String.IsNullOrEmpty(tools) || !Path.IsPathRooted(tools)) throw new IOException("缺少运行环境目录");
                var folder = Path.Combine(tools, tool);
                var bin = python ? folder : Path.Combine(folder, "Library", "bin");
                if (!String.Equals(Path.GetDirectoryName(Path.GetFullPath(exe)), bin, StringComparison.OrdinalIgnoreCase))
                    throw new IOException("未知工具目录");
                Grant(folder, new SecurityIdentifier(capability), FileSystemRights.ReadAndExecute);
            }
            using (var guard = new Mutex(false, @"Local\" + name)) {
                try { guard.WaitOne(); } catch (AbandonedMutexException) {}
                try {
                    P sid;
                    var created = CreateAppContainerProfile(name, "CoreLatex", "CoreLatex isolated tools", Null, 0, out sid);
                    if (!python && created == unchecked((int)0x800700b7))
                        Marshal.ThrowExceptionForHR(DeriveAppContainerSidFromAppContainerName(name, out sid));
                    else Marshal.ThrowExceptionForHR(created);
                    try {
                        var identity = new SecurityIdentifier(sid);
                        Grant(home, identity, FileSystemRights.Modify);
                        if (!python) {
                            if (read != "-" && read != write) Grant(read, identity, FileSystemRights.ReadAndExecute);
                            if (write != "-") Grant(write, identity, FileSystemRights.Modify);
                        }
                        var runtime = Path.GetFullPath(Path.Combine(home, @"..\.."));
                        var site = Environment.GetEnvironmentVariable("CORELATEX_PYTHON_SITE");
                        if (python && !String.IsNullOrEmpty(site)) {
                            var id = Directory.GetParent(site).Name;
                            long project;
                            if (!Int64.TryParse(id, out project) || project <= 0 || project.ToString() != id ||
                                !String.Equals(site, Path.Combine(runtime, "python", id, "site-packages"), StringComparison.OrdinalIgnoreCase))
                                throw new IOException("无效的脚本依赖目录");
                            var packagesSid = DataCapability(site);
                            Grant(site, new SecurityIdentifier(packagesSid), FileSystemRights.ReadAndExecute);
                            return Launch(cwd, exe, args, sid, capability, false, packagesSid);
                        }
                        if (tool != "tex") return Launch(cwd, exe, args, sid, capability, false);
                        // TeX Live enumerates every ancestor of its executable.
                        // Use a transient, non-drive alias to the TeX tree so
                        // the container never needs to list the user's profile.
                        string alias = "CoreLatex" + Guid.NewGuid().ToString("N");
                        string tree = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(exe), @"..\.."));
                        var edition = Path.GetFileName(tree);
                        var texData = DataCapability(Path.Combine(runtime, "texmf", edition));
                        var embedded = Path.Combine(Root, "tex");
                        if (String.Equals(embedded, tree, StringComparison.OrdinalIgnoreCase)) edition = "system";
                        else {
                            if ((edition != "2024" && edition != "2025" && edition != "2026") ||
                                !String.Equals(tree, Path.Combine(runtime, "texlive", edition), StringComparison.OrdinalIgnoreCase))
                                throw new IOException("未知 TeX 目录");
                            Grant(tree, new SecurityIdentifier(texData), FileSystemRights.ReadAndExecute);
                        }
                        if (edition == "2025") edition = "system";
                        var packages = Path.Combine(runtime, "texmf", edition);
                        if (Directory.Exists(packages)) Grant(packages, new SecurityIdentifier(texData), FileSystemRights.ReadAndExecute);
                        // Finish inherited ACL changes before the recorder's input boundary.
                        // The real launch rechecks the same grants under the same identity.
                        if (prepareTex) return 0;
                        string target = @"\??\" + tree;
                        Check(DefineDosDeviceW(9, alias, target), "TeX directory");
                        try {
                            var bin = @"\\.\" + alias + @"\bin\windows";
                            var leaf = Path.GetFileName(exe);
                            Environment.SetEnvironmentVariable("PATH", bin + ";" + Environment.GetEnvironmentVariable("PATH"));
                            args[5] = Path.Combine(bin, leaf);
                            return Launch(cwd, args[5], args, sid, capability, leaf == "xelatex.exe", texData);
                        } finally { DefineDosDeviceW(15, alias, target); }
                    } finally { DeleteAppContainerProfile(name); }
                } finally { guard.ReleaseMutex(); }
            }
        } catch (Exception error) {
            var msg = Encoding.UTF8.GetBytes("Windows AppContainer 启动失败，已停止任务。 " + error.Message + "\n");
            Console.OpenStandardError().Write(msg, 0, msg.Length);
            return 125;
        }
    }

    static P DataCapability(string path) {
        using (var sha = System.Security.Cryptography.SHA256.Create()) {
            var digest = sha.ComputeHash(Encoding.UTF8.GetBytes(path.ToUpperInvariant()));
            return ReadCapability("Data" + BitConverter.ToString(digest, 0, 16).Replace("-", ""));
        }
    }

    static int Launch(string cwd, string exe, string[] args, P sid, P capability, bool converter, P data = default(P)) {
        var command = new StringBuilder();
        for (int i=5; i<args.Length; i++) Quote(command, args[i]);
        P job = CreateJobObjectW(Null, Null);
        Check(job != Null, "job");
        try {
            // JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, x64. Child and broker
            // lifetime are coupled even if the owner cancels during launch.
            var limits = new byte[144];
            BitConverter.GetBytes(0x2000 | 0x8 | 0x200).CopyTo(limits, 16);
            BitConverter.GetBytes(converter ? 5 : 1).CopyTo(limits, 40);
            BitConverter.GetBytes(3L << 30).CopyTo(limits, 120);
            Check(SetInformationJobObject(job, 9, limits, (uint)limits.Length), "job limits");
            var si = new Startup { size = Marshal.SizeOf(typeof(Startup)), flags = StartupUseStdHandles,
                stdin = Inherit(CreateFileW("NUL", 0x80000000, 3, Null, 3, 0, Null)),
                stdout = Inherit(GetStdHandle(-11)), stderr = Inherit(GetStdHandle(-12)) };
            P bytes = Null;
            int count = converter ? 3 : 4;
            InitializeProcThreadAttributeList(Null, count, 0, ref bytes);
            si.attributes = Allocate(bytes.ToInt32());
            Check(InitializeProcThreadAttributeList(si.attributes, count, 0, ref bytes), "attributes");
            Attribute(si.attributes, JobList, Handles(job), P.Size);
            Attribute(si.attributes, HandleList, Handles(si.stdin, si.stdout, si.stderr), 3 * P.Size);
            if (!converter) Attribute(si.attributes, ChildProcessPolicy, Number(1), 4);
            P cap = Allocate(32);
            Marshal.WriteIntPtr(cap, capability);
            Marshal.WriteInt32(cap, 8, 4); // SE_GROUP_ENABLED
            if (data != Null) {
                Marshal.WriteIntPtr(cap, 16, data);
                Marshal.WriteInt32(cap, 24, 4);
            }
            P security = Allocate(24);
            Marshal.WriteIntPtr(security, sid);
            Marshal.WriteIntPtr(security, 8, cap);
            Marshal.WriteInt32(security, 16, data == Null ? 1 : 2);
            Attribute(si.attributes, SecurityCapabilities, security, 24);

            ProcessInfo child;
            // DETACHED_PROCESS avoids opening a console server from the
            // restricted token. All I/O is through explicit pipe handles.
            Check(CreateProcessW(exe, command, Null, Null, true, 0x0008000c, Null, cwd, ref si, out child), "AppContainer");
            P token;
            Check(OpenProcessToken(child.process, 8, out token), "child token");
            int isolated, used;
            Check(GetTokenInformation(token, 29, out isolated, 4, out used), "TokenIsAppContainer");
            if (isolated != 1) throw new InvalidOperationException("未检测到 Windows 隔离令牌");
            CloseHandle(token);
            // Only the broker sees the cancellation pipe. Its owner also
            // closes it on service shutdown, including unexpected exits.
            var cancel = new Thread(() => {
                try { Console.OpenStandardInput().ReadByte(); } catch (IOException) {}
                TerminateJobObject(job, 124);
            });
            cancel.IsBackground = true;
            cancel.Start();
            Check(ResumeThread(child.thread) != uint.MaxValue, "resume");
            CloseHandle(child.thread);
            Check(WaitForSingleObject(child.process, uint.MaxValue) == 0, "wait");
            int code;
            Check(GetExitCodeProcess(child.process, out code), "exit");
            CloseHandle(child.process);
            return code;
        } finally { CloseHandle(job); }
    }
}
