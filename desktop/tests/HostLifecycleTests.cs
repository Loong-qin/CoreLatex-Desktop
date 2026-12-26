using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

// Run the real host's backend lifecycle without showing a form, starting a
// WebView, or entering the installed application's single-instance logic.
internal static class HostLifecycleTests {
    const BindingFlags Private = BindingFlags.Instance | BindingFlags.NonPublic;
    const string Installer = "CoreLatex-Setup-x64.exe";
    static readonly string Profile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "更新 测试");
    static readonly string Fixture = Path.Combine(Profile, "data", "updates", Installer);

    static void Require(bool ok, string message) {
        if (!ok) throw new Exception(message);
    }

    static T Field<T>(object obj, string name) {
        return (T)obj.GetType().GetField(name, Private).GetValue(obj);
    }

    // Host and UpdateHandoff both dispose their Process objects. Keep our
    // own handle so we can verify that each child really exited.
    static Process Watch(Process child) {
        var watcher = Process.GetProcessById(child.Id);
        Require(watcher.Handle != IntPtr.Zero, "Missing child process handle");
        return watcher;
    }

    static void Close(Host host, UpdateHandoff update) {
        var service = Field<Process>(host, "service");
        var stdout = new TaskCompletionSource<bool>();
        var stderr = new TaskCompletionSource<bool>();
        service.OutputDataReceived += (s,e) => { if (e.Data == null) stdout.TrySetResult(true); };
        service.ErrorDataReceived += (s,e) => { if (e.Data == null) stderr.TrySetResult(true); };
        using (var backend = Watch(service))
        using (var loop = new ApplicationContext()) {
            typeof(Host).GetField("pendingUpdate", Private).SetValue(host, update);
            typeof(Host).GetField("finished", Private).SetValue(host, true);
            typeof(Host).GetField("closing", Private).SetValue(host, true);
            host.FormClosed += (s,e) => loop.ExitThread();
            host.BeginInvoke(new Action(host.Close));
            Application.Run(loop);
            Require(backend.WaitForExit(5000) && backend.ExitCode == 0, "Backend did not exit cleanly");
            Require(Task.WaitAll(new Task[] { stdout.Task, stderr.Task }, 5000), "Missing stdout/stderr EOF");
            Require(Field<UpdateHandoff>(host, "pendingUpdate") == update, "Host lost the prepared update");
        }
    }

    static void CancelAfterArm(Host host) {
        Process helper = null;
        try {
            using (var update = UpdateHandoff.Prepare(Profile, Field<string>(host, "origin"), Field<string>(host, "capability"))) {
                update.Arm();
                helper = Watch(Field<Process>(update, "helper"));
                Close(host, update);
                // The helper must independently pin the file after the parent
                // gives up its handle. Then disconnect without sending INSTALL.
                Field<DesktopUpdate>(update, "package").Dispose();
                try {
                    using (File.OpenWrite(Fixture)) {}
                    throw new Exception("The helper did not lock the installer");
                } catch (IOException e) { if ((e.HResult & 0xffff) != 32) throw; }
            }
            Require(helper.WaitForExit(5000) && helper.ExitCode == 2, "Helper did not cancel on pipe EOF");
            Require(!UpdateHandoff.InProgress(), "Update mutex still held");
            Require(!File.Exists(Fixture + ".started"), "Installer started without Commit");
            using (File.Open(Fixture, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) {}
        } finally {
            if (helper != null) {
                if (!helper.HasExited) { helper.Kill(); helper.WaitForExit(5000); }
                helper.Dispose();
            }
        }
    }

    static void RunHost(bool arm) {
        var host = (Host)Activator.CreateInstance(typeof(Host), true);
        Require(host.Handle != IntPtr.Zero, "Missing host window handle");
        using (host) {
            var ready = (Task)typeof(Host).GetMethod("StartBackend", Private).Invoke(host, null);
            var elapsed = Stopwatch.StartNew();
            while (!ready.IsCompleted && elapsed.ElapsedMilliseconds < 10000) {
                Application.DoEvents();
                Thread.Sleep(1);
            }
            Require(ready.IsCompleted, "Backend did not start");
            ready.GetAwaiter().GetResult();
            if (arm) CancelAfterArm(host);
            else Close(host, null);
        }
    }

    [STAThread]
    static int Main(string[] args) {
        var exe = Assembly.GetExecutingAssembly().Location;
        // This test binary doubles as a harmless installer marker.
        if (Path.GetFileName(exe) == Installer) {
            File.WriteAllText(exe + ".started", "Unexpected launch");
            return 0;
        }
        if (args.Length == 2 && args[0] == "--apply-update") return UpdateHandoff.Run(Profile, args[1]);
        Console.OutputEncoding = new System.Text.UTF8Encoding(false);
        AppDomain.CurrentDomain.UnhandledException += (s,e) => {
            Console.Error.WriteLine(e.ExceptionObject);
            Environment.Exit(31);
        };
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        HostUpdateTests.Run();
        typeof(Host).GetField("Profile", BindingFlags.Static | BindingFlags.NonPublic).SetValue(null, Profile);
        Directory.CreateDirectory(Path.GetDirectoryName(Fixture));
        File.Copy(exe, Fixture);
        for (int i = 0; i < 6; ++i) RunHost(false);
        Console.WriteLine("6 host shutdowns delivered both EOF callbacks.");
        for (int i = 0; i < 2; ++i) RunHost(true);
        Console.WriteLine("2 uncommitted handoffs cancelled, exited and released the installer.");
        return 0;
    }
}
