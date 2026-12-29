using Microsoft.Win32;
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

// Runs from NSIS's private directory, never from a tree being replaced.
// Only the light package belongs to this transaction. In particular, keep
// runtime/tex, runtime/python, runtime/poppler and the entire user profile.
internal static class Install {
    static readonly string Work = AppDomain.CurrentDomain.BaseDirectory;
    const string NodeDir = @"runtime\node";
    const string NodeExe = NodeDir + @"\node.exe";
    const string DatabaseModule = @"server\node_modules\better-sqlite3\build\Release\better_sqlite3.node";
    static readonly string[] Items = {
        "server", "web", NodeDir, @"runtime\CoreLatex.Isolate.exe",
        "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll",
        "WebView2Loader.dll", "WebView2-LICENSE.txt", "ThirdPartyNotices.txt",
        "Windows-使用说明.txt", "CoreLatex.exe"
    };
    static readonly Stack<Action> Undo = new Stack<Action>();
    static string install, profile, scratch;
    static bool rollbackFailed;
    static string phase = "读取安装目录";
    static int error = 5;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateDirectory(string path, IntPtr security);

    static void Log(string message) {
        try {
            File.AppendAllText(Path.Combine(Path.GetTempPath(), "CoreLatex-Setup.log"),
                DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + message + Environment.NewLine, Encoding.Unicode);
        } catch { /* A full TEMP volume must not prevent rollback. */ }
    }

    static void Step(int code, string text) {
        error = code;
        phase = text;
        Log(text);
    }

    static void Location(string action) {
        if (Locations.Main(new[] {action}) != 0)
            throw new IOException(File.ReadAllText(Path.Combine(Work, "reason.txt"), Encoding.Unicode));
    }

    // Keep even the longest server/node_modules path within MAX_PATH when
    // the chosen install path is 101 characters. ".xyz\s" is as long as
    // "server". CreateDirectory must fail if the candidate already exists.
    static string CreateScratch() {
        for (int i = 0; i < 16; ++i) {
            var path = Path.Combine(install, "." + Path.GetRandomFileName().Substring(0, 3));
            if (CreateDirectory(path, IntPtr.Zero)) return path;
            int code = Marshal.GetLastWin32Error();
            if (code != 183) throw new Win32Exception(code, "无法创建临时目录 " + path);
        }
        throw new IOException("无法创建独立的安装临时目录。");
    }

