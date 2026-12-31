using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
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
    private bool closing, closingForUpdate;
    private volatile bool finished;
    private TaskCompletionSource<string> flush;
    private string flushId;
    private UpdateHandoff pendingUpdate;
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
        if (args.Length == 2 && args[0] == "--apply-update")
            return UpdateHandoff.Run(Profile, args[1]);
        // A second instance with a blocking dialog would pin CoreLatex.exe
        // precisely when the installer needs to replace it.
        if (UpdateHandoff.InProgress()) return 1;
        UpdateHandoff update;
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
            using (var host = new Host()) {
                Application.Run(host);
                update = host.pendingUpdate;
            }
            instance.ReleaseMutex();
        }
        // The helper already holds its own verified file handle. Only authorize
        // setup after a clean shutdown, and let it wait for this process to exit.
        if (update != null) using (update) {
            try { update.Commit(); }
            catch (Exception e) {
                UpdateHandoff.Log(Profile, "commit", e);
                MessageBox.Show("无法交接更新。请重新打开 CoreLatex 后重试。\n" + e.Message,
                    "CoreLatex", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }
        return Environment.ExitCode;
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
        // Respect a redirected Windows Downloads folder without accepting a
        // destination from the project, the client or the parent environment.
        Guid downloads = new Guid("374DE290-123F-4565-9164-39C4925E467B");
        IntPtr folder;
        if (SHGetKnownFolderPath(ref downloads, 0, IntPtr.Zero, out folder) == 0) {
            try { env["CORELATEX_DOWNLOADS_DIR"] = Marshal.PtrToStringUni(folder); }
            finally { Marshal.FreeCoTaskMem(folder); }
        }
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
        // Leave stdout/stderr on the reader threads. Process.SynchronizingObject
        // would synchronously Invoke the form even for EOF during FormClosed.
        service.Exited += (s,e) => {
            // Normal shutdown sets this before closing the backend's stdin.
            // Don't even try to post to a window whose handle is being torn down.
            if (finished) return;
            try {
                BeginInvoke(new Action(() => {
                    if (!closing && !finished && !Disposing && !IsDisposed)
                        Fail("本地服务意外退出。请重新打开 CoreLatex。");
                }));
            } catch (InvalidOperationException) { /* The window has already closed. */ }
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

    private bool Local(string url) { return !String.IsNullOrEmpty(url) && url.StartsWith(origin + "/", StringComparison.Ordinal); }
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
            if (!Local(e.Source) || finished) return;
            var msg = e.WebMessageAsJson;
            if (msg == "\"install-update\"") {
                if (!closing && !loading.Visible) RequestClose(true);
                else if (!closingForUpdate) NotifyUpdate("cancelled");
                return;
            }
            if (flush == null) return;
            foreach (var status in new[] { "saved", "busy", "unsaved" })
                if (msg == "\"" + flushId + status + "\"") flush.TrySetResult(status);
        };
        web.NavigationCompleted += (s,e) => {
            if (loading.Visible && !e.IsSuccess) { Fail("未能载入本地工作区。" + e.WebErrorStatus); return; }
            loading.Visible = false;
            view.Focus();
        };
        web.Navigate(origin + "/");
    }

    private void BeforeClose(object sender, FormClosingEventArgs e) {
        if (closing && !finished) { e.Cancel = true; return; }
        if (finished || origin == null || view.CoreWebView2 == null || loading.Visible) return;
        e.Cancel = true;
        RequestClose(false);
    }

    private async Task<string> CheckForClose() {
        // A reply from an earlier timed-out flush cannot authorize a later update.
        flushId = Guid.NewGuid().ToString("N");
        flush = new TaskCompletionSource<string>();
        try {
            var timeout = Task.Delay(15000);
            var sent = view.ExecuteScriptAsync(@"(async () => {
              let status = 'unsaved';
              try {
                if (await window.corelatexFlush()) {
                  const r = await fetch('/api/desktop/busy', {cache:'no-store'});
                  if (r.ok) {
                    const { busy } = await r.json();
                    if (typeof busy === 'boolean') status = busy ? 'busy' : 'saved';
                  }
                }
              } catch {}
              chrome.webview.postMessage('" + flushId + @"' + status);
            })()");
            if (await Task.WhenAny(sent, timeout) != sent) return "unsaved";
            await sent;
            if (await Task.WhenAny(flush.Task, timeout) == flush.Task) return await flush.Task;
        } catch (Exception) { /* Treat a stopped renderer as unsaved. */ }
        finally { flush = null; }
        return "unsaved";
    }

    private void NotifyUpdate(string status) {
        try { view.CoreWebView2.PostWebMessageAsString("install-update-" + status); }
        catch (Exception e) { UpdateHandoff.Log(Profile, "notify", e); }
    }

    private async void RequestClose(bool updating) {
        if (closing || finished || IsDisposed) return;
        closing = true;
        closingForUpdate = updating;
        view.Enabled = false;
        UseWaitCursor = updating;
        if (updating) NotifyUpdate("started");
        UpdateHandoff candidate = null;
        try {
            if (updating) {
                // Reserve the close synchronously, then leave the WebView event
                // before showing any modal UI or starting the save handshake.
                await Task.Yield();
                candidate = await Task.Run(() => UpdateHandoff.Prepare(Profile, origin, capability));
            }
            string result = await CheckForClose();
            if (result != "saved") {
                if (updating) {
                    MessageBox.Show(this, result == "busy"
                        ? "编译、安装或 AI 任务仍在进行。请等待任务结束后再安装更新。"
                        : "未能确认文稿和设置已保存。请保存后再安装更新。",
                        Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                if (MessageBox.Show(this,
                    result == "busy" ? "编译、安装或 AI 任务仍在进行。退出将中断任务，确定退出吗？" : "未能确认文稿和设置已保存。退出可能丢失修改，仍要退出吗？",
                    Text, MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
            }
            if (updating) await Task.Run(() => candidate.Arm());
            pendingUpdate = candidate;
            finished = true;
            BeginInvoke(new Action(Close));
            candidate = null;
        } catch (Exception ex) {
            finished = false;
            pendingUpdate = null;
            if (updating) UpdateHandoff.Log(Profile, "prepare", ex);
            if (!IsDisposed) MessageBox.Show(this, (updating ? "尚未启动更新。\n" : "无法退出应用。\n") + ex.Message,
                Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
        } finally {
            if (candidate != null) candidate.Dispose();
            if (!finished && !IsDisposed) {
                closing = false;
                closingForUpdate = false;
                UseWaitCursor = false;
                view.Enabled = true;
                view.Focus();
                if (updating) NotifyUpdate("cancelled");
                if (service.HasExited) Fail("本地服务意外退出。请重新打开 CoreLatex。");
            }
        }
    }

    private void StopBackend() {
        finished = true;
        bool clean = false;
        try {
            if (service != null && !service.HasExited) {
                service.StandardInput.Close();
                clean = service.WaitForExit(pendingUpdate == null ? 2500 : 15000) && service.ExitCode == 0;
            }
        } catch (Exception e) {
            if (pendingUpdate != null) UpdateHandoff.Log(Profile, "backend-close", e);
        }
        finally {
            if (job != IntPtr.Zero) CloseHandle(job);
            if (pendingUpdate != null && !clean) {
                pendingUpdate.Dispose();
                pendingUpdate = null;
                Environment.ExitCode = 1;
                UpdateHandoff.Log(Profile, "backend-shutdown", new IOException("unclean exit"));
                MessageBox.Show("本地服务未能正常退出，已取消更新。请重新打开 CoreLatex 后重试。",
                    "CoreLatex", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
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
    [DllImport("shell32.dll", ExactSpelling=true)]
    static extern int SHGetKnownFolderPath(ref Guid id, uint flags, IntPtr token, out IntPtr path);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int cls, byte[] data, uint length);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr obj);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int command);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
}

// The renderer supplies only the intent to install. Both the file location
// and the authenticated service endpoint belong to the native host.
internal sealed class DesktopUpdate : IDisposable {
    private readonly FileStream installer;
    internal readonly string Hash;
    private DesktopUpdate(FileStream file, string hash) { installer = file; Hash = hash; }

    private static string ExpectedHash(string origin, string capability) {
        Uri local;
        if (!Uri.TryCreate(origin, UriKind.Absolute, out local) || origin != "http://127.0.0.1:" + local.Port ||
            String.IsNullOrEmpty(capability))
            throw new InvalidDataException("无法确认本地服务地址。");
        var request = (HttpWebRequest)WebRequest.Create(origin + "/api/desktop/updates/installer");
        request.Method = "GET";
        request.Proxy = null;
        request.AllowAutoRedirect = false;
        request.CachePolicy = new System.Net.Cache.RequestCachePolicy(System.Net.Cache.RequestCacheLevel.NoCacheNoStore);
        request.Timeout = 60000;
        request.ReadWriteTimeout = 15000;
        request.Headers["X-CoreLatex-Window"] = capability;
        const string invalid = "本地服务未能确认安装包的校验值。";
        using (var response = (HttpWebResponse)request.GetResponse()) {
            if (response.StatusCode != HttpStatusCode.OK ||
                !String.Equals(response.ContentType.Split(';')[0].Trim(), "text/plain", StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException(invalid);
            using (var stream = response.GetResponseStream()) {
                var hash = new char[64];
                for (int i = 0; i < hash.Length; ++i) {
                    int c = stream.ReadByte();
                    if (c < 0 || !Uri.IsHexDigit((char)c)) throw new InvalidDataException(invalid);
                    hash[i] = (char)c;
                }
                if (stream.ReadByte() != -1) throw new InvalidDataException(invalid);
                return new string(hash);
            }
        }
    }

    private static void CheckPath(string file) {
        const string invalid = "更新安装包必须位于本机数据目录中，不能使用链接或目录联接。";
        if (file.Length < 3 || file[1] != ':' || file[2] != '\\' ||
            !String.Equals(Path.GetFullPath(file), file, StringComparison.OrdinalIgnoreCase) ||
            (File.GetAttributes(file) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
            throw new IOException(invalid);
        for (var dir = Directory.GetParent(file); dir != null; dir = dir.Parent)
            if ((dir.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException(invalid);
    }

    internal static DesktopUpdate Prepare(string profile, string origin, string capability) {
        string expected;
        try { expected = ExpectedHash(origin, capability); }
        catch (WebException e) {
            var response = e.Response as HttpWebResponse;
            using (response) {
                if (response != null && response.StatusCode == HttpStatusCode.Conflict)
                    throw new IOException("安装包或更新状态已变化。请检查更新状态后重试。", e);
            }
            throw;
        }
        return OpenVerified(profile, expected);
    }

    internal static DesktopUpdate OpenVerified(string profile, string expected) {
        var file = Path.Combine(profile, "data", "updates", "CoreLatex-Setup-x64.exe");
        CheckPath(file);
        // Deny writes and replacement from verification through CreateProcess.
        var input = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read, 131072, FileOptions.SequentialScan);
        try {
            CheckFile(input);
            using (var sha = SHA256.Create()) {
                var hash = BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "");
                if (input.Length == 0 || !String.Equals(hash, expected, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException("安装包校验失败。");
            }
            return new DesktopUpdate(input, expected);
        } catch {
            input.Dispose();
            throw;
        }
    }

    private static void CheckFile(FileStream input) {
        var actual = new StringBuilder(32768);
        if (GetFinalPathNameByHandle(input.SafeFileHandle, actual, actual.Capacity, 0) == 0 ||
            !String.Equals(actual.ToString(), @"\\?\" + input.Name, StringComparison.OrdinalIgnoreCase))
            throw new IOException("安装包位置已发生变化。");
    }

    internal ProcessStartInfo StartInfo() {
        var file = installer.Name;
        CheckPath(file);
        CheckFile(installer);
        return new ProcessStartInfo(file) { UseShellExecute = false, WorkingDirectory = Environment.SystemDirectory };
    }

    public void Dispose() { installer.Dispose(); }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern uint GetFinalPathNameByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle file, StringBuilder path, int capacity, uint flags);
}
