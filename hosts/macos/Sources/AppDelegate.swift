/*
 * Copyright (c) 2026 dev4fun. All rights reserved.
 *
 * This program is free software; you can redistribute it and/or modify
 * it under the terms of the GNU General Public License, version 2.0,
 * as published by the Free Software Foundation.
 *
 * This program is designed to work with certain software (including
 * but not limited to OpenSSL) that is licensed under separate terms, as
 * designated in a particular file or component or in included license
 * documentation.  The authors of MySQL hereby grant you an additional
 * permission to link the program and your derivative works with the
 * separately licensed software that they have either included with
 * the program or referenced in the documentation.
 * This program is distributed in the hope that it will be useful,  but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
 * the GNU General Public License, version 2.0, for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program; if not, write to the Free Software Foundation, Inc.,
 * 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA
 */

import AppKit
import WebKit

@main
final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private var window: NSWindow?
    private var webView: WKWebView?
    // The start-up splash over the web view, shown until the page paints its own identical splash.
    private var splash: NSImageView?
    // The page's splash: 574 x 339 points, centered (web/src/components/ui/SplashScreen.tsx).
    private static let splashSize = NSSize(width: 574, height: 339)
    private let settings = HostSettings()
    private var assistant: AssistantBridge?
    // The page the window shows. Only it (or files beside it) may be shown; anything else goes to the browser or nowhere.
    private var trustedPage: URL?
    // The backend this app owns: started before the page loads, stopped when the app quits.
    private var backendLaunch: BackendLaunch?
    private var backend: BackendProcess?
    private var errorView: NSView?
    // Shows the app in the web view once the backend is ready.
    private var showApp: (() -> Void)?

    static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        app.mainMenu = makeMainMenu()
        app.run()
    }

    private static func makeMainMenu() -> NSMenu {
        let main = NSMenu()
        let appMenu = NSMenu(title: "SQLStudio2")
        main.addItem(withTitle: appMenu.title, action: nil, keyEquivalent: "").submenu = appMenu
        appMenu.addItem(withTitle: "About SQLStudio2", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide SQLStudio2", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
            .keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit SQLStudio2", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        // Leave targets nil so the focused responder handles editing.
        let edit = NSMenu(title: "Edit")
        main.addItem(withTitle: edit.title, action: nil, keyEquivalent: "").submenu = edit
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
            .keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        return main
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // A second copy (started from a terminal, or a second bundle) hands over to the running app instead of starting a
        // second backend on the same per-user data. Launching the same bundle again is already handled by LaunchServices.
        if let identifier = Bundle.main.bundleIdentifier,
           let running = NSRunningApplication.runningApplications(withBundleIdentifier: identifier)
               .first(where: { $0 != NSRunningApplication.current }) {
            running.activate(options: [])
            NSApp.terminate(nil)
            return
        }
        guard let pageURL = resolvePageURL() else {
            let alert = NSAlert()
            alert.messageText = "React app not found"
            alert.informativeText = "Build it with `npm --prefix web run build` from the project root. "
                + "ENDLESS_CONTROL_WEB_URL, when set, must be an HTTP or HTTPS URL on this computer (localhost)."
            alert.runModal()
            NSApp.terminate(nil)
            return
        }
        // The packaged page is served as sqlstudio://app (AppSchemeHandler): one origin wherever the app is installed and
        // whatever port the backend uses, so the page's storage stays. A development server is shown at its own URL.
        let shownURL = pageURL.isFileURL ? AppSchemeHandler.page : pageURL
        trustedPage = shownURL
        // The app starts dark; the page reports its colour theme (web/src/settings/theme.ts) and the window follows.
        NSApp.appearance = NSAppearance(named: .darkAqua)

        let root = ProcessInfo.processInfo.environment["ENDLESS_CONTROL_WEB_ROOT"].map { URL(fileURLWithPath: $0) }
            ?? (pageURL.isFileURL ? pageURL.deletingLastPathComponent() : URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("web/dist"))
        let bridge = AssistantBridge(script: root.deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("backend/assistant_helper.py"),
                                     trusted: { [weak self] url in self?.isTrusted(url) == true })
        assistant = bridge
        // The icon and the splash ship beside index.html (web/public).
        if let icon = NSImage(contentsOf: root.appendingPathComponent("com.endlesscontrol.desktop.png")) {
            NSApp.applicationIconImage = icon
        }
        let config = WKWebViewConfiguration()
        if pageURL.isFileURL {
            config.setURLSchemeHandler(AppSchemeHandler(root: pageURL.deletingLastPathComponent()), forURLScheme: AppSchemeHandler.scheme)
        }
        config.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "endlessAssistant")
        config.userContentController.add(self, contentWorld: .page, name: "endlessHost")
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.underPageBackgroundColor = HostSettings.surface
        self.webView = webView

        let window = NSWindow(
            contentRect: NSRect(origin: .zero, size: HostSettings.defaultSize),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "SQLStudio2"
        window.minSize = NSSize(width: 720, height: 520)
        window.backgroundColor = HostSettings.surface
        window.isReleasedWhenClosed = false
        window.center()
        let content = NSView(frame: NSRect(origin: .zero, size: HostSettings.defaultSize))
        webView.frame = content.bounds
        webView.autoresizingMask = [.width, .height]
        content.addSubview(webView)
        if let image = NSImage(contentsOf: root.appendingPathComponent("splash@2x.png")) {
            image.size = Self.splashSize  // the @2x image at its point size: sharp on Retina displays
            let view = NSImageView(image: image)
            view.imageScaling = .scaleProportionallyUpOrDown
            view.frame = NSRect(x: (content.bounds.width - Self.splashSize.width) / 2, y: (content.bounds.height - Self.splashSize.height) / 2,
                                width: Self.splashSize.width, height: Self.splashSize.height)
            view.autoresizingMask = [.minXMargin, .maxXMargin, .minYMargin, .maxYMargin]
            content.addSubview(view)
            splash = view
            DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in self?.hideSplash() }
        }
        window.contentView = content
        self.window = window
        NotificationCenter.default.addObserver(self, selector: #selector(windowClosing),
                                               name: NSWindow.willCloseNotification, object: window)
        // Shown in its saved place, so it never jumps after appearing.
        settings.restore(window)

        showApp = { [weak webView] in webView?.load(URLRequest(url: shownURL)) }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        backendLaunch = settings.configURL.flatMap { BackendLaunch.resolve(config: $0) }
        startBackend()
    }

    // --- owned backend ---

    /// Starts the owned backend, then shows the page; a development build without one shows the page at once.
    private func startBackend() {
        guard let launch = backendLaunch else {
            showApp?()
            return
        }
        BackendProcess.start(launch, timeout: BackendLaunch.readyTimeout()) { [weak self] result in
            guard let self else {
                if case .success(let backend) = result { backend.stop() }
                return
            }
            switch result {
            case .failure(let error):
                self.showStartupError(title: "SQLStudio2 could not start",
                                      message: error.logPath.map { "\(error.message)\n\nDetails are in \($0)" } ?? error.message)
            case .success(let backend):
                self.backend = backend
                backend.onUnexpectedExit = { [weak self, weak backend] in
                    guard let self, let backend, self.backend === backend else { return }
                    self.backend = nil
                    self.showStartupError(title: "SQLStudio2 stopped working",
                                          message: "Its backend ended unexpectedly. Work that was not saved may be lost.")
                }
                self.errorView?.removeFromSuperview()
                self.errorView = nil
                // Before any page script runs, the trusted page learns the backend's address and this launch's
                // credential; a page shown again after a restart gets the new ones.
                if let controller = self.webView?.configuration.userContentController, let origin = self.trustedOrigin {
                    controller.removeAllUserScripts()
                    controller.addUserScript(WKUserScript(source: backend.pageScript(trustedOrigin: origin), injectionTime: .atDocumentStart,
                                                          forMainFrameOnly: true, in: .page))
                }
                self.showApp?()
                if let problem = backend.configError, let window = self.window {
                    let alert = NSAlert()
                    alert.messageText = "SQLStudio2 could not remember its port"
                    alert.informativeText = "It is running on port \(backend.port). \(problem)"
                    alert.beginSheetModal(for: window)
                }
            }
        }
    }

    /// Covers the window with the problem and the ways on: try again, or quit.
    private func showStartupError(title: String, message: String) {
        hideSplash()
        errorView?.removeFromSuperview()
        guard let content = window?.contentView else { return }
        let heading = NSTextField(labelWithString: title)
        heading.font = .boldSystemFont(ofSize: 18)
        heading.textColor = .white
        let detail = NSTextField(wrappingLabelWithString: message)
        detail.textColor = .lightGray
        detail.isSelectable = true
        detail.preferredMaxLayoutWidth = 560
        let retry = NSButton(title: "Try again", target: self, action: #selector(retryBackend(_:)))
        retry.keyEquivalent = "\r"
        retry.isHidden = backendLaunch == nil
        let quit = NSButton(title: "Quit", target: NSApp, action: #selector(NSApplication.terminate(_:)))
        let buttons = NSStackView(views: [retry, quit])
        let stack = NSStackView(views: [heading, detail, buttons])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 14
        stack.translatesAutoresizingMaskIntoConstraints = false
        let cover = NSView(frame: content.bounds)
        cover.autoresizingMask = [.width, .height]
        cover.wantsLayer = true
        cover.layer?.backgroundColor = HostSettings.surface.cgColor
        cover.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: cover.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: cover.centerYAnchor),
            stack.widthAnchor.constraint(lessThanOrEqualToConstant: 560),
            stack.leadingAnchor.constraint(greaterThanOrEqualTo: cover.leadingAnchor, constant: 24),
        ])
        content.addSubview(cover)
        errorView = cover
    }

    @objc private func retryBackend(_ sender: NSButton) {
        sender.isEnabled = false
        sender.title = "Starting…"
        startBackend()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    @objc private func windowClosing(_ notification: Notification) { assistant?.stop() }

    // --- start-up splash ---

    /// Removes the native splash: the page shows its own now, or it never will (navigation failed, fallback timeout).
    private func hideSplash() {
        splash?.removeFromSuperview()
        splash = nil
    }

    /// Follows the page's colour theme: window appearance, window and page background.
    private func applyTheme(dark: Bool) {
        let surface = dark ? HostSettings.surface : HostSettings.lightSurface
        NSApp.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        window?.backgroundColor = surface
        webView?.underPageBackgroundColor = surface
    }

    /// The page's notices (web/src/host/bridge.ts): its splash is painted, or its theme changed. Only from the trusted page.
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "endlessHost", message.frameInfo.isMainFrame, isTrusted(message.frameInfo.request.url),
              let notice = message.body as? String else { return }
        switch notice {
        case "splash-shown": hideSplash()
        case "theme-dark": applyTheme(dark: true)
        case "theme-light": applyTheme(dark: false)
        default: break
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { hideSplash() }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { hideSplash() }
    func applicationWillTerminate(_ notification: Notification) {
        assistant?.stop()
        settings.flush()
        let owned = backend
        backend = nil
        owned?.stop()
    }
    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) { assistant?.stop() }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { assistant?.stop() }

    // --- trusted page and navigation ---

    /// The trusted page's scheme, host and port, as `location.protocol + '//' + location.host` gives them.
    private var trustedOrigin: String? {
        guard let page = trustedPage, let scheme = page.scheme, let host = page.host else { return nil }
        return "\(scheme)://\(host)" + (page.port.map { ":\($0)" } ?? "")
    }

    private func isTrusted(_ url: URL?) -> Bool {
        guard let url = url, let page = trustedPage else { return false }
        if page.isFileURL {
            return url.isFileURL && url.standardizedFileURL.path.hasPrefix(page.deletingLastPathComponent().standardizedFileURL.path + "/")
        }
        return url.scheme == page.scheme && url.host == page.host && url.port == page.port
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        if isTrusted(url) || url?.absoluteString == "about:blank" || url?.absoluteString == "about:srcdoc" {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
        if let url = url, url.scheme == "https" { NSWorkspace.shared.open(url) }
    }

    // Links that would open a new window go to the system browser instead.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url, url.scheme == "https" { NSWorkspace.shared.open(url) }
        return nil
    }

    private func resolvePageURL() -> URL? {
        if let developmentURL = ProcessInfo.processInfo.environment["ENDLESS_CONTROL_WEB_URL"],
           !developmentURL.isEmpty {
            // A development server runs on this computer; the host never shows a remote page as the app.
            guard let url = URL(string: developmentURL),
                  ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
                  ["localhost", "127.0.0.1", "::1"].contains(url.host ?? "") else { return nil }
            return url
        }
        let fileManager = FileManager.default
        var candidates: [URL] = []

        if let root = ProcessInfo.processInfo.environment["ENDLESS_CONTROL_WEB_ROOT"] {
            candidates.append(URL(fileURLWithPath: root, isDirectory: true).appendingPathComponent("index.html"))
        }
        // The installed app's own copy comes before the working directory, so launching it from anywhere shows it.
        if let resources = Bundle.main.resourceURL {
            candidates.append(resources.appendingPathComponent("web/dist/index.html"))
        }
        candidates.append(URL(fileURLWithPath: fileManager.currentDirectoryPath)
            .appendingPathComponent("web/dist/index.html"))

        return candidates.first { fileManager.fileExists(atPath: $0.path) }
    }
}