    static string Staged(string item, bool backup) {
        if (item == "server" || item.StartsWith(@"server\", StringComparison.Ordinal))
            return Path.Combine(scratch, (backup ? "b" : "s") + item.Substring(6));
        return Path.Combine(scratch, backup ? "old" : "new", item);
    }

    static void Extract() {
        var buffer = new byte[65536];
        using (var input = File.OpenRead(Path.Combine(Work, "CoreLatex.zip")))
        using (var zip = new ZipArchive(input, ZipArchiveMode.Read, false, Encoding.UTF8)) {
            foreach (var entry in zip.Entries) {
                var item = entry.FullName.Replace('/', '\\').TrimEnd('\\');
                if (item == "runtime" && entry.Name == "") continue;
                if (Array.IndexOf(Items, item) < 0 &&
                    !item.StartsWith(@"server\", StringComparison.Ordinal) &&
                    !item.StartsWith(@"web\", StringComparison.Ordinal) &&
                    !item.StartsWith(@"runtime\node\", StringComparison.Ordinal))
                    throw new InvalidDataException("安装包包含未知文件 " + item);
                foreach (var part in item.Split('\\'))
                    if (part.Length == 0 || part.EndsWith(".") || part.EndsWith(" ") || part.Contains(":"))
                        throw new InvalidDataException("安装包路径无效 " + item);
                var path = Staged(item, false);
                if (entry.Name == "") {
                    Directory.CreateDirectory(path);
                    continue;
                }
                Directory.CreateDirectory(Path.GetDirectoryName(path));
                using (var src = entry.Open())
                using (var dst = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                    int n;
                    while ((n = src.Read(buffer, 0, buffer.Length)) > 0) dst.Write(buffer, 0, n);
                    if (dst.Length != entry.Length) throw new InvalidDataException("文件不完整 " + item);
                }
            }
        }
        foreach (var item in Items)
            if (item != "server" && item != "web" && item != NodeDir) RequireFile(item);
        foreach (var item in new[] { NodeExe, @"server\src\desktop.mjs",
            @"server\mcp\corelatex-mcp.mjs",
            DatabaseModule, @"web\dist\index.html" })
            RequireFile(item);
    }

    static void RequireFile(string item) {
        var file = new FileInfo(Staged(item, false));
        if (!file.Exists || file.Length == 0) throw new InvalidDataException("安装包缺少文件 " + item);
    }

    // The stdio MCP client can outlive the desktop. It may still be running
    // this exact Node image. Reuse only an identical, flat runtime directory,
    // including LICENSE. A new layout or unreadable file requires replacement.
    static bool SameNodeRuntime() {
        var live = new DirectoryInfo(Path.Combine(install, NodeDir));
        var next = new DirectoryInfo(Staged(NodeDir, false));
        if (!live.Exists) return false;
        if ((live.Attributes & FileAttributes.ReparsePoint) != 0)
            throw new IOException("不能使用重定向的 Node.js 目录 " + live.FullName);
        try {
            var files = next.GetFileSystemInfos();
            var current = live.GetFileSystemInfos();
            if (current.Length != files.Length) return false;
            var byName = new Dictionary<string, FileInfo>(StringComparer.Ordinal);
            foreach (var file in current) {
                if (!(file is FileInfo) || (file.Attributes & FileAttributes.ReparsePoint) != 0) return false;
                byName.Add(file.Name, (FileInfo)file);
            }
            using (var hash = SHA256.Create()) {
                foreach (var file in files) {
                    FileInfo old;
                    if (!(file is FileInfo) || !byName.TryGetValue(file.Name, out old) ||
                        old.Length != ((FileInfo)file).Length) return false;
                    using (var a = old.OpenRead())
                    using (var b = ((FileInfo)file).OpenRead()) {
                        if (!hash.ComputeHash(a).SequenceEqual(hash.ComputeHash(b))) return false;
                    }
                }
            }
            return true;
        } catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    static void WaitForExit(bool replaceNode) {
        var timer = Stopwatch.StartNew();
        // The SQLite native module is held by the desktop backend, not by
        // the standalone stdio bridge. Check it even when reusing Node.
        var probes = new List<string> { "CoreLatex.exe", DatabaseModule };
        if (replaceNode) probes.Add(NodeExe);
        while (true) {
            string busyFile = "";
            try {
                try {
                    using (Mutex.OpenExisting(@"Local\CoreLatex.Desktop", MutexRights.Synchronize))
                        throw new IOException("CoreLatex 仍在运行。");
                } catch (WaitHandleCannotBeOpenedException) { }
                // Older hosts close their mutex before the executable and
                // the local service finish exiting. Probe these exact files.
                foreach (var item in probes) {
                    busyFile = Path.Combine(install, item);
                    if (File.Exists(busyFile))
                        using (File.Open(busyFile, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) {}
                }
                return;
            } catch (IOException ex) {
                if (timer.ElapsedMilliseconds >= 15000) {
                    if (busyFile == Path.Combine(install, NodeExe))
                        throw new IOException("本次更新需要替换 Node.js，但文件仍被占用。请先保存任务，断开外部智能体的 CoreLatex MCP 连接，或退出对应客户端后重试。", ex);
                    throw new IOException("请保存项目并完全退出 CoreLatex 后重试。" + busyFile + " " + ex.Message, ex);
                }
            }
            Thread.Sleep(200);
        }
    }

    static void Move(string source, string destination) {
        // File.Move and Directory.Move never merge trees or replace an
        // existing destination. Keep the backup on the same NTFS volume.
        for (int attempt = 0; ; ++attempt) {
            try {
                if (Directory.Exists(source)) Directory.Move(source, destination);
                else File.Move(source, destination);
                return;
            } catch (IOException ex) {
                if (attempt == 10) throw new IOException("无法将 " + source + " 移动到 " + destination + "。" + ex.Message, ex);
                Thread.Sleep(200);
            }
        }
    }

    static void Publish(string item) {
        string live = Path.Combine(install, item), next = Staged(item, false), old = Staged(item, true);
        if (File.Exists(live) || Directory.Exists(live)) {
            if ((File.GetAttributes(live) & FileAttributes.ReparsePoint) != 0 ||
                Directory.Exists(live) != Directory.Exists(next))
                throw new IOException("程序文件类型不符或被重定向 " + live);
            Directory.CreateDirectory(Path.GetDirectoryName(old));
            Move(live, old);
            Undo.Push(() => Move(old, live));
        }
        Move(next, live);
        Undo.Push(() => Move(live, next));
    }

    static Action Snapshot(string file) {
        if (File.Exists(file)) {
            if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("不能替换重定向的文件 " + file);
            var copy = Path.Combine(scratch, Path.GetRandomFileName());
            File.Copy(file, copy);
            return () => File.Copy(copy, file, true);
        }
        return () => File.Delete(file);
    }

    static int Run(string exe, string arguments) {
        var info = new ProcessStartInfo(exe, arguments) {
            WorkingDirectory = Path.GetDirectoryName(exe), UseShellExecute = false, CreateNoWindow = true
        };
        using (var child = Process.Start(info)) {
            if (!child.WaitForExit(180000)) throw new TimeoutException(Path.GetFileName(exe) + " 运行超时。");
            Log(Path.GetFileName(exe) + " exit=" + child.ExitCode);
            return child.ExitCode;
        }
    }

    static void SetValue(RegistryKey key, string name, object value) {
        object before = key.GetValue(name, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
        var kind = before == null ? RegistryValueKind.None : key.GetValueKind(name);
        key.SetValue(name, value);
        Undo.Push(() => {
            if (before == null) key.DeleteValue(name, false);
            else key.SetValue(name, before, kind);
        });
    }

    static void Register() {
        var settings = File.ReadAllLines(Path.Combine(Work, "registration.txt"), Encoding.Unicode);
        if (settings.Length != 5 || settings[4] != Locations.ReleaseVersion)
            throw new IOException("安装包版本或注册信息不一致。");
        foreach (var shortcut in new[] {settings[2], settings[3]}) {
            var restore = Snapshot(shortcut);
            // The desktop can live on another volume. Publish there with a
            // local rename so a locked shortcut is never partially written.
            var pending = Path.Combine(Path.GetDirectoryName(shortcut), Path.GetRandomFileName());
            File.Copy(Path.Combine(Work, "CoreLatex.lnk"), pending);
            try {
                if (File.Exists(shortcut)) File.Replace(pending, shortcut, null);
                else File.Move(pending, shortcut);
                Undo.Push(restore);
            } catch (IOException ex) {
                throw new IOException("无法保存快捷方式 " + shortcut + "。" + ex.Message, ex);
            } finally { if (File.Exists(pending)) File.Delete(pending); }
        }
        // Match NSIS's 32-bit HKCU view. Keep both keys open until all
        // registry writes have succeeded or their previous values restored.
        using (var user = RegistryKey.OpenBaseKey(RegistryHive.CurrentUser, RegistryView.Registry32))
        using (var app = user.CreateSubKey(settings[0]))
        using (var data = user.CreateSubKey(settings[1])) {
            int checkpoint = Undo.Count;
            try {
                SetValue(app, "DisplayName", "CoreLatex");
                SetValue(app, "DisplayVersion", Locations.ReleaseVersion);
                SetValue(app, "DisplayIcon", Path.Combine(install, "CoreLatex.exe"));
                SetValue(app, "InstallLocation", install);
                SetValue(app, "UninstallString", "\"" + Path.Combine(install, "Uninstall.exe") + "\"");
                SetValue(app, "NoModify", 1);
                SetValue(app, "NoRepair", 1);
                SetValue(data, "DataLocation", profile);
            } catch {
                Rollback(checkpoint);
                throw;
            }
        }
    }

    static void Rollback(int checkpoint) {
        while (Undo.Count > checkpoint) {
            try { Undo.Pop()(); }
            catch (Exception ex) { Log("回滚失败 " + ex); rollbackFailed = true; }
        }
    }

    static void Apply(bool verify) {
        var paths = File.ReadAllLines(Path.Combine(Work, "choices.txt"), Encoding.Unicode);
        Locations.Validate(paths[0], paths[1]);
        install = Path.GetFullPath(paths[0].TrimEnd('\\'));
        profile = Path.GetFullPath(paths[1].TrimEnd('\\'));
        Log("CoreLatex " + Locations.ReleaseVersion + " " + (verify ? "verify " : "install ") + install);
        if (!verify) {
            Step(7, "等待 CoreLatex 退出");
            WaitForExit(false);
        }
        Step(5, "准备安装目录");
        string marker = Path.Combine(install, ".corelatex-install");
        if (!File.Exists(marker)) Undo.Push(() => File.Delete(marker));
        Location("prepare");
        scratch = CreateScratch();
        Step(2, "解压和检查安装包");
        Extract();
        if (!verify) File.Copy(Path.Combine(Work, "Uninstall.exe"), Staged("Uninstall.exe", false));
        Step(1, "检查 WebView2 运行时");
        var host = Staged("CoreLatex.exe", false);
        if (Run(host, "--check-webview") != 0) {
            if (!verify) Run(Path.Combine(Work, "MicrosoftEdgeWebview2Setup.exe"), "/silent /install");
            if (verify || Run(host, "--check-webview") != 0)
                throw new IOException("请安装 Microsoft Edge WebView2 Evergreen x64 离线运行时后重试。");
        }
        bool reuseNode = !verify && SameNodeRuntime();
        if (reuseNode) Log("复用内容相同的 Node.js 运行时，无需关闭外部 MCP 客户端。");
        if (!verify) {
            Step(7, "等待 CoreLatex 退出");
            WaitForExit(!reuseNode);
        }
        Step(2, "替换程序文件");
        var runtime = Path.Combine(install, "runtime");
        if (!Directory.Exists(runtime)) {
            Directory.CreateDirectory(runtime);
            Undo.Push(() => Directory.Delete(runtime));
        }
        foreach (var item in Items) {
            if (reuseNode && item == NodeDir) continue;
            Publish(item);
        }
        if (!verify) Publish("Uninstall.exe");
        Step(4, "准备 Windows 隔离运行环境");
        if (Run(Path.Combine(runtime, "CoreLatex.Isolate.exe"), "--prepare") != 0)
            throw new IOException("请检查本地 NTFS 目录的访问权限。");
        Step(5, "保存数据目录位置");
        Undo.Push(Snapshot(marker));
        Undo.Push(Snapshot(Path.Combine(install, ".corelatex-profile")));
        Undo.Push(Snapshot(Path.Combine(profile, ".corelatex-storage")));
        Location("commit");
        Step(6, "检查应用数据目录");
        if (Run(Path.Combine(install, "CoreLatex.exe"), "--check-profile \"" + profile + "\"") != 0)
            throw new IOException("应用未能读取所选数据目录。");
        if (!verify) {
            Step(8, "创建快捷方式和卸载记录");
            Register();
        }
        Log("安装校验完成");
    }

    static int Main(string[] args) {
        if (args.Length != 1 || (args[0] != "apply" && args[0] != "verify")) return Locations.Main(args);
        try {
            bool verify = args[0] == "verify";
            using (verify ? null : Mutex.OpenExisting(@"Local\CoreLatex.Setup.Active", MutexRights.Synchronize))
                Apply(verify);
            return 0;
        } catch (Exception ex) {
            Log(phase + "失败 " + ex);
            Rollback(0);
            string result = rollbackFailed ? "部分变更未能还原，备份保留在 " + scratch : "已撤销本次安装的文件变更。";
            Log(result);
            try {
                File.WriteAllText(Path.Combine(Work, "reason.txt"),
                    phase + "失败。" + ex.Message.Replace('\r', ' ').Replace('\n', ' ') + " " + result,
                    new UnicodeEncoding(false, false));
            } catch {}
            return error;
        } finally {
            if (!rollbackFailed && scratch != null) {
                try { Directory.Delete(scratch, true); }
                catch (Exception ex) { Log("清理临时目录失败 " + scratch + " " + ex); }
            }
        }
    }
}
