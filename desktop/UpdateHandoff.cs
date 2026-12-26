using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32.SafeHandles;

// The same executable runs in a separate, short-lived process. It receives
// neither a file path nor a command from the renderer. Both sides pin the
// installer and authenticate the other end of a single-use local pipe.
internal sealed class UpdateHandoff : IDisposable {
    private const string Pending = @"Local\CoreLatex.Update.Pending";
    private const string Installing = @"Local\CoreLatex.Setup.Active";
    private const string PipePrefix = "CoreLatex.Update.";
    private readonly DesktopUpdate package;
    private NamedPipeServerStream pipe;
    private Process helper;
    private UpdateHandoff(DesktopUpdate verified) { package = verified; }

    internal static void Log(string profile, string stage, Exception e) {
        // No document paths, window capabilities, API keys or check history.
        try {
            string dir = Directory.CreateDirectory(Path.Combine(profile, "temp")).FullName;
            string file = Path.Combine(dir, "update-errors.log");
            string line = DateTime.UtcNow.ToString("o") + " " + Locations.ReleaseVersion + " " + stage +
                " " + e.GetType().Name + " 0x" + e.HResult.ToString("X8") + Environment.NewLine;
            if (File.Exists(file) && new FileInfo(file).Length > 65536) File.WriteAllText(file, line);
            else File.AppendAllText(file, line);
        } catch (Exception) { /* An unwritable log must never block recovery. */ }
    }

    internal static bool InProgress() {
        foreach (var name in new[] { Pending, Installing }) {
            Mutex existing;
            if (Mutex.TryOpenExisting(name, out existing)) {
                existing.Dispose();
                return true;
            }
        }
        return false;
    }

    internal static UpdateHandoff Prepare(string profile, string origin, string capability) {
        if (InProgress()) throw new IOException("安装程序已在运行，请先处理当前安装窗口。");
        return new UpdateHandoff(DesktopUpdate.Prepare(profile, origin, capability));
    }

    private static void Send(PipeStream channel, string line) {
        byte[] bytes = Encoding.ASCII.GetBytes(line + "\n");
        channel.Write(bytes, 0, bytes.Length);
        channel.Flush();
    }

    private static string Receive(StreamReader reader, int timeout) {
        var read = reader.ReadLineAsync();
        if (!read.Wait(timeout)) throw new TimeoutException("更新进程未及时响应，请重试。");
        return read.GetAwaiter().GetResult();
    }

