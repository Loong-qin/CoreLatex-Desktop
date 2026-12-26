using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;

// Run with tests/test-host-update.ps1. The "installer" is a text fixture.
// No installed application, WebView profile or real update server is used.
internal static class HostUpdateTests {
    const string Capability = "test-window-capability";
    static string profile, file;

    static void Require(bool ok, string message) {
        if (!ok) throw new Exception(message);
    }

    static void Reject(Action action, string scenario) {
        try { action(); }
        catch (InvalidDataException) { return; }
        catch (IOException) { return; }
        catch (WebException) { return; }
        throw new Exception("Expected rejection: " + scenario);
    }

    static DesktopUpdate Prepare(string body, string type = "text/plain; charset=utf-8", string status = "200 OK") {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = "http://127.0.0.1:" + ((IPEndPoint)listener.LocalEndpoint).Port;
        var reply = Task.Run(() => {
            using (var client = listener.AcceptTcpClient())
            using (var stream = client.GetStream())
            using (var reader = new StreamReader(stream, Encoding.ASCII)) {
                Require(reader.ReadLine() == "GET /api/desktop/updates/installer HTTP/1.1", "Unexpected installer request");
                bool authenticated = false;
                string header;
                while (!String.IsNullOrEmpty(header = reader.ReadLine()))
                    if (header == "X-CoreLatex-Window: " + Capability) authenticated = true;
                Require(authenticated, "Missing window capability");
                var bytes = Encoding.ASCII.GetBytes("HTTP/1.1 " + status + "\r\nContent-Type: " + type +
                    "\r\nContent-Length: " + body.Length + "\r\nConnection: close\r\n" +
                    (status.StartsWith("30") ? "Location: " + origin + "/another-path\r\n" : "") + "\r\n" + body);
                stream.Write(bytes, 0, bytes.Length);
            }
            listener.Stop();
        });
        try { return DesktopUpdate.Prepare(profile, origin, Capability); }
        finally {
            listener.Stop();
            reply.GetAwaiter().GetResult();
        }
    }

    internal static void Run() {
        profile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "更新 测试-" + Guid.NewGuid().ToString("N"));
        var updates = Directory.CreateDirectory(Path.Combine(profile, "data", "updates"));
        file = Path.Combine(updates.FullName, "CoreLatex-Setup-x64.exe");
        try {
            var data = Encoding.UTF8.GetBytes("CoreLatex test fixture");
            string hash;
            using (var sha = SHA256.Create())
                hash = BitConverter.ToString(sha.ComputeHash(data)).Replace("-", "");
            Reject(() => DesktopUpdate.Prepare(profile, "http://127.0.0.1:80/extra", Capability), "non-origin URL");
            Reject(() => Prepare(hash), "missing installer");
            File.WriteAllBytes(file, data);
            Reject(() => Prepare(hash + "\n"), "trailing newline");
            Reject(() => Prepare(hash.Substring(1)), "short digest");
            Reject(() => Prepare(hash.Substring(1) + "z"), "non-hex digest");
            Reject(() => Prepare(new string('0', 64)), "mismatched digest");
            Reject(() => Prepare(hash, "application/json"), "unexpected content type");
            Reject(() => Prepare(hash, "text/plain", "302 Found"), "redirect");
            Reject(() => Prepare(hash, "text/plain", "403 Forbidden"), "failed response");
            Reject(() => Prepare(hash, "text/plain", "409 Conflict"), "installer no longer ready");
            using (var update = Prepare(hash.ToLowerInvariant())) {
                var start = update.StartInfo();
                Require(start.FileName == file && start.Arguments == "" && !start.UseShellExecute &&
                    String.IsNullOrEmpty(start.Verb), "Expected a direct interactive launch without arguments or elevation");
                Reject(() => File.OpenWrite(file).Dispose(), "write while locked");
                Reject(() => File.Move(file, file + ".old"), "replace while locked");
            }
            File.WriteAllText(file, "modified");
            Reject(() => Prepare(hash), "changed file after lock release");
            Console.WriteLine("Desktop update handoff tests passed.");
        } finally {
            File.Delete(file);
            File.Delete(file + ".old");
            updates.Delete();
            Directory.Delete(Path.Combine(profile, "data"));
            Directory.Delete(profile);
        }
    }
}
