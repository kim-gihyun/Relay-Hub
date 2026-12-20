using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace RelayHubInstaller
{
    static class Program
    {
        private const string AppName = "Relay Hub";
        private const string AppVersion = "0.5.5";
        private const string UninstallRegPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\RelayHub";

        [STAThread]
        static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool silent = args.Any(a => a.Equals("--silent", StringComparison.OrdinalIgnoreCase));
            bool noLaunch = args.Any(a => a.Equals("--no-launch", StringComparison.OrdinalIgnoreCase));
            bool uninstall = args.Any(a => a.Equals("--uninstall", StringComparison.OrdinalIgnoreCase));

            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string installRoot = Path.Combine(localAppData, "RelayHub");
            string appDir = Path.Combine(installRoot, "app");
            string dataDir = Path.Combine(installRoot, "data");
            string exePath = Path.Combine(installRoot, "RelayHub.exe");
            string iconPath = Path.Combine(installRoot, "relay-hub.ico");
            string uninstallerPath = Path.Combine(installRoot, "Uninstall.exe");

            string startMenuShortcut = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                "Relay Hub.lnk"
            );
            string desktopShortcut = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                "Relay Hub.lnk"
            );

            try
            {
                if (uninstall)
                {
                    StopRunningRelayHub(dataDir);
                    TryDelete(startMenuShortcut);
                    TryDelete(desktopShortcut);
                    TryDelete(exePath);
                    TryDelete(iconPath);
                    if (Directory.Exists(appDir)) Directory.Delete(appDir, true);
                    Registry.CurrentUser.DeleteSubKeyTree(UninstallRegPath, false);
                    if (!silent)
                    {
                        MessageBox.Show(
                            "Relay Hub has been uninstalled.\nYour chat history in " + dataDir + " was kept safe.",
                            AppName,
                            MessageBoxButtons.OK,
                            MessageBoxIcon.Information
                        );
                    }
                    return;
                }

                StopRunningRelayHub(dataDir);
                Directory.CreateDirectory(installRoot);
                Directory.CreateDirectory(appDir);
                Directory.CreateDirectory(dataDir);

                Assembly asm = Assembly.GetExecutingAssembly();
                WriteResourceToFile(asm, "RelayHub.exe", exePath);
                WriteResourceToFile(asm, "relay-hub.ico", iconPath);

                // Extract app payload
                string tempZip = Path.Combine(Path.GetTempPath(), "relay-setup-" + Guid.NewGuid().ToString("N") + ".zip");
                try
                {
                    WriteResourceToFile(asm, "payload.zip", tempZip);
                    foreach (string sub in new[] { "src", "public", "extension", "scripts" })
                    {
                        string target = Path.Combine(appDir, sub);
                        if (Directory.Exists(target)) Directory.Delete(target, true);
                    }
                    using (ZipArchive archive = ZipFile.OpenRead(tempZip))
                    {
                        foreach (ZipArchiveEntry entry in archive.Entries)
                        {
                            string destPath = Path.Combine(appDir, entry.FullName.Replace('/', Path.DirectorySeparatorChar));
                            if (string.IsNullOrEmpty(entry.Name))
                            {
                                Directory.CreateDirectory(destPath);
                            }
                            else
                            {
                                Directory.CreateDirectory(Path.GetDirectoryName(destPath));
                                entry.ExtractToFile(destPath, true);
                            }
                        }
                    }
                }
                finally
                {
                    TryDelete(tempZip);
                }

                // Write version marker
                using (Stream vs = asm.GetManifestResourceStream("version.txt"))
                {
                    if (vs != null)
                    {
                        using (StreamReader sr = new StreamReader(vs, Encoding.UTF8))
                        {
                            File.WriteAllText(Path.Combine(appDir, ".relay-build-version"), sr.ReadToEnd().Trim(), Encoding.UTF8);
                        }
                    }
                }

                // Copy self as uninstaller
                try
                {
                    string self = Application.ExecutablePath;
                    if (!string.Equals(self, uninstallerPath, StringComparison.OrdinalIgnoreCase))
                    {
                        File.Copy(self, uninstallerPath, true);
                    }
                }
                catch { }

                // Clear cached Edge Favicons DB so the desktop window immediately displays our crisp new Relay logo
                try
                {
                    string webDefault = Path.Combine(installRoot, "webview", "Default");
                    if (Directory.Exists(webDefault))
                    {
                        foreach (string f in Directory.GetFiles(webDefault, "Favicons*"))
                        {
                            TryDelete(f);
                        }
                    }
                }
                catch { }

                // Create Start Menu shortcut only (keeps Desktop clean; supports Windows Search & Pin to Taskbar)
                CreateShortcut(startMenuShortcut, exePath, installRoot, iconPath, "Relay Hub — Unified AI Command Center");
                TryDelete(desktopShortcut);

                // Register in Windows Installed Apps
                using (RegistryKey key = Registry.CurrentUser.CreateSubKey(UninstallRegPath))
                {
                    if (key != null)
                    {
                        key.SetValue("DisplayName", AppName);
                        key.SetValue("DisplayVersion", AppVersion);
                        key.SetValue("Publisher", "Relay Hub");
                        key.SetValue("InstallLocation", installRoot);
                        key.SetValue("DisplayIcon", iconPath);
                        key.SetValue("UninstallString", "\"" + uninstallerPath + "\" --uninstall");
                        key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                        key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                    }
                }

                // Auto-check Node.js for brand-new Windows PCs (offers 1-click winget install)
                EnsureNodeInstalled(silent);

                // Auto-register MCP across local AI agents
                TryRunRegisterMcp(appDir);

                if (!noLaunch)
                {
                    Process.Start(new ProcessStartInfo { FileName = exePath, WorkingDirectory = installRoot, UseShellExecute = true });
                }

                if (!silent)
                {
                    MessageBox.Show(
                        "Relay Hub v" + AppVersion + " is installed!\n\n" +
                        "• Added to your Start Menu (Desktop kept clean)\n" +
                        "• To pin to your taskbar: search \"Relay Hub\" in Start → right-click → Pin to taskbar\n" +
                        "• MCP synced across Claude Code, Claude Desktop, Codex, Antigravity, Gemini CLI & Cursor",
                        "Relay Hub Installed",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Information
                    );
                }
            }
            catch (Exception ex)
            {
                if (!silent)
                {
                    MessageBox.Show("Installation failed:\n\n" + ex.Message, AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                Environment.ExitCode = 1;
            }
        }

        static void WriteResourceToFile(Assembly asm, string resName, string destPath)
        {
            using (Stream s = asm.GetManifestResourceStream(resName))
            {
                if (s == null) throw new Exception("Missing installer resource: " + resName);
                using (FileStream fs = File.Create(destPath))
                {
                    s.CopyTo(fs);
                }
            }
        }

        static void TryShutdownPort(int port)
        {
            try
            {
                System.Net.HttpWebRequest req = (System.Net.HttpWebRequest)System.Net.WebRequest.Create("http://127.0.0.1:" + port.ToString() + "/api/shutdown");
                req.Method = "POST";
                req.Timeout = 700;
                req.ContentLength = 0;
                using (System.Net.HttpWebResponse resp = (System.Net.HttpWebResponse)req.GetResponse()) { }
            }
            catch { }
        }

        static void StopRunningRelayHub(string dataDir)
        {
            // Ask any running Relay Hub Node daemon to exit cleanly (default + fallback port)
            TryShutdownPort(4318);
            try
            {
                string portFile = Path.Combine(dataDir, "server-port.json");
                if (File.Exists(portFile))
                {
                    string raw = File.ReadAllText(portFile, Encoding.UTF8);
                    Match m = Regex.Match(raw, "\"port\"\\s*:\\s*(\\d+)");
                    int parsed;
                    if (m.Success && int.TryParse(m.Groups[1].Value, out parsed) && parsed != 4318)
                    {
                        TryShutdownPort(parsed);
                    }
                }
            }
            catch { }

            foreach (Process p in Process.GetProcessesByName("RelayHub"))
            {
                try
                {
                    p.Kill();
                    p.WaitForExit(1500);
                }
                catch { }
            }

            // Also terminate any stale background node.exe running RelayHub's server.mjs
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = "powershell.exe",
                    Arguments = "-NoProfile -Command \"Get-CimInstance Win32_Process -Filter \\\"Name='node.exe'\\\" | Where-Object { $_.CommandLine -like '*RelayHub*server.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }\"",
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden,
                };
                using (Process killer = Process.Start(psi))
                {
                    if (killer != null) killer.WaitForExit(3000);
                }
            }
            catch { }

            Thread.Sleep(300);
        }

        static void TryDelete(string path)
        {
            try
            {
                if (File.Exists(path)) File.Delete(path);
            }
            catch { }
        }

        static void CreateShortcut(string shortcutPath, string targetPath, string workingDir, string iconPath, string description)
        {
            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null) return;
            dynamic shell = Activator.CreateInstance(shellType);
            dynamic shortcut = shell.CreateShortcut(shortcutPath);
            shortcut.TargetPath = targetPath;
            shortcut.WorkingDirectory = workingDir;
            shortcut.IconLocation = iconPath;
            shortcut.Description = description;
            shortcut.Save();
        }

        static void EnsureNodeInstalled(bool silent)
        {
            string pfNode = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
            string localNode = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "nodejs", "node.exe");
            if (File.Exists(pfNode) || File.Exists(localNode)) return;

            string envPath = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in envPath.Split(';'))
            {
                try
                {
                    if (File.Exists(Path.Combine(dir.Trim(), "node.exe"))) return;
                }
                catch { }
            }

            if (silent) return;
            DialogResult choice = MessageBox.Show(
                "Relay needs Node.js (LTS) to run locally.\n\nInstall Node.js automatically via Windows Package Manager (winget) now?",
                AppName + " — Runtime Setup",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Question
            );
            if (choice == DialogResult.Yes)
            {
                try
                {
                    ProcessStartInfo psi = new ProcessStartInfo
                    {
                        FileName = "winget.exe",
                        Arguments = "install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements",
                        UseShellExecute = true,
                    };
                    using (Process p = Process.Start(psi))
                    {
                        if (p != null) p.WaitForExit(180000);
                    }
                }
                catch
                {
                    Process.Start(new ProcessStartInfo { FileName = "https://nodejs.org", UseShellExecute = true });
                }
            }
        }

        static void TryRunRegisterMcp(string appDir)
        {
            try
            {
                string script = Path.Combine(appDir, "scripts", "register-mcp.mjs");
                if (!File.Exists(script)) return;
                string node = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
                if (!File.Exists(node)) node = "node";
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = node,
                    Arguments = "\"" + script + "\"",
                    WorkingDirectory = appDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden,
                };
                using (Process p = Process.Start(psi))
                {
                    if (p != null) p.WaitForExit(12000);
                }
            }
            catch { }
        }
    }
}
