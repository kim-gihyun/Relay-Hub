using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace RelayHubDesktop
{
    sealed class SplashForm : Form
    {
        private readonly Image _logo;
        private readonly System.Windows.Forms.Timer _animTimer;
        private float _progress = 0f;
        private bool _fadingOut = false;
        private string _statusText = "Starting Relay";

        public SplashForm(Image logo)
        {
            _logo = logo;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            ShowInTaskbar = false;
            TopMost = true;
            DoubleBuffered = true;
            BackColor = Color.FromArgb(250, 250, 248);
            Opacity = 0.0;

            float scale = 1f;
            using (Graphics g = CreateGraphics())
            {
                scale = Math.Max(1f, g.DpiX / 96f);
            }
            Width = (int)Math.Round(420 * scale);
            Height = (int)Math.Round(270 * scale);

            // Smooth rounded window region
            int radius = (int)Math.Round(18 * scale);
            using (GraphicsPath path = RoundedRect(new Rectangle(0, 0, Width, Height), radius))
            {
                Region = new Region(path);
            }

            _animTimer = new System.Windows.Forms.Timer { Interval = 16 };
            _animTimer.Tick += OnTick;
            _animTimer.Start();
        }

        public void SetStatus(string text)
        {
            if (IsDisposed) return;
            try
            {
                BeginInvoke((Action)(() => { _statusText = text; Invalidate(); }));
            }
            catch { }
        }

        public void FadeOutAndClose()
        {
            if (IsDisposed) return;
            try
            {
                BeginInvoke((Action)(() => { _fadingOut = true; }));
            }
            catch { }
        }

        private void OnTick(object sender, EventArgs e)
        {
            _progress = (_progress + 0.022f) % 1.0f;
            if (!_fadingOut)
            {
                if (Opacity < 1.0) Opacity = Math.Min(1.0, Opacity + 0.11);
            }
            else
            {
                Opacity = Math.Max(0.0, Opacity - 0.12);
                if (Opacity <= 0.01)
                {
                    _animTimer.Stop();
                    Close();
                    return;
                }
            }
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.HighQuality;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;

            float scale = Math.Max(1f, g.DpiX / 96f);
            Rectangle rect = new Rectangle(0, 0, Width, Height);

            // Subtle porcelain gradient background
            using (LinearGradientBrush bg = new LinearGradientBrush(
                rect,
                Color.FromArgb(255, 255, 254),
                Color.FromArgb(243, 243, 239),
                LinearGradientMode.Vertical))
            {
                g.FillRectangle(bg, rect);
            }

            // Crisp hairline border
            int radius = (int)Math.Round(18 * scale);
            using (GraphicsPath borderPath = RoundedRect(new Rectangle(1, 1, Width - 2, Height - 2), radius))
            using (Pen borderPen = new Pen(Color.FromArgb(26, 20, 20, 24), 1f * scale))
            {
                g.DrawPath(borderPen, borderPath);
            }

            // High-resolution embedded logo
            int logoSize = (int)Math.Round(68 * scale);
            int logoX = (Width - logoSize) / 2;
            int logoY = (int)Math.Round(52 * scale);
            if (_logo != null)
            {
                g.DrawImage(_logo, new Rectangle(logoX, logoY, logoSize, logoSize));
            }

            // Editorial serif title "Relay"
            using (Font titleFont = new Font("Georgia", 24f, FontStyle.Regular, GraphicsUnit.Point))
            using (Brush inkBrush = new SolidBrush(Color.FromArgb(22, 22, 24)))
            {
                SizeF sz = g.MeasureString("Relay", titleFont);
                g.DrawString("Relay", titleFont, inkBrush, (Width - sz.Width) / 2f, logoY + logoSize + 16 * scale);
            }

            // Minimal tri-agent animated progress rail
            int barW = (int)Math.Round(136 * scale);
            int barH = Math.Max(2, (int)Math.Round(2.5f * scale));
            int barX = (Width - barW) / 2;
            int barY = Height - (int)Math.Round(58 * scale);

            using (Brush trackBrush = new SolidBrush(Color.FromArgb(24, 20, 20, 24)))
            {
                g.FillRectangle(trackBrush, barX, barY, barW, barH);
            }

            int segW = (int)(barW * 0.45f);
            int segX = barX + (int)((barW + segW) * _progress) - segW;
            Rectangle clipBar = new Rectangle(barX, barY, barW, barH);
            g.SetClip(clipBar);
            using (LinearGradientBrush tri = new LinearGradientBrush(
                new Rectangle(barX, barY, barW, barH),
                Color.FromArgb(200, 100, 66),
                Color.FromArgb(47, 104, 216),
                LinearGradientMode.Horizontal))
            {
                ColorBlend blend = new ColorBlend(3);
                blend.Colors = new[]
                {
                    Color.FromArgb(200, 100, 66),
                    Color.FromArgb(14, 138, 107),
                    Color.FromArgb(47, 104, 216),
                };
                blend.Positions = new[] { 0f, 0.5f, 1f };
                tri.InterpolationColors = blend;
                g.FillRectangle(tri, segX, barY, segW, barH);
            }
            g.ResetClip();

            // Quiet status label
            using (Font subFont = new Font("Segoe UI", 8.5f, FontStyle.Regular, GraphicsUnit.Point))
            using (Brush mutedBrush = new SolidBrush(Color.FromArgb(132, 132, 140)))
            {
                SizeF sz = g.MeasureString(_statusText, subFont);
                g.DrawString(_statusText, subFont, mutedBrush, (Width - sz.Width) / 2f, barY + 12 * scale);
            }
        }

        private static GraphicsPath RoundedRect(Rectangle bounds, int radius)
        {
            int d = radius * 2;
            GraphicsPath path = new GraphicsPath();
            path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
            path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
            path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
            path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                if (_animTimer != null) _animTimer.Dispose();
                if (_logo != null) _logo.Dispose();
            }
            base.Dispose(disposing);
        }
    }

    sealed class HotkeyWindow : NativeWindow, IDisposable
    {
        private const int WM_HOTKEY = 0x0312;
        private const uint MOD_CONTROL = 0x0002;
        private const uint MOD_SHIFT = 0x0004;
        private const uint VK_SPACE = 0x20;
        private const int HOTKEY_ID = 9001;

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

        private readonly Action _onPressed;

        public HotkeyWindow(Action onPressed)
        {
            _onPressed = onPressed;
            CreateHandle(new CreateParams());
            try { RegisterHotKey(Handle, HOTKEY_ID, MOD_CONTROL | MOD_SHIFT, VK_SPACE); } catch { }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_HOTKEY && m.WParam.ToInt32() == HOTKEY_ID)
            {
                try { _onPressed(); } catch { }
            }
            base.WndProc(ref m);
        }

        public void Dispose()
        {
            try { UnregisterHotKey(Handle, HOTKEY_ID); } catch { }
            try { DestroyHandle(); } catch { }
        }
    }

    static class Program
    {
        private const int DefaultPort = 4318;
        private const string MutexName = "Local\\RelayHubDesktopSingleInstanceMutex";

        [DllImport("shell32.dll", SetLastError = true)]
        private static extern int SetCurrentProcessExplicitAppUserModelID([MarshalAs(UnmanagedType.LPWStr)] string AppID);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hWnd);

        private const int SW_RESTORE = 9;

        // Minimal, polite focus: restore if minimised and ask Windows to bring it forward.
        // No ASFW_ANY grant, no thread-input attaching, no TOPMOST toggling (which would clear
        // a window's own always-on-top state).
        static void ForceWindowForeground(IntPtr hWnd)
        {
            if (hWnd == IntPtr.Zero) return;
            try
            {
                if (IsIconic(hWnd)) ShowWindow(hWnd, SW_RESTORE);
                SetForegroundWindow(hWnd);
            }
            catch { }
        }

        static IntPtr FindDefaultBrowserWindow()
        {
            string[] names = new[] { "chrome", "msedge", "brave", "firefox", "arc", "opera", "vivaldi" };
            IntPtr found = IntPtr.Zero;
            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                if (!IsWindowVisible(hWnd)) return true;
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                try
                {
                    Process p = Process.GetProcessById((int)pid);
                    string pname = (p.ProcessName ?? "").ToLowerInvariant();
                    string title = p.MainWindowTitle ?? "";
                    if (title.Equals("Relay", StringComparison.OrdinalIgnoreCase)) return true;
                    foreach (string n in names)
                    {
                        if (pname == n)
                        {
                            found = hWnd;
                            return false;
                        }
                    }
                }
                catch { }
                return true;
            }, IntPtr.Zero);
            return found;
        }

        static void OpenUrlAndFocusBrowser(string url)
        {
            try
            {
                if (!string.IsNullOrEmpty(url))
                {
                    // Only absolute web URLs: never hand file:, ms-msdt:, search-ms: etc. to the shell.
                    Uri parsed;
                    if (!Uri.TryCreate(url, UriKind.Absolute, out parsed)) return;
                    if (parsed.Scheme != Uri.UriSchemeHttp && parsed.Scheme != Uri.UriSchemeHttps) return;
                    Process.Start(new ProcessStartInfo { FileName = parsed.AbsoluteUri, UseShellExecute = true });
                }
                for (int i = 0; i < 12; i++)
                {
                    Thread.Sleep(i == 0 ? 90 : 75);
                    IntPtr hWnd = FindDefaultBrowserWindow();
                    if (hWnd != IntPtr.Zero)
                    {
                        ForceWindowForeground(hWnd);
                        if (i >= 3) break;
                    }
                }
            }
            catch { }
        }

        private static readonly object _logLock = new object();
        private static Process _nodeProcess;
        private static NotifyIcon _trayIcon;
        private static HotkeyWindow _hotkeyWindow;
        private static string _appDir;
        private static string _dataDir;
        private static string _webviewDir;
        private static string _nodeExe;
        private static int _activePort = DefaultPort;

        static int ResolveActivePort()
        {
            try
            {
                if (!string.IsNullOrEmpty(_dataDir))
                {
                    string portFile = Path.Combine(_dataDir, "server-port.json");
                    if (File.Exists(portFile))
                    {
                        string raw = File.ReadAllText(portFile, Encoding.UTF8);
                        Match m = Regex.Match(raw, "\"port\"\\s*:\\s*(\\d+)");
                        if (m.Success)
                        {
                            int parsed;
                            if (int.TryParse(m.Groups[1].Value, out parsed) && parsed >= 1024 && parsed <= 65535)
                            {
                                _activePort = parsed;
                                return parsed;
                            }
                        }
                    }
                }
            }
            catch { }
            return _activePort;
        }

        static string GetAppUrl()
        {
            return "http://127.0.0.1:" + ResolveActivePort().ToString();
        }

        static void AppendDaemonLog(string stream, string line)
        {
            if (string.IsNullOrEmpty(line) || string.IsNullOrEmpty(_dataDir)) return;
            try
            {
                lock (_logLock)
                {
                    string logsDir = Path.Combine(_dataDir, "logs");
                    Directory.CreateDirectory(logsDir);
                    string logPath = Path.Combine(logsDir, "daemon.log");
                    try
                    {
                        FileInfo fi = new FileInfo(logPath);
                        if (fi.Exists && fi.Length > 1024 * 1024)
                        {
                            string prev = logPath + ".1";
                            if (File.Exists(prev)) File.Delete(prev);
                            File.Move(logPath, prev);
                        }
                    }
                    catch { }
                    string stamp = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
                    File.AppendAllText(logPath, stamp + " [" + stream + "] " + line + Environment.NewLine, Encoding.UTF8);
                }
            }
            catch { }
        }

        [STAThread]
        static void Main(string[] args)
        {
            // Fast-path: instant foreground browser launcher (<40ms, bypasses mutex & splash!)
            if (args != null && args.Length >= 1)
            {
                if (string.Equals(args[0], "--open-url", StringComparison.OrdinalIgnoreCase) && args.Length >= 2)
                {
                    OpenUrlAndFocusBrowser(args[1]);
                    return;
                }
                if (string.Equals(args[0], "--focus-browser", StringComparison.OrdinalIgnoreCase))
                {
                    OpenUrlAndFocusBrowser(null);
                    return;
                }
            }

            try { SetProcessDPIAware(); } catch { }
            try { SetCurrentProcessExplicitAppUserModelID("RelayHub.DesktopApp"); } catch { }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool createdNew;
            using (Mutex mutex = new Mutex(true, MutexName, out createdNew))
            {
                string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                string rootDir = Path.Combine(localAppData, "RelayHub");
                _appDir = Path.Combine(rootDir, "app");
                _dataDir = Path.Combine(rootDir, "data");
                _webviewDir = Path.Combine(rootDir, "webview");

                Directory.CreateDirectory(_appDir);
                Directory.CreateDirectory(_dataDir);
                Directory.CreateDirectory(_webviewDir);

                if (!createdNew)
                {
                    // The first instance may still be starting the server: wait for it (bounded)
                    // so the window does not open on a dead port, then sign the window in.
                    WaitForServerReady(15000);
                    ReadAuthToken(3000);
                    OpenDesktopWindow();
                    return;
                }

                SplashForm splash = new SplashForm(LoadEmbeddedLogo());
                splash.Show();

                ThreadPool.QueueUserWorkItem(delegate
                {
                    try
                    {
                        splash.SetStatus("Preparing workspace");
                        ExtractEmbeddedAppIfNeeded();

                        string tooOldNode;
                        _nodeExe = FindNodeExecutable(out tooOldNode);
                        if (string.IsNullOrEmpty(_nodeExe) && !string.IsNullOrEmpty(tooOldNode))
                        {
                            splash.FadeOutAndClose();
                            MessageBox.Show(
                                "Relay Hub needs Node.js 22.13 or newer. You have " + tooOldNode + ".\n\nInstall the current LTS from https://nodejs.org and start Relay Hub again.",
                                "Relay — Node.js Update Required",
                                MessageBoxButtons.OK,
                                MessageBoxIcon.Warning
                            );
                            Application.Exit();
                            return;
                        }
                        if (string.IsNullOrEmpty(_nodeExe))
                        {
                            splash.FadeOutAndClose();
                            MessageBox.Show(
                                "Relay requires Node.js 22.13 or newer (Node 24 recommended).\n\nInstall Node.js from https://nodejs.org and launch Relay again.",
                                "Relay — Node.js Required",
                                MessageBoxButtons.OK,
                                MessageBoxIcon.Warning
                            );
                            Application.Exit();
                            return;
                        }

                        StopLegacyServerIfPresent();

                        if (IsServerHealthy() && !IsServerBuildCurrent())
                        {
                            splash.SetStatus("Updating local engine");
                            RequestServerShutdown();
                            Thread.Sleep(450);
                        }

                        if (!IsServerHealthy())
                        {
                            splash.SetStatus("Connecting agents");
                            StartNodeDaemon();
                            // Returns as soon as the server answers (usually under a second) or as
                            // soon as node exits. The long limit only matters on a cold first start,
                            // when antivirus is still scanning the files that were just unpacked.
                            bool ready = WaitForServerReady(25000);
                            if (!ready)
                            {
                                splash.FadeOutAndClose();
                                string logHint = Path.Combine(_dataDir, "logs", "daemon.log");
                                MessageBox.Show(
                                    (_serverError ?? "Relay server could not start on ports 4318-4328.") + "\n\nDiagnostics log:\n" + logHint,
                                    "Relay — Startup Error",
                                    MessageBoxButtons.OK,
                                    MessageBoxIcon.Error
                                );
                                StopNodeDaemon();
                                Application.Exit();
                                return;
                            }
                        }

                        // The server writes data\auth-token at startup; read it (briefly retrying)
                        // so every window opens signed in and launcher API calls carry the bearer.
                        ReadAuthToken(3000);

                        splash.SetStatus("Opening Relay");
                        splash.BeginInvoke((Action)(() =>
                        {
                            SetupTrayIcon();
                            if (_hotkeyWindow == null)
                            {
                                _hotkeyWindow = new HotkeyWindow(delegate { OpenSpotlightWindow(); });
                            }
                            OpenDesktopWindow();
                        }));

                        Thread.Sleep(900);
                        splash.FadeOutAndClose();
                    }
                    catch (Exception ex)
                    {
                        splash.FadeOutAndClose();
                        MessageBox.Show(
                            "Relay encountered a startup error:\n\n" + ex.Message,
                            "Relay",
                            MessageBoxButtons.OK,
                            MessageBoxIcon.Error
                        );
                        Cleanup();
                        Application.Exit();
                    }
                });

                Application.ApplicationExit += delegate { Cleanup(); };
                Application.Run();
            }
        }

        static Image LoadEmbeddedLogo()
        {
            try
            {
                Assembly asm = Assembly.GetExecutingAssembly();
                using (Stream s = asm.GetManifestResourceStream("relay-icon-256.png"))
                {
                    if (s != null) return Image.FromStream(s);
                }
            }
            catch { }
            return null;
        }

        static void ExtractEmbeddedAppIfNeeded()
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            string embeddedVersion = "0";
            using (Stream vs = asm.GetManifestResourceStream("version.txt"))
            {
                if (vs != null)
                {
                    using (StreamReader reader = new StreamReader(vs, Encoding.UTF8))
                    {
                        embeddedVersion = reader.ReadToEnd().Trim();
                    }
                }
            }

            string versionMarker = Path.Combine(_appDir, ".relay-build-version");
            string installedVersion = File.Exists(versionMarker) ? File.ReadAllText(versionMarker).Trim() : "";
            string serverEntry = Path.Combine(_appDir, "src", "server.mjs");

            if (installedVersion == embeddedVersion && File.Exists(serverEntry))
            {
                return;
            }

            string tempZip = Path.Combine(Path.GetTempPath(), "relay-hub-payload-" + Guid.NewGuid().ToString("N") + ".zip");
            try
            {
                using (Stream zs = asm.GetManifestResourceStream("payload.zip"))
                {
                    if (zs == null) throw new Exception("Embedded application payload is missing.");
                    using (FileStream fs = File.Create(tempZip))
                    {
                        zs.CopyTo(fs);
                    }
                }

                // New build: wipe the whole app\ payload so stale or foreign files cannot linger.
                // (data\ and webview\ are siblings of app\ and are never touched here.)
                WipeDirectoryContents(_appDir);

                string appDirFull = Path.GetFullPath(_appDir).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
                using (ZipArchive archive = ZipFile.OpenRead(tempZip))
                {
                    foreach (ZipArchiveEntry entry in archive.Entries)
                    {
                        string destPath = Path.GetFullPath(Path.Combine(_appDir, entry.FullName.Replace('/', Path.DirectorySeparatorChar)));
                        if (!destPath.StartsWith(appDirFull, StringComparison.OrdinalIgnoreCase))
                        {
                            // zip-slip guard: never write outside app\
                            AppendDaemonLog("launcher", "Skipped payload entry outside the app folder: " + entry.FullName);
                            continue;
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

                File.WriteAllText(versionMarker, embeddedVersion, Encoding.UTF8);
            }
            finally
            {
                if (File.Exists(tempZip))
                {
                    try { File.Delete(tempZip); } catch { }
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

        static readonly Version MinNodeVersion = new Version(22, 13, 0);

        /// Runs "node -p process.versions.node" hidden with a short timeout. Null if unknown.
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
                    string output = p.StandardOutput.ReadToEnd().Trim();
                    Version v;
                    if (Version.TryParse(output, out v)) return v;
                }
            }
            catch { }
            return null;
        }

        /// Returns the newest node.exe that is >= 22.13 (node:sqlite needs a flag before that). If only older ones exist, returns null and
        /// sets tooOldVersion to the newest version found (for a specific error message).
        static string FindNodeExecutable(out string tooOldVersion)
        {
            tooOldVersion = null;
            System.Collections.Generic.List<string> candidates = new System.Collections.Generic.List<string>();
            candidates.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"));
            candidates.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "nodejs", "node.exe"));
            candidates.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "nodejs", "node.exe"));
            string envPath = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in envPath.Split(';'))
            {
                try
                {
                    string d = dir.Trim().Trim('"');
                    if (d.Length == 0) continue;
                    candidates.Add(Path.Combine(d, "node.exe"));
                }
                catch { }
            }

            string best = null;
            Version bestVersion = null;
            Version newestSeen = null;
            string firstExisting = null;
            System.Collections.Generic.HashSet<string> seen = new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string path in candidates)
            {
                string full;
                try { full = Path.GetFullPath(path); } catch { continue; }
                if (!seen.Add(full) || !File.Exists(full)) continue;
                if (firstExisting == null) firstExisting = full;
                Version v = GetNodeVersion(full);
                if (v == null) continue;
                if (newestSeen == null || v > newestSeen) newestSeen = v;
                if (v >= MinNodeVersion && (bestVersion == null || v > bestVersion))
                {
                    best = full;
                    bestVersion = v;
                }
            }

            if (best != null) return best;
            if (newestSeen != null)
            {
                tooOldVersion = newestSeen.ToString();
                return null;
            }
            // node.exe exists but its version could not be read: let it try (old behaviour).
            return firstExisting;
        }

        /// PATH for the Relay server: this process's PATH, then anything the saved user and machine
        /// PATH have in addition, then the folder of the node.exe in use. A program that was
        /// installed moments ago (Node.js by the installer, an agent CLI, Git) is on the saved PATH
        /// but not yet in this process's copy of it; without this the server could not find npm
        /// or a freshly installed CLI until Windows was signed out and in again.
        static string BuildServerPath(string nodeExe)
        {
            System.Collections.Generic.List<string> parts = new System.Collections.Generic.List<string>();
            System.Collections.Generic.HashSet<string> seen = new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase);
            string[] sources = new[]
            {
                Environment.GetEnvironmentVariable("PATH") ?? "",
                Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.User) ?? "",
                Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.Machine) ?? "",
                string.IsNullOrEmpty(nodeExe) ? "" : (Path.GetDirectoryName(nodeExe) ?? ""),
            };
            foreach (string source in sources)
            {
                foreach (string raw in source.Split(';'))
                {
                    string dir = Environment.ExpandEnvironmentVariables(raw.Trim().Trim('"'));
                    if (dir.Length == 0) continue;
                    string key = dir.TrimEnd('\\', '/');
                    if (key.Length == 0) key = dir;
                    if (seen.Add(key)) parts.Add(dir);
                }
            }
            return string.Join(";", parts.ToArray());
        }

        static void StartNodeDaemon()
        {
            try
            {
                string portFile = Path.Combine(_dataDir, "server-port.json");
                if (File.Exists(portFile)) File.Delete(portFile);
            }
            catch { }
            _activePort = DefaultPort;

            string serverScript = Path.Combine(_appDir, "src", "server.mjs");
            ProcessStartInfo psi = new ProcessStartInfo
            {
                FileName = _nodeExe,
                Arguments = "\"" + serverScript + "\"",
                WorkingDirectory = _appDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8,
            };
            psi.EnvironmentVariables["RELAY_DATA_DIR"] = _dataDir;
            psi.EnvironmentVariables["RELAY_PORT"] = DefaultPort.ToString();
            psi.EnvironmentVariables["RELAY_HOST"] = "127.0.0.1";
            try { psi.EnvironmentVariables["PATH"] = BuildServerPath(_nodeExe); } catch { }

            AppendDaemonLog("launcher", "Starting Relay server via " + _nodeExe);
            _nodeProcess = new Process();
            _nodeProcess.StartInfo = psi;
            _nodeProcess.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e)
            {
                if (!string.IsNullOrEmpty(e.Data)) AppendDaemonLog("out", e.Data);
            };
            _nodeProcess.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e)
            {
                if (string.IsNullOrEmpty(e.Data)) return;
                AppendDaemonLog("err", e.Data);
                if (e.Data.StartsWith("Relay Hub could not start: ")) _serverError = e.Data;
            };
            _nodeProcess.Start();
            _nodeProcess.BeginOutputReadLine();
            _nodeProcess.BeginErrorReadLine();
        }

        private static string _authToken;
        private static volatile string _serverError; // the server's own reason for not starting
        private static readonly Regex TokenPattern = new Regex("^[a-f0-9]{48,128}$");

        /// Per-install API secret from data\auth-token (written by the server at startup).
        /// Retries up to waitMs. Falls back to the last good value. Never logged.
        static string ReadAuthToken(int waitMs)
        {
            string fromEnv = (Environment.GetEnvironmentVariable("RELAY_AUTH_TOKEN") ?? "").Trim();
            if (TokenPattern.IsMatch(fromEnv))
            {
                _authToken = fromEnv;
                return _authToken;
            }
            Stopwatch sw = Stopwatch.StartNew();
            while (true)
            {
                try
                {
                    string tokenPath = Path.Combine(_dataDir, "auth-token");
                    if (File.Exists(tokenPath))
                    {
                        string t = File.ReadAllText(tokenPath, Encoding.UTF8).Trim();
                        if (TokenPattern.IsMatch(t))
                        {
                            _authToken = t;
                            return t;
                        }
                    }
                }
                catch { }
                if (sw.ElapsedMilliseconds >= waitMs) break;
                Thread.Sleep(150);
            }
            return _authToken;
        }

        static HttpWebRequest CreateApiRequest(string apiPath, string method, int timeoutMs, bool authenticated)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(GetAppUrl() + apiPath);
            req.Method = method;
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            req.Proxy = null; // loopback only; never route (or leak the token) through a proxy
            req.KeepAlive = false;
            if (authenticated)
            {
                string token = ReadAuthToken(0);
                if (!string.IsNullOrEmpty(token)) req.Headers["Authorization"] = "Bearer " + token;
            }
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

        /// Body of GET /api/health, but only if this install's own server is answering on the port.
        /// Another program (or another Windows user) there must never be given the access key.
        static string GetHealthBody(int timeoutMs)
        {
            try
            {
                int port = ResolveActivePort();
                if (!PortHasListener(port)) return null;
                string token = ReadAuthToken(0);
                if (string.IsNullOrEmpty(token)) return null;
                string challenge = NewChallenge();
                HttpWebRequest req = CreateApiRequest("/api/health?challenge=" + challenge, "GET", timeoutMs, false);
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    if (resp.StatusCode != HttpStatusCode.OK) return null;
                    using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    {
                        string body = sr.ReadToEnd();
                        if (!body.Contains("\"app\":\"relay-hub\"")) return null;
                        return body.Contains("\"proof\":\"" + HealthProof(token, port, challenge) + "\"") ? body : null;
                    }
                }
            }
            catch
            {
                return null;
            }
        }

        static bool IsServerHealthy()
        {
            return GetHealthBody(700) != null;
        }

        static bool IsServerBuildCurrent()
        {
            try
            {
                string marker = Path.Combine(_appDir, ".relay-build-version");
                string expected = File.Exists(marker) ? File.ReadAllText(marker).Trim() : "";
                if (string.IsNullOrEmpty(expected)) return true;
                string body = GetHealthBody(900);
                return body != null && body.Contains("\"buildVersion\":\"" + expected + "\"");
            }
            catch
            {
                return false;
            }
        }

        /// A pre-0.8 Relay server has no /api/health and no access key. If one is still running on
        /// our port (for example after the app was replaced by hand), ask it to exit so the new
        /// server starts on the usual port instead of next to an outdated copy.
        static void StopLegacyServerIfPresent()
        {
            try
            {
                if (!PortHasListener(ResolveActivePort()) || IsServerHealthy()) return;
                string body;
                HttpWebRequest probe = CreateApiRequest("/api/status", "GET", 4000, false);
                using (HttpWebResponse resp = (HttpWebResponse)probe.GetResponse())
                using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    body = sr.ReadToEnd();
                }
                // Only a Relay status payload carries all three of these keys.
                if (!body.Contains("\"playbooks\"") || !body.Contains("\"watcher\"") || !body.Contains("\"mcp\"")) return;
                AppendDaemonLog("launcher", "Stopping a pre-0.8 Relay server that was still running");
                HttpWebRequest stop = CreateApiRequest("/api/shutdown", "POST", 1500, false);
                using (HttpWebResponse resp = (HttpWebResponse)stop.GetResponse()) { }
                Thread.Sleep(900);
            }
            catch { }
        }

        /// Graceful stop of the Relay server on the active port (only if it is Relay Hub).
        static void RequestServerShutdown()
        {
            try
            {
                if (!IsServerHealthy()) return;
                HttpWebRequest req = CreateApiRequest("/api/shutdown", "POST", 1500, true);
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse()) { }
            }
            catch { }
        }

        static bool WaitForServerReady(int timeoutMs)
        {
            Stopwatch sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                if (IsServerHealthy()) return true;
                if (_nodeProcess != null && _nodeProcess.HasExited) return false;
                Thread.Sleep(150);
            }
            return false;
        }

        static string FindAppBrowser()
        {
            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string pfx86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);

            string[] browsers = new[]
            {
                Path.Combine(pfx86, "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(pf, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(pfx86, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(local, "Google", "Chrome", "Application", "chrome.exe"),
            };

            foreach (string b in browsers)
            {
                if (File.Exists(b)) return b;
            }
            return null;
        }

        /// UI URL that signs the window in: /?token=<secret> (the server swaps it for an HttpOnly
        /// cookie and redirects to /). Without a readable token the plain URL opens the locked page.
        static string GetSignedInUiUrl()
        {
            string token = ReadAuthToken(0);
            string url = GetAppUrl() + "/";
            if (!string.IsNullOrEmpty(token)) url += "?token=" + token;
            return url;
        }

        static void OpenDesktopWindow()
        {
            string url = GetSignedInUiUrl();
            string browser = FindAppBrowser();
            if (!string.IsNullOrEmpty(browser))
            {
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = browser,
                    Arguments = string.Format(
                        "--app=\"{0}\" --user-data-dir=\"{1}\" --window-size=1440,900 --class=RelayHub",
                        url,
                        _webviewDir
                    ),
                    UseShellExecute = false,
                };
                Process.Start(psi);
            }
            else
            {
                Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
            }
        }

        static void OpenSpotlightWindow()
        {
            string browser = FindAppBrowser();
            // The server's ?token= exchange keeps the "spotlight=1" flag when it redirects, so the
            // spotlight window signs itself in the same way the main window does.
            string spotUrl = GetSignedInUiUrl();
            spotUrl += (spotUrl.IndexOf('?') >= 0 ? "&" : "?") + "spotlight=1";
            if (!string.IsNullOrEmpty(browser))
            {
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = browser,
                    Arguments = string.Format(
                        "--app=\"{0}\" --user-data-dir=\"{1}\" --window-size=840,560 --class=RelaySpotlight",
                        spotUrl,
                        _webviewDir
                    ),
                    UseShellExecute = false,
                };
                Process.Start(psi);
            }
            else
            {
                Process.Start(new ProcessStartInfo { FileName = spotUrl, UseShellExecute = true });
            }
        }

        static void SetupTrayIcon()
        {
            if (_trayIcon != null) return;
            Icon appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath) ?? SystemIcons.Application;
            ContextMenuStrip menu = new ContextMenuStrip();

            menu.Items.Add("Open Relay", null, delegate { OpenDesktopWindow(); });
            menu.Items.Add("Quick Spotlight (Ctrl+Shift+Space)", null, delegate { OpenSpotlightWindow(); });
            menu.Items.Add("Copy MCP Config JSON", null, delegate
            {
                string mcpScript = Path.Combine(_appDir, "src", "mcp-server.mjs").Replace("\\", "\\\\");
                string nodeEsc = (_nodeExe ?? "node").Replace("\\", "\\\\");
                string dataEsc = _dataDir.Replace("\\", "\\\\");
                string json = "{\n  \"mcpServers\": {\n    \"relay-hub\": {\n      \"command\": \"" + nodeEsc + "\",\n      \"args\": [\"" + mcpScript + "\"],\n      \"env\": {\n        \"RELAY_DATA_DIR\": \"" + dataEsc + "\"\n      }\n    }\n  }\n}";
                Clipboard.SetText(json);
                _trayIcon.ShowBalloonTip(2000, "Relay", "MCP config JSON copied to clipboard.", ToolTipIcon.Info);
            });
            menu.Items.Add("Open Web Bridge Extension Folder", null, delegate
            {
                string extDir = Path.Combine(_appDir, "extension");
                if (Directory.Exists(extDir))
                {
                    Process.Start(new ProcessStartInfo { FileName = "explorer.exe", Arguments = "\"" + extDir + "\"", UseShellExecute = true });
                }
            });
            menu.Items.Add("Copy Bug Report", null, delegate
            {
                try
                {
                    HttpWebRequest req = CreateApiRequest("/api/diagnostics", "GET", 2500, true);
                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    {
                        Clipboard.SetText(sr.ReadToEnd());
                        _trayIcon.ShowBalloonTip(2000, "Relay", "Scrubbed bug report copied to clipboard.", ToolTipIcon.Info);
                        return;
                    }
                }
                catch { }
                try
                {
                    string logPath = Path.Combine(_dataDir, "logs", "daemon.log");
                    if (File.Exists(logPath))
                    {
                        Clipboard.SetText(File.ReadAllText(logPath, Encoding.UTF8));
                        _trayIcon.ShowBalloonTip(2000, "Relay", "Daemon log copied to clipboard.", ToolTipIcon.Info);
                    }
                }
                catch { }
            });
            menu.Items.Add("Open Data Folder", null, delegate
            {
                Process.Start(new ProcessStartInfo { FileName = "explorer.exe", Arguments = "\"" + _dataDir + "\"", UseShellExecute = true });
            });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Quit Relay", null, delegate
            {
                // Also stops a server adopted from a previous run (_nodeProcess == null then):
                // graceful POST /api/shutdown with the bearer token first, kill only as a fallback.
                RequestServerShutdown();
                try
                {
                    if (_nodeProcess != null && !_nodeProcess.HasExited) _nodeProcess.WaitForExit(2000);
                }
                catch { }
                Cleanup();
                Application.Exit();
            });

            _trayIcon = new NotifyIcon
            {
                Icon = appIcon,
                Text = "Relay — Multi-Agent Command Center",
                ContextMenuStrip = menu,
                Visible = true,
            };
            _trayIcon.DoubleClick += delegate { OpenDesktopWindow(); };
        }

        static void StopNodeDaemon()
        {
            try
            {
                if (_nodeProcess != null && !_nodeProcess.HasExited)
                {
                    _nodeProcess.Kill();
                    _nodeProcess.WaitForExit(1500);
                }
            }
            catch { }
            _nodeProcess = null;
        }

        static void Cleanup()
        {
            StopNodeDaemon();
            if (_hotkeyWindow != null)
            {
                try { _hotkeyWindow.Dispose(); } catch { }
                _hotkeyWindow = null;
            }
            if (_trayIcon != null)
            {
                try
                {
                    _trayIcon.Visible = false;
                    _trayIcon.Dispose();
                }
                catch { }
                _trayIcon = null;
            }
        }
    }
}
