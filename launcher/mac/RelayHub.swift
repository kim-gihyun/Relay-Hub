// Relay Hub for the Mac: a window, a menu bar item, and the local server behind them.
//
// Does what launcher/RelayHub.cs does on Windows. The differences:
//   - the window is macOS's own web view, so no other browser is needed;
//   - Node.js is inside the app (Contents/Helpers), so nothing has to be installed first;
//   - the server ends together with the app, also when the app is forced to quit: it watches the
//     other end of its standard input.
//
// Built by scripts/build-mac.mjs. Delegate methods must match Apple's declarations exactly, or
// macOS silently never calls them; the build fails on the compiler's warning about that.

import AppKit
import Carbon.HIToolbox
import CryptoKit
import WebKit

// MARK: - Server

/// Starts, checks and stops the server. All methods run on the main thread.
@MainActor
final class RelayServer {
    static let defaultPort = 4318

    let appFolder = Bundle.main.resourceURL!.appendingPathComponent("app")
    let node = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/node")
    let dataFolder: URL
    private(set) var port = RelayServer.defaultPort
    private(set) var failure: String?
    private var process: Process?
    private var lifeline: Pipe?
    private let log: LogFile

    init() {
        // Another data folder is only used by the automatic test of the app.
        if let custom = ProcessInfo.processInfo.environment["RELAY_DATA_DIR"], !custom.isEmpty {
            dataFolder = URL(fileURLWithPath: custom)
        } else {
            let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            dataFolder = support.appendingPathComponent("RelayHub/data")
        }
        try? FileManager.default.createDirectory(
            at: dataFolder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        log = LogFile(dataFolder.appendingPathComponent("logs/daemon.log"))
    }

    var isRunning: Bool { process?.isRunning ?? false }

    /// The access key the server wrote when it first started. Never logged.
    private var accessKey: String? {
        let file = dataFolder.appendingPathComponent("auth-token")
        guard let text = try? String(contentsOf: file, encoding: .utf8) else { return nil }
        let key = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let isHex = key.allSatisfy { $0.isHexDigit && !$0.isUppercase }
        return isHex && (48...128).contains(key.count) ? key : nil
    }

    /// Opens the window signed in: the server swaps the key for a cookie and drops it from the address.
    func signedInURL(spotlight: Bool = false) -> URL {
        var parts = URLComponents()
        parts.scheme = "http"
        parts.host = "127.0.0.1"
        parts.port = port
        parts.path = "/"
        var query: [URLQueryItem] = []
        if let key = accessKey { query.append(URLQueryItem(name: "token", value: key)) }
        if spotlight { query.append(URLQueryItem(name: "spotlight", value: "1")) }
        if !query.isEmpty { parts.queryItems = query }
        return parts.url!
    }

    func owns(_ url: URL?) -> Bool {
        url?.scheme == "http" && url?.host == "127.0.0.1" && url?.port == port
    }

    /// Starts the server and returns once it answers. False when it could not start.
    func start() async -> Bool {
        readPort()
        // Left over from an app that ended a moment ago: let it finish first.
        if await isHealthy() {
            _ = await request("/api/shutdown", method: "POST")
            for _ in 0..<40 where await isHealthy() { await pause(0.15) }
        }
        let portFile = dataFolder.appendingPathComponent("server-port.json")
        try? FileManager.default.removeItem(at: portFile)
        port = RelayServer.defaultPort
        failure = nil

        let child = Process()
        child.executableURL = node
        child.arguments = [appFolder.appendingPathComponent("src/server.mjs").path]
        child.currentDirectoryURL = appFolder
        var environment = ProcessInfo.processInfo.environment
        environment["RELAY_DATA_DIR"] = dataFolder.path
        environment["RELAY_PORT"] = String(RelayServer.defaultPort)
        environment["RELAY_HOST"] = "127.0.0.1"
        environment["RELAY_EXIT_WITH_PARENT"] = "1"
        child.environment = environment
        let input = Pipe()
        child.standardInput = input
        lifeline = input
        child.standardOutput = capture("out")
        child.standardError = capture("err")

        log.add("launcher", "Starting Relay server")
        do {
            try child.run()
        } catch {
            failure = "The server could not be started: \(error.localizedDescription)"
            log.add("launcher", failure!)
            return false
        }
        process = child

        let deadline = Date().addingTimeInterval(30)
        while Date() < deadline {
            // The server writes this file only once it is listening.
            if FileManager.default.fileExists(atPath: portFile.path) {
                readPort()
                if await isHealthy() { return true }
            }
            if !child.isRunning {
                await pause(0.2) // its last words are still on their way
                return false
            }
            await pause(0.1)
        }
        return false
    }

    /// Asks the server to stop its agents and end, and makes sure that it did.
    func stop() async {
        guard let child = process, child.isRunning else { return }
        _ = await request("/api/shutdown", method: "POST")
        for _ in 0..<60 where child.isRunning { await pause(0.1) }
        if child.isRunning { child.terminate() }
        for _ in 0..<20 where child.isRunning { await pause(0.1) }
        if child.isRunning { kill(child.processIdentifier, SIGKILL) }
    }

    /// The scrubbed bug report, or the log when the server does not answer.
    func bugReport() async -> String? {
        if let body = await request("/api/diagnostics") { return body }
        return try? String(contentsOf: log.url, encoding: .utf8)
    }

    // MARK: Talking to it

    private func readPort() {
        let file = dataFolder.appendingPathComponent("server-port.json")
        guard let data = try? Data(contentsOf: file),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let value = json["port"] as? Int, (1024...65535).contains(value) else { return }
        port = value
    }

    /// True only for this install's own server: it has to know the access key to answer the
    /// question. Another program on the port must never be given the key.
    private func isHealthy() async -> Bool {
        guard let key = accessKey else { return false }
        let challenge = (0..<24).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
        let message = Data("relay-health-v1:\(port):\(challenge)".utf8)
        let code = HMAC<SHA256>.authenticationCode(for: message, using: SymmetricKey(data: Data(key.utf8)))
        let expected = code.map { String(format: "%02x", $0) }.joined()
        guard let body = await request("/api/health?challenge=\(challenge)", withKey: false, timeout: 1) else { return false }
        let json = (try? JSONSerialization.jsonObject(with: Data(body.utf8))) as? [String: Any]
        return json?["app"] as? String == "relay-hub" && json?["proof"] as? String == expected
    }

    private static let session: URLSession = {
        let settings = URLSessionConfiguration.ephemeral
        settings.connectionProxyDictionary = [:] // this computer only, never through a proxy
        return URLSession(configuration: settings)
    }()

    private func request(_ path: String, method: String = "GET", withKey: Bool = true, timeout: TimeInterval = 5) async -> String? {
        guard let url = URL(string: "http://127.0.0.1:\(port)\(path)") else { return nil }
        // Before the key is sent anywhere, the server has to prove who it is.
        if withKey {
            guard await isHealthy() else { return nil }
        }
        var call = URLRequest(url: url, timeoutInterval: timeout)
        call.httpMethod = method
        if withKey, let key = accessKey { call.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization") }
        guard let (data, response) = try? await RelayServer.session.data(for: call),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private func capture(_ name: String) -> Pipe {
        let pipe = Pipe()
        let log = self.log
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty else {
                handle.readabilityHandler = nil
                return
            }
            for line in String(decoding: data, as: UTF8.self).split(separator: "\n") {
                log.add(name, String(line))
                if line.hasPrefix("Relay Hub could not start: ") {
                    let reason = String(line)
                    Task { @MainActor in self?.failure = reason }
                }
            }
        }
        return pipe
    }
}

func pause(_ seconds: Double) async {
    try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
}

/// daemon.log, kept small. Used from background threads, so one line at a time.
final class LogFile: @unchecked Sendable {
    let url: URL
    private let queue = DispatchQueue(label: "relay.log")
    private let stamp = ISO8601DateFormatter()

    init(_ url: URL) {
        self.url = url
        stamp.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    }

    func add(_ source: String, _ line: String) {
        queue.sync {
            let files = FileManager.default
            let size = (try? files.attributesOfItem(atPath: url.path)[.size] as? Int) ?? 0
            if size > 1024 * 1024 {
                let previous = url.appendingPathExtension("1")
                try? files.removeItem(at: previous)
                try? files.moveItem(at: url, to: previous)
            }
            if !files.fileExists(atPath: url.path) { files.createFile(atPath: url.path, contents: nil) }
            guard let handle = try? FileHandle(forWritingTo: url) else { return }
            defer { try? handle.close() }
            _ = try? handle.seekToEnd()
            try? handle.write(contentsOf: Data("\(stamp.string(from: Date())) [\(source)] \(line)\n".utf8))
        }
    }
}

// MARK: - Window

/// One window with the Relay page in it.
@MainActor
final class RelayWindow: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandlerWithReply {
    let window: NSWindow
    let page: WKWebView
    private let server: RelayServer
    private let isSpotlight: Bool
    private var lastSignIn = Date.distantPast
    private var hideAfterFullScreen = false
    private var saved: [ObjectIdentifier: URL] = [:]

    init(server: RelayServer, spotlight: Bool = false) {
        self.server = server
        isSpotlight = spotlight
        let settings = WKWebViewConfiguration()
        settings.preferences.tabFocusesLinks = true // Tab reaches every button, as on Windows
        if #available(macOS 14.0, *) { settings.preferences.inactiveSchedulingPolicy = .throttle }
        // The page often copies after asking the server first, and a web view then refuses.
        settings.userContentController.addUserScript(WKUserScript(
            source: """
            if (window.Clipboard) Clipboard.prototype.writeText = (text) =>
              window.webkit.messageHandlers.relayCopy.postMessage(String(text)).then(() => undefined);
            """,
            injectionTime: .atDocumentStart, forMainFrameOnly: true))
        if ProcessInfo.processInfo.environment["RELAY_SMOKE_TEST"] != nil {
            settings.userContentController.addUserScript(WKUserScript(
                source: """
                window.relayErrors = [];
                addEventListener('error', (e) => {
                  const text = String(e.message || e.target?.src || e.target?.href || 'error');
                  const place = e.filename ? ` (${e.filename.split('/').pop()}:${e.lineno})` : '';
                  if (!text.startsWith('ResizeObserver loop')) relayErrors.push(text + place);
                }, true);
                addEventListener('unhandledrejection', (e) => relayErrors.push(String(e.reason)));
                """,
                injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        page = WKWebView(frame: .zero, configuration: settings)

        let size = spotlight ? NSSize(width: 840, height: 560) : NSSize(width: 1440, height: 900)
        window = NSWindow(
            contentRect: NSRect(origin: .zero, size: size),
            styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        super.init()

        settings.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "relayCopy")
        page.navigationDelegate = self
        page.uiDelegate = self
        window.title = "Relay Hub"
        window.contentView = page
        window.minSize = NSSize(width: 360, height: 420)
        window.isReleasedWhenClosed = false
        window.tabbingMode = .disallowed
        window.delegate = self
        window.center()
        if !spotlight { window.setFrameAutosaveName("RelayMain") }
    }

    func load() {
        lastSignIn = Date()
        page.load(URLRequest(url: server.signedInURL(spotlight: isSpotlight)))
    }

    func show() {
        hideAfterFullScreen = false
        if page.url == nil { load() }
        if window.isMiniaturized { window.deminiaturize(nil) }
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }

    /// Closing only hides: agents keep working, and the page is still there when it is opened again.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if sender.styleMask.contains(.fullScreen) {
            // Hiding a full-screen window leaves a black screen behind, so leave full screen first.
            hideAfterFullScreen = true
            sender.toggleFullScreen(nil)
        } else {
            sender.orderOut(nil)
        }
        return false
    }

    func windowDidExitFullScreen(_ notification: Notification) {
        guard hideAfterFullScreen else { return }
        hideAfterFullScreen = false
        window.orderOut(nil)
    }

    private func openInBrowser(_ url: URL?) {
        guard let url, let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http" else { return }
        NSWorkspace.shared.open(url)
    }

    // MARK: Where links go

    @objc(webView:decidePolicyForNavigationAction:decisionHandler:)
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        if server.owns(url) {
            if navigationAction.shouldPerformDownload { return decisionHandler(.download) }
            return decisionHandler(navigationAction.targetFrame == nil ? .cancel : .allow)
        }
        if url?.absoluteString == "about:blank" { return decisionHandler(.allow) }
        // Everything else belongs in the browser. Only when it was clicked: a page cannot send
        // people elsewhere by itself.
        if navigationAction.navigationType == .linkActivated || navigationAction.targetFrame == nil { openInBrowser(url) }
        decisionHandler(.cancel)
    }

    @objc(webView:decidePolicyForNavigationResponse:decisionHandler:)
    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void) {
        let http = navigationResponse.response as? HTTPURLResponse
        // The sign-in ran out while the window was open: sign in again instead of showing a locked page.
        if navigationResponse.isForMainFrame, http?.statusCode == 401, server.owns(http?.url), Date().timeIntervalSince(lastSignIn) > 10 {
            decisionHandler(.cancel)
            return load()
        }
        let disposition = http?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased() ?? ""
        let isFile = disposition.hasPrefix("attachment") || !navigationResponse.canShowMIMEType
        decisionHandler(isFile ? .download : .allow)
    }

    @objc(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:)
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if !server.owns(navigationAction.request.url) { openInBrowser(navigationAction.request.url) }
        return nil
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { load() }

    // MARK: Saving files

    @objc(webView:navigationAction:didBecomeDownload:)
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    @objc(webView:navigationResponse:didBecomeDownload:)
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    @objc(download:decideDestinationUsingResponse:suggestedFilename:completionHandler:)
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping @MainActor @Sendable (URL?) -> Void) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggestedFilename
        panel.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
        panel.beginSheetModal(for: window) { [weak self] answer in
            guard answer == .OK, let url = panel.url else { return completionHandler(nil) }
            try? FileManager.default.removeItem(at: url) // "Replace" was confirmed in the panel
            self?.saved[ObjectIdentifier(download)] = url
            completionHandler(url)
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let url = saved.removeValue(forKey: ObjectIdentifier(download)) else { return }
        NSWorkspace.shared.activateFileViewerSelecting([url])
    }