    internal void Arm() {
        string id = Guid.NewGuid().ToString("N");
        pipe = new NamedPipeServerStream(PipePrefix + id, PipeDirection.InOut, 1,
            PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
        var connected = pipe.WaitForConnectionAsync();
        helper = Process.Start(new ProcessStartInfo(Application.ExecutablePath, "--apply-update " + id) {
            UseShellExecute = false, WorkingDirectory = Environment.SystemDirectory
        });
        if (helper == null) throw new IOException("无法创建更新进程。");
        var deadline = Stopwatch.StartNew();
        while (!connected.Wait(100)) {
            if (helper.HasExited || deadline.ElapsedMilliseconds > 15000)
                throw new IOException("更新进程未能启动，请确认系统允许 CoreLatex 运行。");
        }
        uint pid;
        if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle, out pid) || helper.Id != pid || helper.HasExited)
            throw new IOException("无法确认更新进程身份。");
        Send(pipe, package.Hash);
        using (var reader = new StreamReader(pipe, Encoding.ASCII, false, 128, true)) {
            if (Receive(reader, 30000) != "READY")
                throw new IOException("更新进程无法锁定或校验安装包，请重试。");
        }
    }

    internal void Commit() {
        Send(pipe, "INSTALL");
        using (var reader = new StreamReader(pipe, Encoding.ASCII, false, 128, true)) {
            if (Receive(reader, 5000) != "ACCEPTED") throw new IOException("更新进程未确认安装请求。");
        }
    }

    public void Dispose() {
        if (pipe != null) pipe.Dispose();
        if (helper != null) helper.Dispose();
        package.Dispose();
    }

    internal static int Run(string profile, string id) {
        Guid parsed;
        if (!Guid.TryParseExact(id, "N", out parsed)) return 2;
        bool first, committed = false;
        using (var pending = new Mutex(false, Pending, out first)) {
            if (!first) return 2;
            try {
                using (var client = new NamedPipeClientStream(".", PipePrefix + id,
                    PipeDirection.InOut, PipeOptions.Asynchronous)) {
                    client.Connect(10000);
                    uint pid;
                    if (!GetNamedPipeServerProcessId(client.SafePipeHandle, out pid)) return 2;
                    using (var parent = Process.GetProcessById((int)pid))
                    using (var reader = new StreamReader(client, Encoding.ASCII, false, 128, true)) {
                        if (!String.Equals(parent.MainModule.FileName, Application.ExecutablePath,
                            StringComparison.OrdinalIgnoreCase)) return 2;
                        // Hold the process handle before permitting shutdown. Otherwise
                        // a fast exit can leave ExitCode with only a stale process ID.
                        if (parent.Handle == IntPtr.Zero) return 2;
                        using (var verified = DesktopUpdate.OpenVerified(profile, Receive(reader, 10000))) {
                            Send(client, "READY");
                            // Broken pipe, timeout, or parent crash before commit: never install.
                            if (Receive(reader, 120000) != "INSTALL") return 2;
                            Send(client, "ACCEPTED");
                            committed = true;
                            if (!parent.WaitForExit(30000) || parent.ExitCode != 0)
                                throw new IOException("原应用未正常退出。请关闭 CoreLatex 后重新尝试。");
                            return Launch(profile, verified);
                        }
                    }
                }
            } catch (Exception e) {
                Log(profile, committed ? "handoff" : "helper-prepare", e);
                if (committed) MessageBox.Show(e.Message, "CoreLatex 更新", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }
    }

    private static int Launch(string profile, DesktopUpdate verified) {
        for (;;) {
            try {
                using (var setup = StartInstaller(verified)) {
                    if (WaitForWindow(setup, 45000)) return 0;
                    // A slow but live installer must never be launched twice.
                    Log(profile, "setup-window-timeout", new TimeoutException());
                    MessageBox.Show("安装进程仍在运行，但尚未显示向导。请稍候并检查任务栏，避免重复启动安装程序。",
                        "CoreLatex 更新", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return 1;
                }
            } catch (Exception e) {
                Log(profile, "setup-start", e);
                if (MessageBox.Show("安装向导未能启动。\n" + e.Message +
                    "\n\n可重试，或取消后从 GitHub 发布页手动下载安装包。", "CoreLatex 更新",
                    MessageBoxButtons.RetryCancel, MessageBoxIcon.Error) != DialogResult.Retry) return 1;
            }
        }
    }

    private static Process StartInstaller(DesktopUpdate verified) {
        for (int attempt = 0; ; ++attempt) {
            try {
                var setup = Process.Start(verified.StartInfo());
                if (setup == null) throw new IOException("Windows 未能创建安装进程。");
                return setup;
            } catch (Win32Exception e) {
                if (attempt >= 2 || (e.NativeErrorCode != 32 && e.NativeErrorCode != 33)) throw;
                Thread.Sleep(300 * (attempt + 1));
            }
        }
    }

    internal static bool WaitForWindow(Process setup, int timeout) {
        var elapsed = Stopwatch.StartNew();
        do {
            if (setup.WaitForExit(100))
                throw new IOException("安装程序在显示窗口前退出，退出码 " + setup.ExitCode + "。");
            setup.Refresh();
            var window = setup.MainWindowHandle;
            if (window != IntPtr.Zero && IsWindowVisible(window)) {
                SetForegroundWindow(window);
                return true;
            }
        } while (elapsed.ElapsedMilliseconds < timeout);
        return false;
    }

    [DllImport("kernel32.dll")] private static extern bool GetNamedPipeClientProcessId(SafePipeHandle handle, out uint id);
    [DllImport("kernel32.dll")] private static extern bool GetNamedPipeServerProcessId(SafePipeHandle handle, out uint id);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
}
