using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net;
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
        // Replaced with the package.json version by scripts/build-exe.mjs (in a temp copy).
        private const string AppVersion = "/*__RELAY_VERSION__*/";
        private const string UninstallRegPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\RelayHub";
        private const int DefaultPort = 4318;
        private static readonly Version MinNodeVersion = new Version(22, 13, 0);
        private static readonly Regex TokenPattern = new Regex("^[a-f0-9]{48,128}$");

        [STAThread]
        static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool silent = args.Any(a => a.Equals("--silent", StringComparison.OrdinalIgnoreCase));
            bool noLaunch = args.Any(a => a.Equals("--no-launch", StringComparison.OrdinalIgnoreCase));
            bool uninstall = args.Any(a => a.Equals("--uninstall", StringComparison.OrdinalIgnoreCase));
            bool allowDowngrade = args.Any(a => a.Equals("--allow-downgrade", StringComparison.OrdinalIgnoreCase));

            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string installRoot = Path.Combine(localAppData, "RelayHub");
            string appDir = Path.Combine(installRoot, "app");
            string dataDir = Path.Combine(installRoot, "data");
            string webviewDir = Path.Combine(installRoot, "webview");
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
                    RunUninstall(silent, installRoot, appDir, dataDir, webviewDir, exePath, iconPath,
                        uninstallerPath, startMenuShortcut, desktopShortcut);
                    return;
                }

                // ---- Version / downgrade guard ----
                string installedVersionText = ReadInstalledDisplayVersion();
                Version newVersion = ParseVersion(AppVersion);
                Version installedVersion = ParseVersion(installedVersionText);
                if (!allowDowngrade && newVersion != null && installedVersion != null && newVersion < installedVersion)
                {
                    if (!silent)
                    {
                        MessageBox.Show(
                            "Relay Hub " + installedVersionText + " is already installed, which is newer than this installer (" + AppVersion + ").\n\n" +
                            "Nothing was changed. To install the older version anyway, run this installer with --allow-downgrade.",
                            AppName,
                            MessageBoxButtons.OK,
                            MessageBoxIcon.Warning
                        );
                    }
                    Environment.ExitCode = 2;
                    return;
                }

                bool isUpdate = installedVersionText != null || File.Exists(Path.Combine(appDir, "src", "server.mjs"));

                StopRunningRelayHub(installRoot, dataDir, exePath);
                Directory.CreateDirectory(installRoot);
                Directory.CreateDirectory(appDir);
                Directory.CreateDirectory(dataDir);

                Assembly asm = Assembly.GetExecutingAssembly();
                WriteResourceToFile(asm, "RelayHub.exe", exePath);
                WriteResourceToFile(asm, "relay-hub.ico", iconPath);

                // Extract app payload (whole app\ is replaced; data\ is never touched)
                string tempZip = Path.Combine(Path.GetTempPath(), "relay-setup-" + Guid.NewGuid().ToString("N") + ".zip");
                try
                {
                    WriteResourceToFile(asm, "payload.zip", tempZip);
                    WipeDirectoryContents(appDir);
                    ExtractZipSafely(tempZip, appDir);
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

                // Clear cached Edge Favicons DB so the desktop window immediately displays the Relay logo
                try
                {
                    string webDefault = Path.Combine(webviewDir, "Default");
                    if (Directory.Exists(webDefault))
                    {
                        foreach (string f in Directory.GetFiles(webDefault, "Favicons*"))
                        {
                            TryDelete(f);
                        }
                    }
                }
                catch { }

                // Start Menu shortcut only (keeps Desktop clean; supports Windows Search & Pin to Taskbar)
                bool shortcutOk = true;
                try
                {
                    CreateShortcut(startMenuShortcut, exePath, installRoot, iconPath, "Relay Hub — Unified AI Command Center");
                }
                catch { shortcutOk = false; }
                TryDelete(desktopShortcut);

                // Register in Windows Installed Apps
                using (RegistryKey key = Registry.CurrentUser.CreateSubKey(UninstallRegPath))
                {
                    if (key != null)
                    {
                        key.SetValue("DisplayName", AppName);
                        if (newVersion != null) key.SetValue("DisplayVersion", AppVersion);
                        key.SetValue("Publisher", "Relay Hub");
                        key.SetValue("InstallLocation", installRoot);
                        key.SetValue("DisplayIcon", iconPath);
                        key.SetValue("UninstallString", "\"" + uninstallerPath + "\" --uninstall");
                        key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                        key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                    }
                }

                // Node.js >= 22.13 (offers a 1-click winget install when missing or too old)
                string nodeNote;
                string node = EnsureNodeInstalled(silent, out nodeNote);

                // MCP: a fresh install changes nothing in other apps (the first-run wizard asks
                // for consent). An update only refreshes entries that are already registered.
                string mcpNote = null;
                if (isUpdate)
                {
                    if (node != null)
                    {
                        string stdout;
                        bool ok = RunRegisterMcp(node, appDir, dataDir, "--refresh", out stdout);
                        List<string> refreshed = ResultLabels(stdout, new[] { "updated", "unchanged" });
                        if (ok && refreshed.Count > 0)
                            mcpNote = "• MCP connection kept up to date in: " + string.Join(", ", refreshed.ToArray());
                        else if (!ok)
                            mcpNote = "• Could not refresh existing MCP entries in other apps (you can re-sync from Relay's Connect screen).";
                    }
                    else
                    {
                        mcpNote = "• Existing MCP entries in other apps were not refreshed because Node.js was not found.";
                    }
                }
                else
                {
                    mcpNote = "• No other apps were changed. Relay will ask before connecting to your AI apps.";
                }

                if (!noLaunch)
                {
                    Process.Start(new ProcessStartInfo { FileName = exePath, WorkingDirectory = installRoot, UseShellExecute = true });
                }

                if (!silent)
                {
                    StringBuilder msg = new StringBuilder();
                    msg.Append("Relay Hub");
                    if (newVersion != null) msg.Append(" v" + AppVersion);
                    msg.Append(isUpdate ? " has been updated.\n\n" : " is installed.\n\n");
                    if (shortcutOk)
                    {
                        msg.Append("• Added to your Start Menu (Desktop kept clean)\n");
                        msg.Append("• To pin to your taskbar: search \"Relay Hub\" in Start, right-click, Pin to taskbar\n");
                    }
                    else
                    {
                        msg.Append("• The Start Menu shortcut could not be created. Start Relay from " + exePath + "\n");
                    }
                    if (!string.IsNullOrEmpty(nodeNote)) msg.Append(nodeNote + "\n");
                    if (!string.IsNullOrEmpty(mcpNote)) msg.Append(mcpNote + "\n");
                    MessageBox.Show(
                        msg.ToString().TrimEnd(),
                        isUpdate ? "Relay Hub Updated" : "Relay Hub Installed",
                        MessageBoxButtons.OK,
                        node != null ? MessageBoxIcon.Information : MessageBoxIcon.Warning
                    );
                }
            }
            catch (Exception ex)
            {
                if (!silent)
                {
                    MessageBox.Show((uninstall ? "Uninstall failed:\n\n" : "Installation failed:\n\n") + ex.Message, AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                Environment.ExitCode = 1;
            }
        }

        // ------------------------------------------------------------------------------------
        // Uninstall
        // ------------------------------------------------------------------------------------

        static void RunUninstall(bool silent, string installRoot, string appDir, string dataDir, string webviewDir,
            string exePath, string iconPath, string uninstallerPath, string startMenuShortcut, string desktopShortcut)
        {
            List<string> problems = new List<string>();
            List<string> done = new List<string>();

            // Never keep the install folder busy as our own working directory.
            try { Directory.SetCurrentDirectory(Path.GetTempPath()); } catch { }

            // (a) Stop Relay gracefully (then forcefully, exact install path only)
            try { StopRunningRelayHub(installRoot, dataDir, exePath); }
            catch (Exception ex) { problems.Add("Could not stop Relay: " + ex.Message); }

            // (b) Remove relay-hub from other apps' MCP settings BEFORE app\ is deleted
            try
            {
                string script = Path.Combine(appDir, "scripts", "register-mcp.mjs");
                string tooOld;
                string node = FindNodeExecutable(out tooOld, true);
                if (!File.Exists(script))
                {
                    AddManualMcpHint(problems, "Relay's MCP clean-up script was missing.");
                }
                else if (node == null)
                {
                    AddManualMcpHint(problems, "Node.js was not found, so Relay could not remove its MCP entries from other apps.");
                }
                else
                {
                    string stdout;
                    bool ok = RunRegisterMcp(node, appDir, dataDir, "--unregister", out stdout);
                    List<string> removed = ResultLabels(stdout, new[] { "removed" });
                    List<string> failed = ResultLabels(stdout, new[] { "failed", "skipped" });
                    if (!ok) AddManualMcpHint(problems, "Relay's MCP clean-up did not finish.");
                    else
                    {
                        if (removed.Count > 0) done.Add("Removed Relay's MCP entry from: " + string.Join(", ", removed.ToArray()));
                        if (failed.Count > 0) AddManualMcpHint(problems, "Some app settings could not be cleaned automatically (" + string.Join(", ", failed.ToArray()) + ").");
                    }
                }
            }
            catch (Exception ex) { AddManualMcpHint(problems, "MCP clean-up failed: " + ex.Message); }

            // Shortcuts / launcher / icon
            foreach (string f in new[] { startMenuShortcut, desktopShortcut, exePath, iconPath })
            {
                try { if (File.Exists(f)) File.Delete(f); }
                catch (Exception ex) { problems.Add("Could not delete " + f + ": " + ex.Message); }
            }

            // App payload and (c) the app window's browser profile
            foreach (string dir in new[] { appDir, webviewDir })
            {
                try { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
                catch (Exception ex) { problems.Add("Could not fully delete " + dir + ": " + ex.Message); }
            }

            // (e) Personal data: ask (default No); silent mode always keeps it
            bool deleteData = false;
            if (!silent && Directory.Exists(dataDir))
            {
                DialogResult answer = MessageBox.Show(
                    "Also delete your Relay chats, memories, saved API keys and logs?\n\n" + dataDir + "\n\nChoose No to keep them (for example, to reinstall later).",
                    AppName + " — Uninstall",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question,
                    MessageBoxDefaultButton.Button2
                );
                deleteData = answer == DialogResult.Yes;
            }
            bool dataKept = Directory.Exists(dataDir);
            if (deleteData)
            {
                try
                {
                    Directory.Delete(dataDir, true);
                    dataKept = false;
                    done.Add("Deleted your Relay data.");
                }
                catch (Exception ex)
                {
                    dataKept = Directory.Exists(dataDir);
                    problems.Add("Could not fully delete " + dataDir + ": " + ex.Message);
                }
            }

            // (d) Registry uninstall entry last
            try { Registry.CurrentUser.DeleteSubKeyTree(UninstallRegPath, false); }
            catch (Exception ex) { problems.Add("Could not remove the Installed Apps entry: " + ex.Message); }

            // (f) Uninstall.exe (and the empty folder when nothing is kept) after we exit
            try { ScheduleSelfCleanup(uninstallerPath, installRoot, !dataKept); }
            catch { }

            if (!silent)
            {
                StringBuilder msg = new StringBuilder("Relay Hub has been uninstalled.");
                foreach (string d in done) msg.Append("\n• " + d);
                if (dataKept) msg.Append("\n• Your chats, memories and settings were kept in " + dataDir);
                if (problems.Count > 0)
                {
                    msg.Append("\n\nSome items need attention:");
                    foreach (string p in problems) msg.Append("\n• " + p);
                }
                MessageBox.Show(msg.ToString(), AppName, MessageBoxButtons.OK,
                    problems.Count > 0 ? MessageBoxIcon.Warning : MessageBoxIcon.Information);
            }
        }

        static void AddManualMcpHint(List<string> problems, string reason)
        {
            List<string> files = FindConfigsMentioningRelay();
            if (files.Count == 0)
            {
                problems.Add(reason + " No remaining \"relay-hub\" entries were found.");
                return;
            }
            problems.Add(reason + " Remove the \"relay-hub\" MCP entry by hand from:\n    " + string.Join("\n    ", files.ToArray()));
        }

        /// Same app config paths as scripts/register-mcp.mjs, filtered to files that mention relay-hub.
        static List<string> FindConfigsMentioningRelay()
        {
            string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            string appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            string[] paths = new[]
            {
                Path.Combine(home, ".claude.json"),
                Path.Combine(appData, "Claude", "claude_desktop_config.json"),
                Path.Combine(home, ".codex", "config.toml"),
                Path.Combine(home, ".gemini", "config", "mcp_config.json"),
                Path.Combine(home, ".gemini", "settings.json"),
                Path.Combine(home, ".cursor", "mcp.json"),
            };
            List<string> hits = new List<string>();
            foreach (string p in paths)
            {
                try
                {
                    if (File.Exists(p) && File.ReadAllText(p, Encoding.UTF8).Contains("relay-hub")) hits.Add(p);
                }
                catch { }
            }
            return hits;
        }

        static void ScheduleSelfCleanup(string uninstallerPath, string installRoot, bool removeFolder)
        {
            string self = Application.ExecutablePath;
            bool selfIsUninstaller = string.Equals(Path.GetFullPath(self), Path.GetFullPath(uninstallerPath), StringComparison.OrdinalIgnoreCase);
            if (!selfIsUninstaller)
            {
                TryDelete(uninstallerPath);
                if (!removeFolder) return;
            }
            // Paths travel as environment variables so no path text is parsed by cmd.exe as syntax.
            // rmdir without /s only removes the folder if it is empty.
            string script = "ping 127.0.0.1 -n 3 >nul";
            if (selfIsUninstaller) script += " & del /f /q \"%RELAYHUB_UNINSTALLER%\"";
            if (removeFolder) script += " & rmdir \"%RELAYHUB_ROOT%\"";
            ProcessStartInfo psi = new ProcessStartInfo
            {
                FileName = Path.Combine(Environment.SystemDirectory, "cmd.exe"),
                Arguments = "/d /c " + script,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
                WorkingDirectory = Path.GetTempPath(),
            };
            psi.EnvironmentVariables["RELAYHUB_UNINSTALLER"] = uninstallerPath;
            psi.EnvironmentVariables["RELAYHUB_ROOT"] = installRoot;
            Process.Start(psi);
        }

        // ------------------------------------------------------------------------------------
        // Helpers
        // ------------------------------------------------------------------------------------

        static string ReadInstalledDisplayVersion()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(UninstallRegPath))
                {
                    if (key == null) return null;
                    object v = key.GetValue("DisplayVersion");
                    return v == null ? null : v.ToString();
                }
            }
            catch { return null; }
        }

        /// "0.8.0", "v0.8.0", "0.8.0-beta.1" -> 0.8.0. Null when not a version (e.g. unbuilt placeholder).
        static Version ParseVersion(string text)
        {
            if (string.IsNullOrEmpty(text)) return null;
            string s = text.Trim().TrimStart('v', 'V');
            int cut = s.IndexOfAny(new[] { '-', '+', ' ' });
            if (cut >= 0) s = s.Substring(0, cut);
            Version v;
            if (!Version.TryParse(s, out v)) return null;
            return new Version(v.Major, v.Minor, Math.Max(0, v.Build));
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

        static void WipeDirectoryContents(string dir)
        {
            if (!Directory.Exists(dir)) return;
            foreach (string sub in Directory.GetDirectories(dir))
            {
                try { Directory.Delete(sub, true); } catch { }
            }
            foreach (string file in Directory.GetFiles(dir))
            {
                try { File.Delete(file); } catch { }
            }
        }

        static void ExtractZipSafely(string zipPath, string destDir)
        {
            string rootFull = Path.GetFullPath(destDir).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            using (ZipArchive archive = ZipFile.OpenRead(zipPath))
            {
                foreach (ZipArchiveEntry entry in archive.Entries)
                {
                    string destPath = Path.GetFullPath(Path.Combine(destDir, entry.FullName.Replace('/', Path.DirectorySeparatorChar)));
                    if (!destPath.StartsWith(rootFull, StringComparison.OrdinalIgnoreCase))
                    {
                        continue; // zip-slip guard: never write outside app\
                    }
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

        static int ReadPortFile(string dataDir)
        {
            try
            {
                string portFile = Path.Combine(dataDir, "server-port.json");
                if (File.Exists(portFile))
                {
                    Match m = Regex.Match(File.ReadAllText(portFile, Encoding.UTF8), "\"port\"\\s*:\\s*(\\d+)");
                    int parsed;
                    if (m.Success && int.TryParse(m.Groups[1].Value, out parsed) && parsed >= 1024 && parsed <= 65535) return parsed;
                }
            }
            catch { }
            return 0;
        }

        static string ReadAuthToken(string dataDir)
        {
            try
            {
                string p = Path.Combine(dataDir, "auth-token");
                if (!File.Exists(p)) return null;
                string t = File.ReadAllText(p, Encoding.UTF8).Trim();
                return TokenPattern.IsMatch(t) ? t : null;
            }
            catch { return null; }
        }

        static HttpWebRequest CreateRequest(int port, string apiPath, string method, int timeoutMs)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port.ToString() + apiPath);
            req.Method = method;
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            req.Proxy = null;
            req.KeepAlive = false;
            if (method == "POST") req.ContentLength = 0;
            return req;
        }

        /// What only this install's server can answer to `challenge`: it has to know the access key.
        /// The port is part of it, so an answer passed on from another port does not count.
        static string HealthProof(string token, int port, string challenge)
        {
            using (var mac = new System.Security.Cryptography.HMACSHA256(Encoding.UTF8.GetBytes(token)))
            {
                byte[] sum = mac.ComputeHash(Encoding.UTF8.GetBytes("relay-health-v1:" + port.ToString() + ":" + challenge));
                return BitConverter.ToString(sum).Replace("-", "").ToLowerInvariant();
            }
        }

        static string NewChallenge()
        {
            byte[] raw = new byte[24];
            using (var rng = System.Security.Cryptography.RandomNumberGenerator.Create()) rng.GetBytes(raw);
            return BitConverter.ToString(raw).Replace("-", "").ToLowerInvariant();
        }

        /// Asking Windows takes milliseconds. Connecting to a port where nobody listens takes
        /// Windows about two seconds to give up on.
        static bool PortHasListener(int port)
        {
            try
            {
                foreach (IPEndPoint ep in System.Net.NetworkInformation.IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners())
                {
                    if (ep.Port == port) return true;
                }
                return false;
            }
            catch { return true; }
        }

        static string GetHealth(int port, string query)
        {
            try
            {
                if (!PortHasListener(port)) return null;
                HttpWebRequest req = CreateRequest(port, "/api/health" + query, "GET", 800);
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    string body = sr.ReadToEnd();
                    return resp.StatusCode == HttpStatusCode.OK && body.Contains("\"app\":\"relay-hub\"") ? body : null;
                }
            }
            catch { return null; }
        }

        static bool IsRelayHealthy(int port)
        {
            return GetHealth(port, "") != null;
        }

        /// The access key only goes to a server that proves it already knows it.
        static bool IsThisInstall(int port, string token)
        {
            if (string.IsNullOrEmpty(token)) return false;
            string challenge = NewChallenge();
            string body = GetHealth(port, "?challenge=" + challenge);
            return body != null && body.Contains("\"proof\":\"" + HealthProof(token, port, challenge) + "\"");
        }

        /// POST /api/shutdown to this install's server. An older one that cannot prove itself is not
        /// sent the key; step 3 of StopRunningRelayHub ends it by its program path instead.
        static void TryShutdownPort(int port, string token)
        {
            if (port <= 0 || !IsThisInstall(port, token)) return;
            try
            {
                HttpWebRequest req = CreateRequest(port, "/api/shutdown", "POST", 1500);
                req.Headers["Authorization"] = "Bearer " + token;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse()) { }
            }
            catch { }
            Stopwatch sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < 3000 && IsRelayHealthy(port)) Thread.Sleep(150);
        }

        static void StopRunningRelayHub(string installRoot, string dataDir, string exePath)
        {
            // 1. Ask the Relay server to exit cleanly (default + recorded port)
            string token = ReadAuthToken(dataDir);
            int recorded = ReadPortFile(dataDir);
            TryShutdownPort(DefaultPort, token);
            if (recorded != DefaultPort) TryShutdownPort(recorded, token);

            // 2. Close the installed launcher (tray app) only - not some other RelayHub.exe
            string exeFull = Path.GetFullPath(exePath);
            foreach (Process p in Process.GetProcessesByName("RelayHub"))
            {
                try
                {
                    string path = p.MainModule.FileName;
                    if (!string.Equals(Path.GetFullPath(path), exeFull, StringComparison.OrdinalIgnoreCase)) continue;
                    p.Kill();
                    p.WaitForExit(1500);
                }
                catch { }
            }

            // 3. Stale node.exe still running exactly this install's server.mjs (a developer checkout
            //    elsewhere is never matched). The path is passed via the environment, not the script text.
            try
            {
                string serverPath = Path.Combine(installRoot, "app", "src", "server.mjs");
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = "powershell.exe",
                    Arguments = "-NoProfile -NonInteractive -Command \"$t = $env:RELAYHUB_SERVER_PATH.ToLowerInvariant(); Get-CimInstance Win32_Process -Filter \\\"Name='node.exe'\\\" | Where-Object { $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains($t) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }\"",
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden,
                };
                psi.EnvironmentVariables["RELAYHUB_SERVER_PATH"] = serverPath;
                using (Process killer = Process.Start(psi))
                {
                    if (killer != null) killer.WaitForExit(5000);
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
            if (shellType == null) throw new Exception("WScript.Shell is not available");
            dynamic shell = Activator.CreateInstance(shellType);
            dynamic shortcut = shell.CreateShortcut(shortcutPath);
            shortcut.TargetPath = targetPath;
            shortcut.WorkingDirectory = workingDir;
            shortcut.IconLocation = iconPath;
            shortcut.Description = description;
            shortcut.Save();
        }

        // ------------------------------------------------------------------------------------
        // Node.js
        // ------------------------------------------------------------------------------------

        static Version GetNodeVersion(string nodeExe)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = nodeExe,
                    Arguments = "-p process.versions.node",
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                };
                using (Process p = Process.Start(psi))
                {
                    if (p == null) return null;
                    if (!p.WaitForExit(5000))
                    {
                        try { p.Kill(); } catch { }
                        return null;
                    }
                    Version v;
                    if (Version.TryParse(p.StandardOutput.ReadToEnd().Trim(), out v)) return v;
                }
            }
            catch { }
            return null;
        }

        static List<string> NodeCandidates()
        {
            List<string> list = new List<string>();
            list.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"));
            list.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "nodejs", "node.exe"));
            list.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "nodejs", "node.exe"));
            // PATH of this process plus the persisted user/machine PATH (a fresh winget install
            // updates the registry, not our environment block).
            string[] paths = new[]
            {
                Environment.GetEnvironmentVariable("PATH") ?? "",
                Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.User) ?? "",
                Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.Machine) ?? "",
            };
            foreach (string envPath in paths)
            {
                foreach (string dir in envPath.Split(';'))
                {
                    try
                    {
                        string d = Environment.ExpandEnvironmentVariables(dir.Trim().Trim('"'));
                        if (d.Length > 0) list.Add(Path.Combine(d, "node.exe"));
                    }
                    catch { }
                }
            }
            return list;
        }

        /// Same rule as the launcher: newest node.exe >= 22.13. If only older ones exist, returns null
        /// and reports the newest version seen. anyVersion: fall back to any runnable node (used for
        /// the MCP clean-up script, which does not need node:sqlite).
        static string FindNodeExecutable(out string tooOldVersion, bool anyVersion)
        {
            tooOldVersion = null;
            string best = null;
            Version bestVersion = null;
            string newestPath = null;
            Version newestSeen = null;
            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string path in NodeCandidates())
            {
                string full;
                try { full = Path.GetFullPath(path); } catch { continue; }
                if (!seen.Add(full) || !File.Exists(full)) continue;
                Version v = GetNodeVersion(full);
                if (v == null) continue;
                if (newestSeen == null || v > newestSeen) { newestSeen = v; newestPath = full; }
                if (v >= MinNodeVersion && (bestVersion == null || v > bestVersion)) { best = full; bestVersion = v; }
            }
            if (best != null) return best;
            if (newestSeen != null) tooOldVersion = newestSeen.ToString();
            return anyVersion ? newestPath : null;
        }

        /// Returns a usable node.exe (>= 22.13) or null; note describes the outcome for the final dialog.
        static string EnsureNodeInstalled(bool silent, out string note)
        {
            note = null;
            string tooOld;
            string node = FindNodeExecutable(out tooOld, false);
            if (node != null) return node;

            string problem = tooOld != null
                ? "Relay Hub needs Node.js 22.13 or newer. You have " + tooOld + "."
                : "Relay Hub needs Node.js 22.13 or newer, and Node.js was not found.";
            string manual = "Install the current LTS from https://nodejs.org and start Relay Hub again.";

            if (silent)
            {
                note = "• " + problem + " " + manual;
                return null;
            }

            DialogResult choice = MessageBox.Show(
                problem + "\n\nInstall the current Node.js LTS automatically with Windows Package Manager (winget) now?",
                AppName + " — Runtime Setup",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Question
            );
            if (choice != DialogResult.Yes)
            {
                note = "• " + problem + " " + manual;
                return null;
            }

            string wingetResult;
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
                    if (p == null) wingetResult = "winget could not be started.";
                    else if (!p.WaitForExit(600000)) wingetResult = "winget is still running.";
                    else if (p.ExitCode != 0) wingetResult = "winget finished with error code " + p.ExitCode.ToString() + ".";
                    else wingetResult = null;
                }
            }
            catch
            {
                wingetResult = "Windows Package Manager (winget) is not available on this PC.";
                try { Process.Start(new ProcessStartInfo { FileName = "https://nodejs.org", UseShellExecute = true }); } catch { }
            }

            // Re-resolve: winget puts node in Program Files\nodejs and updates the persisted PATH.
            node = FindNodeExecutable(out tooOld, false);
            if (node != null)
            {
                note = "• Node.js " + GetNodeVersion(node) + " is ready.";
                return node;
            }
            note = "• Node.js could not be set up automatically" + (wingetResult != null ? " (" + wingetResult + ")" : "") + ". " + manual;
            return null;
        }

        // ------------------------------------------------------------------------------------
        // MCP registration script
        // ------------------------------------------------------------------------------------

        static bool RunRegisterMcp(string node, string appDir, string dataDir, string modeArg, out string stdout)
        {
            stdout = "";
            string script = Path.Combine(appDir, "scripts", "register-mcp.mjs");
            if (!File.Exists(script) || string.IsNullOrEmpty(node)) return false;
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = node,
                    Arguments = "\"" + script + "\" " + modeArg,
                    WorkingDirectory = appDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8,
                };
                psi.EnvironmentVariables["RELAY_DATA_DIR"] = dataDir;
                StringBuilder sb = new StringBuilder();
                using (Process p = new Process())
                {
                    p.StartInfo = psi;
                    p.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e)
                    {
                        if (e.Data != null) lock (sb) { sb.AppendLine(e.Data); }
                    };
                    p.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) { };
                    p.Start();
                    p.BeginOutputReadLine();
                    p.BeginErrorReadLine();
                    if (!p.WaitForExit(45000))
                    {
                        try { p.Kill(); } catch { }
                        return false;
                    }
                    p.WaitForExit(); // flush async readers
                    lock (sb) { stdout = sb.ToString(); }
                    return p.ExitCode == 0 && stdout.TrimStart().StartsWith("{");
                }
            }
            catch
            {
                return false;
            }
        }

        /// Labels of results whose status is one of `statuses` (output of register-mcp.mjs).
        static List<string> ResultLabels(string stdout, string[] statuses)
        {
            List<string> labels = new List<string>();
            if (string.IsNullOrEmpty(stdout)) return labels;
            MatchCollection matches = Regex.Matches(stdout, "\"label\"\\s*:\\s*\"([^\"]*)\"[\\s\\S]*?\"status\"\\s*:\\s*\"([^\"]*)\"");
            foreach (Match m in matches)
            {
                if (statuses.Contains(m.Groups[2].Value) && !labels.Contains(m.Groups[1].Value)) labels.Add(m.Groups[1].Value);
            }
            return labels;
        }
    }
}
