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
        private static extern bool BringWindowToTop(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool AllowSetForegroundWindow(int dwProcessId);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
        private static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
        private const uint SWP_NOMOVE = 0x0002;
        private const uint SWP_NOSIZE = 0x0001;
        private const uint SWP_SHOWWINDOW = 0x0040;
        private const int SW_RESTORE = 9;

        static void ForceWindowForeground(IntPtr hWnd)
        {
            if (hWnd == IntPtr.Zero) return;
            try
            {
                AllowSetForegroundWindow(-1);
                IntPtr fg = GetForegroundWindow();
                uint fgPid;
                uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
                uint curThread = GetCurrentThreadId();
                bool attached = false;
                if (fgThread != 0 && fgThread != curThread)
                {
                    attached = AttachThreadInput(curThread, fgThread, true);
                }
                try
                {
                    ShowWindow(hWnd, SW_RESTORE);
                    SetWindowPos(hWnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
                    BringWindowToTop(hWnd);
                    SetForegroundWindow(hWnd);
                    SetWindowPos(hWnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
                }
                finally
                {
                    if (attached) AttachThreadInput(curThread, fgThread, false);
                }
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
                AllowSetForegroundWindow(-1);
                if (!string.IsNullOrEmpty(url))
                {
                    Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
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

                        _nodeExe = FindNodeExecutable();
                        if (string.IsNullOrEmpty(_nodeExe))
                        {
                            splash.FadeOutAndClose();
                            MessageBox.Show(
                                "Relay requires Node.js 22.5+ (Node 24 recommended).\n\nInstall Node.js from https://nodejs.org and launch Relay again.",
                                "Relay — Node.js Required",
                                MessageBoxButtons.OK,
                                MessageBoxIcon.Warning
                            );
                            Application.Exit();
                            return;
                        }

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
                            bool ready = WaitForServerReady(9000);
                            if (!ready)
                            {
                                splash.FadeOutAndClose();
                                string logHint = Path.Combine(_dataDir, "logs", "daemon.log");
                                MessageBox.Show(
                                    "Relay server could not start on ports 4318-4328.\n\nDiagnostics log:\n" + logHint,
                                    "Relay — Startup Error",
                                    MessageBoxButtons.OK,
                                    MessageBoxIcon.Error
                                );
                                StopNodeDaemon();
                                Application.Exit();
                                return;
                            }
                        }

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

                foreach (string sub in new[] { "src", "public", "extension", "scripts" })
                {
                    string target = Path.Combine(_appDir, sub);
                    if (Directory.Exists(target))
                    {
                        Directory.Delete(target, true);
                    }
                }

                using (ZipArchive archive = ZipFile.OpenRead(tempZip))
                {
                    foreach (ZipArchiveEntry entry in archive.Entries)
                    {
                        string destPath = Path.Combine(_appDir, entry.FullName.Replace('/', Path.DirectorySeparatorChar));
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

        static string FindNodeExecutable()
        {
            string[] candidates = new[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "nodejs", "node.exe"),
            };

            foreach (string path in candidates)
            {
                if (File.Exists(path)) return path;
            }

            string envPath = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in envPath.Split(';'))
            {
                try
                {
                    string p = Path.Combine(dir.Trim(), "node.exe");
                    if (File.Exists(p)) return p;
                }
                catch { }
            }

            return null;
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

            AppendDaemonLog("launcher", "Starting Relay server via " + _nodeExe);
            _nodeProcess = new Process();
            _nodeProcess.StartInfo = psi;
            _nodeProcess.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e)
            {
                if (!string.IsNullOrEmpty(e.Data)) AppendDaemonLog("out", e.Data);
            };
            _nodeProcess.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e)
            {
                if (!string.IsNullOrEmpty(e.Data)) AppendDaemonLog("err", e.Data);
            };
            _nodeProcess.Start();
            _nodeProcess.BeginOutputReadLine();
            _nodeProcess.BeginErrorReadLine();
        }

        static bool IsServerHealthy()
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(GetAppUrl() + "/api/status");
                req.Timeout = 700;
                req.ReadWriteTimeout = 700;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    return resp.StatusCode == HttpStatusCode.OK;
                }
            }
            catch
            {
                return false;
            }
        }

        static bool IsServerBuildCurrent()
        {
            try
            {
                string marker = Path.Combine(_appDir, ".relay-build-version");
                string expected = File.Exists(marker) ? File.ReadAllText(marker).Trim() : "";
                if (string.IsNullOrEmpty(expected)) return true;

                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(GetAppUrl() + "/api/status");
                req.Timeout = 900;
                req.ReadWriteTimeout = 900;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    string body = sr.ReadToEnd();
                    return body.Contains("\"buildVersion\":\"" + expected + "\"");
                }
            }
            catch
            {
                return false;
            }
        }

        static void RequestServerShutdown()
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(GetAppUrl() + "/api/shutdown");
                req.Method = "POST";
                req.Timeout = 800;
                req.ContentLength = 0;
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

        static void OpenDesktopWindow()
        {
            string url = GetAppUrl();
            string browser = FindAppBrowser();
            if (!string.IsNullOrEmpty(browser))
            {
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = browser,
                    Arguments = string.Format(
                        "--app={0} --user-data-dir=\"{1}\" --window-size=1440,900 --class=RelayHub",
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
            string spotUrl = GetAppUrl() + "/?spotlight=1";
            if (!string.IsNullOrEmpty(browser))
            {
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = browser,
                    Arguments = string.Format(
                        "--app={0} --user-data-dir=\"{1}\" --window-size=840,560 --class=RelaySpotlight",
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
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(GetAppUrl() + "/api/diagnostics");
                    req.Timeout = 2500;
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
