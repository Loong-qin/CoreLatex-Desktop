using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

// Both setup and the installed host interpret the selected folder as the
// complete profile. Older ZIP builds keep their original per-user location.
internal static class Locations {
    const string Pointer = ".corelatex-profile";
    const string Installed = ".corelatex-install";
    const string Storage = ".corelatex-storage";
    const string Version = "CoreLatex 1.3.2";
    // The uninstaller owns only these entries, never the whole selected folder.
    static readonly string[] ProgramItems = {
        "runtime", "server", "web", "CoreLatex.exe", "Uninstall.exe", "WebView2Loader.dll",
        "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll",
        "WebView2-LICENSE.txt", "ThirdPartyNotices.txt", "Windows-使用说明.txt", Pointer, Installed
    };
    static readonly string[] ProfileItems = {"data", "WebView2", "temp", "port", Storage};
    static readonly Encoding Utf16 = new UnicodeEncoding(false, false, true);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetLongPathName(string shortName, StringBuilder expanded, int capacity);

    static string LocalPath(string value, string label) {
        const string hint = "请选择本地磁盘上的文件夹，例如 D:\\CoreLatex。";
        if (String.IsNullOrWhiteSpace(value) || value.Length < 3 || value[1] != ':' ||
            !Char.IsLetter(value[0]) || value[2] != '\\' || value.IndexOfAny(new [] {';', '/', '\r', '\n'}) >= 0)
            throw new IOException(label + "无效。" + hint);
        value = value.TrimEnd('\\');
        if (value.Length <= 3) throw new IOException(label + "不能是磁盘根目录。" + hint);
        foreach (var part in value.Substring(3).Split('\\')) {
            if (part.Length == 0 || part.EndsWith(".") || part.EndsWith(" ") ||
                part.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
                throw new IOException(label + "包含无效的文件夹名称。");
        }
        var full = Path.GetFullPath(value);
        var drive = new DriveInfo(full.Substring(0, 3));
        if (!drive.IsReady || (drive.DriveType != DriveType.Fixed && drive.DriveType != DriveType.Removable)
            || !String.Equals(drive.DriveFormat, "NTFS", StringComparison.OrdinalIgnoreCase))
            throw new IOException(label + "需要可用的本机 NTFS 磁盘。");
        // Reject redirected ancestors and 8.3 aliases before comparing paths.
        for (var current = new DirectoryInfo(full); current != null; current = current.Parent) {
            if (File.Exists(current.FullName)) throw new IOException(label + "指向已有文件。");
            if (!current.Exists) continue;
            if ((current.Attributes & FileAttributes.ReparsePoint) != 0)
                throw new IOException(label + "请勿使用符号链接或目录联接。");
            var expanded = new StringBuilder(32768);
            if (GetLongPathName(current.FullName, expanded, expanded.Capacity) == 0 ||
                !String.Equals(expanded.ToString(), current.FullName, StringComparison.OrdinalIgnoreCase))
                throw new IOException(label + "请使用完整路径并确认有权访问。");
        }
        return full;
    }

    static void CheckLayout(string install, string profile) {
        // Sharing a root is fine. Never put documents inside a tree that
        // will be replaced during updates or removed during uninstallation.
        CheckAncestors(profile, install, ProgramItems, Installed, "数据存储位置不能放在程序组件内。");
        CheckAncestors(install, profile, ProfileItems, Storage, "软件安装位置不能放在项目或缓存文件夹内。");
    }

    static void CheckAncestors(string path, string other, string[] items, string marker, string message) {
        for (var current = new DirectoryInfo(path); current.Parent != null; current = current.Parent) {
            if (Array.FindIndex(items, name => String.Equals(current.Name, name, StringComparison.OrdinalIgnoreCase)) < 0)
                continue;
            var parent = current.Parent.FullName;
            if (String.Equals(parent, other, StringComparison.OrdinalIgnoreCase) ||
                File.Exists(Path.Combine(parent, marker)) ||
                (marker == Storage && File.Exists(Path.Combine(parent, "data", ".corelatex-desktop"))))
                throw new IOException(message + "可直接选择同一目录，或使用另一个子目录。");
        }
    }

    // The folder picker can create a new child before the parent is validated.
    // Allow just that branch, validating its contents separately.
    static bool EmptyExcept(string dir, string child) {
        while (Directory.Exists(dir)) {
            string next = null;
            foreach (var entry in Directory.EnumerateFileSystemEntries(dir)) {
                if (next != null) return false;
                next = entry;
            }
            if (next == null) return true;
            if (String.Equals(next, child, StringComparison.OrdinalIgnoreCase)) return true;
            if (!child.StartsWith(next + "\\", StringComparison.OrdinalIgnoreCase)) return false;
            dir = next;
        }
        return true;
    }

    static bool HasEntries(string root, string[] items) {
        bool found = false;
        foreach (var name in items) {
            var path = Path.Combine(root, name);
            if (!Directory.Exists(path) && !File.Exists(path)) continue;
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("所选位置包含重定向的文件或文件夹。请检查 " + path);
            found = true;
        }
        return found;
    }

    static bool RecognizedInstall(string install) {
        var marker = Path.Combine(install, Installed);
        return File.Exists(marker) && File.ReadAllText(marker).StartsWith("CoreLatex 1.", StringComparison.Ordinal);
    }

    static bool RecognizedProfile(string profile) {
        return File.Exists(Path.Combine(profile, Storage)) ||
            File.Exists(Path.Combine(profile, "data", ".corelatex-desktop"));
    }

    static void CheckProfile(string profile, string install, bool addingToApp) {
        bool occupied = HasEntries(profile, ProfileItems);
        if (RecognizedProfile(profile) || (addingToApp && !occupied) || EmptyExcept(profile, install)) return;
        throw new IOException(File.Exists(Path.Combine(profile, ".corelatex-desktop"))
            ? "请选择包含 data 文件夹的上一级 CoreLatex 数据目录。"
            : "数据目录已有其他内容。请选择空文件夹，或选择以前使用的 CoreLatex 数据目录。");
    }

    static void CheckWritable(string folder) {
        var dir = new DirectoryInfo(folder);
        while (!dir.Exists) dir = dir.Parent;
        var probe = Path.Combine(dir.FullName, ".cl-" + Guid.NewGuid().ToString("N"));
        using (new FileStream(probe, FileMode.CreateNew, FileAccess.Write, FileShare.None, 1, FileOptions.DeleteOnClose)) {}
    }

    public static void Validate(string install, string profile) {
        install = LocalPath(install, "软件安装位置");
        profile = LocalPath(profile, "数据存储位置");
        CheckLayout(install, profile);
        // Longest relative filename shipped in the runtime is 157 characters.
        if (install.Length > 101) throw new IOException("安装路径过长。请将软件目录缩短至 101 个字符以内。");
        bool shared = String.Equals(install, profile, StringComparison.OrdinalIgnoreCase);
        bool occupied = HasEntries(install, ProgramItems);
        bool installed = RecognizedInstall(install);
        // After uninstall, a shared directory still contains the retained
        // profile. An existing profile alone never authorizes overwriting binaries.
        if (!installed && !(shared && !occupied && RecognizedProfile(profile)) && !EmptyExcept(install, profile))
            throw new IOException("软件目录已有其他内容。请选择空文件夹，或选择已有 CoreLatex 安装目录。");
        CheckProfile(profile, install, shared && installed);
        CheckWritable(install);
        if (!shared) CheckWritable(profile);
    }

    public static string Resolve(string install, string fallback) {
        var pointer = Path.Combine(install, Pointer);
        if (!File.Exists(pointer)) {
            if (!File.Exists(Path.Combine(install, Installed))) return fallback;
            throw new IOException("安装目录中的数据位置配置缺失，请重新运行安装程序并选择原数据目录。");
        }
        var file = new FileInfo(pointer);
        if (file.Length > 4096 || (file.Attributes & FileAttributes.ReparsePoint) != 0)
            throw new IOException("数据位置配置无效，请修复安装。");
        var profile = LocalPath(File.ReadAllText(pointer, Utf16).TrimEnd('\r','\n'), "数据存储位置");
        install = Path.GetFullPath(install).TrimEnd('\\');
        CheckLayout(install, profile);
        if (!Directory.Exists(profile))
            throw new IOException("无法找到数据目录。请连接原磁盘或在安装程序中重新选择数据目录。\n" + profile);
        CheckProfile(profile, install, false);
        return profile;
    }

    // Never overlay formats, executable files and package indexes from different
    // TeX years. Only the application's runtime\tex is swapped on upgrade.
    // The transaction record lives in this run's private NSIS scratch folder.
    internal static void SwapTex(string install, string scratch, string action) {
        var runtime = Path.Combine(install, "runtime");
        var tex = Path.Combine(runtime, "tex");
        var record = Path.Combine(scratch, "previous-tex.txt");
        if (!RecognizedInstall(install) || !Directory.Exists(runtime)) return;
        if ((File.GetAttributes(runtime) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("运行环境不能使用重定向目录。");
        if (Directory.Exists(tex) && (File.GetAttributes(tex) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("内置 TeX 不能使用重定向目录。");
        if (action == "stage") {
            if (!Directory.Exists(tex)) return;
            string id = Guid.NewGuid().ToString("N").Substring(0, 8);
            var backup = Path.Combine(runtime, id);
            if (Directory.Exists(backup) || File.Exists(record)) throw new IOException("临时目录已占用。");
            Directory.Move(tex, backup);
            try { File.WriteAllText(record, id, Encoding.ASCII); }
            catch { Directory.Move(backup, tex); throw; }
            return;
        }
        if (!File.Exists(record)) return;
        string previous = File.ReadAllText(record);
        if (!System.Text.RegularExpressions.Regex.IsMatch(previous, @"\A[a-f0-9]{8}\z"))
            throw new IOException("安装记录无效。");
        string old = Path.Combine(runtime, previous);
        if (!Directory.Exists(old) || (File.GetAttributes(old) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("上个版本的 TeX 文件夹无效。");
        if (action == "restore") {
            if (Directory.Exists(tex)) Directory.Delete(tex, true);
            Directory.Move(old, tex);
        } else if (action == "finish") {
            if (!File.Exists(Path.Combine(tex, "bin", "windows", "pdflatex.exe")))
                throw new IOException("新版本的 TeX 文件不完整。");
            Directory.Delete(old, true);
        } else throw new IOException("无效的安装步骤。");
        File.Delete(record);
    }

#if DIRECTORY_HELPER
    // Paths travel as UTF-16 data through the installer's private scratch
    // directory. No user-provided folder text becomes command line syntax.
    static void WriteMarker(string name, string value, Encoding encoding) {
        string pending = name + "." + Guid.NewGuid().ToString("N");
        try {
            File.WriteAllText(pending, value, encoding);
            if (File.Exists(name)) File.Replace(pending, name, null);
            else File.Move(pending, name);
        } finally { if (File.Exists(pending)) File.Delete(pending); }
    }

    public static int Main(string[] args) {
        string root = AppDomain.CurrentDomain.BaseDirectory;
        try {
            var paths = File.ReadAllLines(Path.Combine(root, "choices.txt"), Utf16);
            if (paths.Length != 2 || args.Length != 1) throw new IOException("请分别选择软件和数据目录。");
            var install = LocalPath(paths[0], "软件安装位置");
            var profile = LocalPath(paths[1], "数据存储位置");
            Validate(install, profile);
            if (args[0] == "check") return 0;
            if (args[0] == "stage" || args[0] == "restore" || args[0] == "finish") {
                SwapTex(install, root, args[0]);
                return 0;
            }
            if (args[0] == "prepare") {
                Directory.CreateDirectory(install);
                Directory.CreateDirectory(profile);
                CheckWritable(install);
                CheckWritable(profile);
                if (!RecognizedInstall(install)) WriteMarker(Path.Combine(install, Installed), Version, Encoding.ASCII);
                return 0;
            }
            if (args[0] != "commit") return 1;
            if (!File.Exists(Path.Combine(install, "CoreLatex.exe"))) throw new IOException("找不到应用程序文件。");
            WriteMarker(Path.Combine(profile, Storage), Version, Encoding.ASCII);
            WriteMarker(Path.Combine(install, Pointer), profile, Encoding.Unicode);
            WriteMarker(Path.Combine(install, Installed), Version, Encoding.ASCII);
            if (Resolve(install, "") != profile) throw new IOException("无法保存数据目录。");
            return 0;
        } catch (Exception e) {
            try {
                File.WriteAllText(Path.Combine(root, "reason.txt"), e.Message.Replace('\r',' ').Replace('\n',' '), Utf16);
            } catch {}
            return 1;
        }
    }
#endif
}