    @objc(download:didFailWithError:resumeData:)
    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        // Without an entry here the person cancelled the panel.
        guard saved.removeValue(forKey: ObjectIdentifier(download)) != nil else { return }
        tell("The file could not be saved", error.localizedDescription)
    }

    // MARK: What a browser does by itself

    @objc(webView:runOpenPanelWithParameters:initiatedByFrame:completionHandler:)
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { completionHandler($0 == .OK ? panel.urls : nil) }
    }

    @objc(userContentController:didReceiveScriptMessage:replyHandler:)
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, server.owns(message.frameInfo.request.url), let text = message.body as? String else {
            return replyHandler(nil, "refused")
        }
        copyText(text)
        replyHandler(true, nil)
    }
}

@MainActor
func copyText(_ text: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
}

@MainActor
@discardableResult
func tell(_ title: String, _ detail: String, buttons: [String] = ["OK"]) -> NSApplication.ModalResponse {
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = detail
    buttons.forEach { alert.addButton(withTitle: $0) }
    NSApp.activate(ignoringOtherApps: true)
    return alert.runModal()
}

// MARK: - App

@MainActor
final class RelayApp: NSObject, NSApplicationDelegate, NSMenuItemValidation {
    private let server = RelayServer()
    private var main: RelayWindow?
    private var spotlight: RelayWindow?
    private var statusItem: NSStatusItem?
    private var hotKey: EventHotKeyRef?
    private var ready = false
    private var leaving = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.mainMenu = makeMainMenu()
        guard isInstalled(), isOnlyCopy() else { return NSApp.terminate(nil) }
        makeStatusItem()
        Task { await open() }
    }

    private func open() async {
        while !(await server.start()) {
            if leaving { return }
            await server.stop()
            let log = server.dataFolder.appendingPathComponent("logs/daemon.log")
            let answer = tell("Relay Hub could not start",
                              (server.failure ?? "The local server did not answer.") + "\n\nThe log is in\n\(log.path)",
                              buttons: ["Try Again", "Show Log", "Quit"])
            if answer == .alertSecondButtonReturn { NSWorkspace.shared.activateFileViewerSelecting([log]) }
            if answer != .alertFirstButtonReturn { return NSApp.terminate(nil) }
        }
        ready = true
        copyExtension()
        if hotKey == nil { registerHotKey() }
        // After a restart the server may use another port.
        main?.load()
        spotlight?.load()
        openMain()
        await smokeTest()
    }

    /// macOS runs an app opened from the disk image or the Downloads folder from a temporary place.
    /// Other apps would then be given an address that is gone after a restart.
    private func isInstalled() -> Bool {
        let path = Bundle.main.bundlePath
        let readOnly = (try? Bundle.main.bundleURL.resourceValues(forKeys: [.volumeIsReadOnlyKey]))?.volumeIsReadOnly ?? false
        guard path.contains("/AppTranslocation/") || readOnly else { return true }
        tell("Move Relay Hub to Applications first",
             "Drag Relay Hub onto the Applications folder in the window it came in, then open it from Applications.",
             buttons: ["Quit"])
        return false
    }

    /// Two copies would share one set of chats.
    private func isOnlyCopy() -> Bool {
        guard let id = Bundle.main.bundleIdentifier,
              let other = NSRunningApplication.runningApplications(withBundleIdentifier: id)
                .first(where: { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier && !$0.isTerminated })
        else { return true }
        other.activate(options: [.activateAllWindows])
        return false
    }

    /// Chrome cannot load an extension from inside an app, so it gets a copy next to the data.
    private func copyExtension() {
        let files = FileManager.default
        let target = extensionFolder
        try? files.removeItem(at: target)
        try? files.copyItem(at: server.appFolder.appendingPathComponent("extension"), to: target)
    }

    private var extensionFolder: URL { server.dataFolder.deletingLastPathComponent().appendingPathComponent("extension") }

    // MARK: Opening and quitting

    /// Starts the server again if it ended while the app was open, and the window with it.
    private func serverIsUp() -> Bool {
        guard ready, !leaving else { return false }
        if server.isRunning { return true }
        ready = false
        Task { await open() }
        return false
    }

    @objc private func openMain() {
        guard serverIsUp() else { return }
        if main == nil { main = RelayWindow(server: server) }
        main?.show()
    }

    @objc private func openSpotlight() {
        guard serverIsUp() else { return }
        if spotlight == nil { spotlight = RelayWindow(server: server, spotlight: true) }
        spotlight?.show()
    }

    @objc private func reloadPage() {
        guard serverIsUp() else { return }
        let current = NSApp.keyWindow == spotlight?.window ? spotlight : main
        current?.load()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        openMain()
        return false
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard server.isRunning else { return .terminateNow }
        if leaving { return .terminateLater }
        leaving = true
        Task {
            await server.stop()
            NSApp.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }

    // MARK: Menus

    private func item(_ title: String, _ action: Selector?, _ key: String = "", _ keys: NSEvent.ModifierFlags = .command,
                      target: AnyObject? = nil) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.keyEquivalentModifierMask = keys
        item.target = target
        return item
    }

    /// Without an Edit menu, copy and paste would not work in any text field.
    private func makeMainMenu() -> NSMenu {
        let bar = NSMenu()
        func add(_ title: String, _ items: [NSMenuItem]) {
            let holder = NSMenuItem()
            let menu = NSMenu(title: title)
            items.forEach(menu.addItem)
            holder.submenu = menu
            bar.addItem(holder)
        }
        add("Relay Hub", [
            item("About Relay Hub", #selector(NSApplication.orderFrontStandardAboutPanel(_:))),
            .separator(),
            item("Hide Relay Hub", #selector(NSApplication.hide(_:)), "h"),
            item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
            .separator(),
            item("Quit Relay Hub", #selector(NSApplication.terminate(_:)), "q"),
        ])
        add("Edit", [
            item("Undo", Selector(("undo:")), "z"),
            item("Redo", Selector(("redo:")), "z", [.command, .shift]),
            .separator(),
            item("Cut", #selector(NSText.cut(_:)), "x"),
            item("Copy", #selector(NSText.copy(_:)), "c"),
            item("Paste", #selector(NSText.paste(_:)), "v"),
            item("Select All", #selector(NSText.selectAll(_:)), "a"),
        ])
        add("View", [item("Reload", #selector(reloadPage), "r", target: self)])
        add("Window", [
            item("Relay Hub", #selector(openMain), "0", target: self),
            item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
            item("Close", #selector(NSWindow.performClose(_:)), "w"),
        ])
        return bar
    }

    private func makeStatusItem() {
        let status = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        let image = NSImage(systemSymbolName: "point.3.connected.trianglepath.dotted", accessibilityDescription: "Relay Hub")
        image?.isTemplate = true
        status.button?.image = image
        if image == nil { status.button?.title = "R" }
        let menu = NSMenu()
        [
            item("Open Relay", #selector(openMain), target: self),
            item("Quick Spotlight", #selector(openSpotlight), " ", [.control, .shift], target: self),
            item("Copy MCP Config JSON", #selector(copyConfig), target: self),
            item("Open Web Bridge Extension Folder", #selector(showExtension), target: self),
            item("Copy Bug Report", #selector(copyBugReport), target: self),
            item("Open Data Folder", #selector(showData), target: self),
            .separator(),
            item("Quit Relay", #selector(NSApplication.terminate(_:))),
        ].forEach(menu.addItem)
        status.menu = menu
        statusItem = status
    }

    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        let anytime: [Selector] = [#selector(showData), #selector(copyBugReport)]
        return ready || menuItem.action.map(anytime.contains) ?? false
    }

    @objc private func copyConfig() {
        let entry: [String: Any] = [
            "command": server.node.path,
            "args": [server.appFolder.appendingPathComponent("src/mcp-server.mjs").path],
            "env": ["RELAY_DATA_DIR": server.dataFolder.path],
        ]
        guard let data = try? JSONSerialization.data(
            withJSONObject: ["mcpServers": ["relay-hub": entry]], options: [.prettyPrinted, .withoutEscapingSlashes]) else { return }
        copyText(String(decoding: data, as: UTF8.self))
    }

    @objc private func copyBugReport() {
        Task {
            guard let report = await server.bugReport() else {
                tell("There is nothing to copy yet", "Relay has not written a log so far.")
                return
            }
            copyText(report)
            tell("Bug report copied", "Known secret formats are removed. Skim it before you post it.")
        }
    }

    @objc private func showExtension() { NSWorkspace.shared.activateFileViewerSelecting([extensionFolder]) }
    @objc private func showData() { NSWorkspace.shared.open(server.dataFolder) }

    /// Control-Shift-Space from any app, as on Windows. Needs no permission from macOS.
    private func registerHotKey() {
        var kind = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let me = Unmanaged.passUnretained(self).toOpaque()
        InstallEventHandler(GetApplicationEventTarget(), { _, _, context in
            guard let context else { return noErr }
            let address = UInt(bitPattern: context)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    Unmanaged<RelayApp>.fromOpaque(UnsafeRawPointer(bitPattern: address)!).takeUnretainedValue().openSpotlight()
                }
            }
            return noErr
        }, 1, &kind, me, nil)
        let id = EventHotKeyID(signature: OSType(0x524C_4159), id: 1) // "RLAY"
        RegisterEventHotKey(UInt32(kVK_Space), UInt32(controlKey | shiftKey), id, GetApplicationEventTarget(), 0, &hotKey)
    }

    // MARK: Automatic test

    /// With RELAY_SMOKE_TEST=<file>, checks the page from the inside, writes what it found and
    /// quits. The build runs this on a real Mac before anything is published.
    private func smokeTest() async {
        guard let file = ProcessInfo.processInfo.environment["RELAY_SMOKE_TEST"], let page = main?.page else { return }
        let check = """
        const until = async (test) => { for (let i = 0; i < 100 && !test(); i += 1) await new Promise((r) => setTimeout(r, 100)); return Boolean(test()); };
        const result = { signedIn: await until(() => document.querySelector('#prompt-input')) };
        // Filled in by the page's own code, with what the server told it.
        result.works = await until(() => document.querySelectorAll('.agent-status-row').length === 3);
        result.address = location.pathname + location.search;
        result.status = await fetch('/api/status').then((r) => r.status);
        result.fonts = await document.fonts.ready.then(() => document.fonts.size > 0);
        await navigator.clipboard.writeText('relay copy test');
        result.dialogs = typeof HTMLDialogElement === 'function' && CSS.supports('selector(:has(a))');
        result.errors = window.relayErrors || [];
        return JSON.stringify(result);
        """
        var report: [String: Any] = [:]
        for _ in 0..<100 where page.isLoading { await pause(0.1) }
        do {
            let answer = try await page.callAsyncJavaScript(check, arguments: [:], in: nil, contentWorld: .page)
            report["page"] = (answer as? String).flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) } ?? "no answer"
        } catch {
            report["error"] = String(describing: error)
        }
        report["copied"] = NSPasteboard.general.string(forType: .string) == "relay copy test"
        await pause(2) // the picture should show the finished page
        let picture = try? await page.takeSnapshot(configuration: nil)
        if let tiff = picture?.tiffRepresentation, let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) {
            try? png.write(to: URL(fileURLWithPath: file + ".png"))
        }
        let data = try? JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
        try? data?.write(to: URL(fileURLWithPath: file))
        guard ProcessInfo.processInfo.environment["RELAY_SMOKE_STAY"] != "1" else { return }
        // From a timer: ending the app from inside a task would wait for itself forever.
        NSApp.perform(#selector(NSApplication.terminate(_:)), with: nil, afterDelay: 0)
    }
}

@main
enum Main {
    @MainActor static func main() {
        signal(SIGPIPE, SIG_IGN) // writing to a server that has just ended must not end the app
        let app = NSApplication.shared
        let delegate = RelayApp()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { app.run() }
    }
}
