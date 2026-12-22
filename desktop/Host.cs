using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal sealed class Host : Form {
    private static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;
    private static readonly string Home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CoreLatex");
    private static string Profile;
    private readonly WebView2 view = new WebView2();
    private readonly Label loading = new Label { Text = "CoreLatex    正在打开本地工作区…", Dock = DockStyle.Fill,
        TextAlign = ContentAlignment.MiddleCenter, ForeColor = Color.FromArgb(60,72,86), Font = new Font("Microsoft YaHei UI",12) };
    private Process service;
    private IntPtr job;
    private string origin, capability;
    private bool closing, finished;
    private TaskCompletionSource<string> flush;
    private readonly string portFile = Path.Combine(Profile, "port");
    private readonly StringBuilder startupErrors = new StringBuilder();

    [STAThread]
    static int Main(string[] args) {
        if (args.Length == 1 && args[0] == "--check-webview") {
            try { return String.IsNullOrEmpty(CoreWebView2Environment.GetAvailableBrowserVersionString()) ? 1 : 0; }
            catch (Exception) { return 1; }
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        try {
            Profile = Locations.Resolve(Root, Path.Combine(Home, "Desktop"));
            if (args.Length == 2 && args[0] == "--check-profile")
                return String.Equals(Profile, args[1], StringComparison.OrdinalIgnoreCase) ? 0 : 2;
        } catch (Exception e) {
            if (args.Length == 0) MessageBox.Show(e.Message, "CoreLatex", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 2;
        }
        bool first;
        using (var instance = new Mutex(true, @"Local\CoreLatex.Desktop", out first)) {
            if (!first) {
                foreach (var p in Process.GetProcessesByName("CoreLatex")) {
                    if (p.MainWindowHandle == IntPtr.Zero) continue;
                    if (IsIconic(p.MainWindowHandle)) ShowWindow(p.MainWindowHandle, 9);
                    SetForegroundWindow(p.MainWindowHandle);
                    break;
                }
                return 0;
            }
            using (var host = new Host()) Application.Run(host);
            return Environment.ExitCode;
        }
    }

    private Host() {
        Text = "CoreLatex";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        BackColor = Color.FromArgb(244,245,247);
        StartPosition = FormStartPosition.CenterScreen;
        var area = Screen.PrimaryScreen.WorkingArea;
        Size = new Size(Math.Min(1520, area.Width), Math.Min(980, area.Height));
        MinimumSize = new Size(Math.Min(920, area.Width), Math.Min(610, area.Height));
        if (area.Width < 1550 || area.Height < 1000) WindowState = FormWindowState.Maximized;
        view.Dock = DockStyle.Fill;
        view.DefaultBackgroundColor = BackColor;
        Controls.Add(view);
        Controls.Add(loading);
        loading.BringToFront();
        Shown += async (s,e) => {
            try {
                Directory.CreateDirectory(Profile);
                await Task.WhenAll(StartBackend(), StartBrowser());
                if (IsDisposed || closing) return;
                Connect();
            } catch (Exception ex) { Fail(ex.Message); }
        };
        FormClosing += BeforeClose;
        FormClosed += (s,e) => StopBackend();
    }

    private void Fail(string message) {
        if (IsDisposed || finished) return;
        finished = true;
        Environment.ExitCode = 1;
        MessageBox.Show(this, message, "CoreLatex", MessageBoxButtons.OK, MessageBoxIcon.Error);
        Close();
    }

    private async Task StartBackend() {
        int preferredPort = 0;
        if (File.Exists(portFile)) Int32.TryParse(File.ReadAllText(portFile), out preferredPort);
        if (preferredPort < 1024 || preferredPort > 65535) preferredPort = 0;
        var runtime = Path.Combine(Root, "runtime");
        var psi = new ProcessStartInfo(Path.Combine(runtime, @"node\node.exe"), @"server\src\desktop.mjs") {
            UseShellExecute = false, WorkingDirectory = Root, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
        };
        var env = psi.EnvironmentVariables;
        env.Clear();
        foreach (string name in new[] { "SystemRoot", "WINDIR", "USERPROFILE", "LOCALAPPDATA",
                "APPDATA", "ProgramData", "SystemDrive", "COMSPEC", "PATHEXT" }) {
            var value = Environment.GetEnvironmentVariable(name);
            if (!String.IsNullOrEmpty(value)) env[name] = value;
        }
        env["PATH"] = Path.Combine(runtime, "node") + ";" + Environment.SystemDirectory;
        env["NODE_ENV"] = "production";
        env["CORELATEX_DESKTOP"] = "1";
        // The optional search endpoint is set by the computer owner, never
        // by a project, document, script or model tool call.
        var searchUrl = Environment.GetEnvironmentVariable("CORELATEX_SEARXNG_URL");
        if (!String.IsNullOrWhiteSpace(searchUrl)) env["CORELATEX_SEARXNG_URL"] = searchUrl;
        env["CORELATEX_RUNTIME_DIR"] = runtime;
        env["CORELATEX_WINDOWS_CODEPAGE"] = Encoding.Default.CodePage.ToString();
        env["CORELATEX_DATA_DIR"] = Path.Combine(Profile, "data");
        var tmp = Directory.CreateDirectory(Path.Combine(Profile, "temp"));
        env["TEMP"] = env["TMP"] = tmp.FullName;
        env["PORT"] = preferredPort.ToString();
        job = NewJob();
        service = Process.Start(psi);
        if (!AssignProcessToJobObject(job, service.Handle)) {
            service.Kill();
            throw new IOException("无法管理本地服务进程，请检查 Windows 进程权限。");
        }
        var ready = new TaskCompletionSource<string>();
        service.ErrorDataReceived += (s,e) => {
            if (e.Data == null) return;
            lock (startupErrors) if (!ready.Task.IsCompleted && startupErrors.Length < 2048) startupErrors.AppendLine(e.Data);
        };
        service.OutputDataReceived += (s,e) => {
            if (e.Data == null) ready.TrySetResult(null);
            else if (e.Data.StartsWith("READY ", StringComparison.Ordinal)) ready.TrySetResult(e.Data);
        };
        service.BeginErrorReadLine();
        service.BeginOutputReadLine();
        if (await Task.WhenAny(ready.Task, Task.Delay(90000)) != ready.Task)
            throw new TimeoutException("本地服务启动超时，请检查安装文件和数据目录权限。");
        string line = await ready.Task;
        if (line == null) {
            lock (startupErrors) throw new IOException("本地服务未能启动。\n" + startupErrors.ToString());
        }
        var fields = line.Split(' ');
        int port = Int32.Parse(fields[1]);
        origin = "http://127.0.0.1:" + port;
        capability = fields[2];
        // WebView2 stores preferences per origin. A busy port only changes
        // this session's origin, so retry the saved port on the next launch.
        if (preferredPort == 0) File.WriteAllText(portFile, port.ToString());
        service.SynchronizingObject = this;
        service.Exited += (s,e) => {
            if (!closing && !finished) Fail("本地服务意外退出。请重新打开 CoreLatex。");
        };
        service.EnableRaisingEvents = true;
    }

    private async Task StartBrowser() {
        try {
            var browser = await CoreWebView2Environment.CreateAsync(null, Path.Combine(Profile, "WebView2"));
            await view.EnsureCoreWebView2Async(browser);
        } catch (WebView2RuntimeNotFoundException) {
            throw new IOException("缺少 Microsoft Edge WebView2 运行时。请重新运行完整安装包，或安装 WebView2 Evergreen x64 离线运行时。");
        }
    }

    private bool Local(string url) { return url.StartsWith(origin + "/", StringComparison.Ordinal); }
    private void OpenExternal(string url) {
        Uri uri;
        if (!Uri.TryCreate(url, UriKind.Absolute, out uri) || Local(url) ||
            (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps)) return;
        try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); }
        catch (Exception) { MessageBox.Show(this, "未能打开默认浏览器。", Text); }
    }

    private void Connect() {
        var web = view.CoreWebView2;
        web.Settings.AreHostObjectsAllowed = false;
        web.Settings.AreDevToolsEnabled = false;
        web.Settings.IsStatusBarEnabled = false;
        web.Settings.IsPasswordAutosaveEnabled = false;
        web.Settings.IsGeneralAutofillEnabled = false;
        web.Settings.AreBrowserAcceleratorKeysEnabled = false;
        web.AddWebResourceRequestedFilter(origin + "/*", CoreWebView2WebResourceContext.All);
        web.WebResourceRequested += (s,e) => {
            if (Local(e.Request.Uri)) e.Request.Headers.SetHeader("X-CoreLatex-Window", capability);
        };
        web.NewWindowRequested += (s,e) => {
            e.Handled = true;
            if (e.IsUserInitiated) OpenExternal(e.Uri);
        };
        web.NavigationStarting += (s,e) => {
            if (Local(e.Uri) || e.Uri.StartsWith("blob:" + origin + "/")) return;
            e.Cancel = true;
            if (e.IsUserInitiated) OpenExternal(e.Uri);
        };
        web.WebMessageReceived += (s,e) => {
            if (flush == null || !Local(e.Source)) return;
            var msg = e.WebMessageAsJson;
            if (msg == "\"saved\"" || msg == "\"busy\"" || msg == "\"unsaved\"")
                flush.TrySetResult(msg.Trim('"'));
        };
        web.NavigationCompleted += (s,e) => {
            if (loading.Visible && !e.IsSuccess) { Fail("未能载入本地工作区。" + e.WebErrorStatus); return; }
            loading.Visible = false;
            view.Focus();
        };
        web.Navigate(origin + "/");
    }

    private async void BeforeClose(object sender, FormClosingEventArgs e) {
        if (finished || origin == null || view.CoreWebView2 == null || loading.Visible) return;
        e.Cancel = true;
        if (closing) return;
        closing = true;
        view.Enabled = false;
        string result = "unsaved";
        try {
            flush = new TaskCompletionSource<string>();
            await view.ExecuteScriptAsync(@"(async () => {
              let status = 'unsaved';
              try {
                if (!window.corelatexFlush || await window.corelatexFlush()) {
                  const r = await fetch('/api/desktop/busy', {cache:'no-store'});
                  if (r.ok) status = (await r.json()).busy ? 'busy' : 'saved';
                }
              } catch {}
              chrome.webview.postMessage(status);
            })()");
            if (await Task.WhenAny(flush.Task, Task.Delay(15000)) == flush.Task) result = await flush.Task;
        } catch (Exception) { /* Confirm before discarding if the renderer has stopped. */ }
        flush = null;
        if (result != "saved" && MessageBox.Show(this,
            result == "busy" ? "编译、安装或 AI 任务仍在进行。退出将中断任务，确定退出吗？" : "未能确认文稿和设置已保存。退出可能丢失修改，仍要退出吗？",
            Text, MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) != DialogResult.Yes) {
            closing = false;
            view.Enabled = true;
            view.Focus();
            return;
        }
        finished = true;
        BeginInvoke(new Action(Close));
    }

    private void StopBackend() {
        finished = true;
        try {
            if (service != null && !service.HasExited) {
                service.StandardInput.Close();
                service.WaitForExit(2500);
            }
        } catch (Exception) { /* Closing the owned job also handles a broken pipe. */ }
        finally {
            if (job != IntPtr.Zero) CloseHandle(job);
            if (service != null) service.Dispose();
        }
    }

    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on Windows x64. Closing the last
    // handle reaps the Node process and any remaining compiler / script children.
    private static IntPtr NewJob() {
        var handle = CreateJobObject(IntPtr.Zero, null);
        var limits = new byte[144];
        BitConverter.GetBytes(0x2000).CopyTo(limits, 16);
        if (handle != IntPtr.Zero && SetInformationJobObject(handle, 9, limits, (uint)limits.Length)) return handle;
        if (handle != IntPtr.Zero) CloseHandle(handle);
        throw new IOException("无法初始化 Windows 作业对象。");
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int cls, byte[] data, uint length);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr obj);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int command);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
}
