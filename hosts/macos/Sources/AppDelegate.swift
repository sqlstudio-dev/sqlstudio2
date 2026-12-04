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
final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    private var window: NSWindow?
    private var webView: WKWebView?
    private let settings = HostSettings()
    private var assistant: AssistantBridge?
    // The page the window shows. Only it (or files beside it) may be shown; anything else goes to the browser or nowhere.
    private var trustedPage: URL?

    static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        app.run()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let pageURL = resolvePageURL() else {
            let alert = NSAlert()
            alert.messageText = "React app not found"
            alert.informativeText = "Build it with `npm --prefix web run build` from the project root. "
                + "ENDLESS_CONTROL_WEB_URL, when set, must be an HTTP or HTTPS URL on this computer (localhost)."
            alert.runModal()
            NSApp.terminate(nil)
            return
        }
        trustedPage = pageURL
        // The web app is always dark (web/src/console.css); the window and the page background match it.
        NSApp.appearance = NSAppearance(named: .darkAqua)

        let root = ProcessInfo.processInfo.environment["ENDLESS_CONTROL_WEB_ROOT"].map { URL(fileURLWithPath: $0) }
            ?? (pageURL.isFileURL ? pageURL.deletingLastPathComponent() : URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("web/dist"))
        let bridge = AssistantBridge(script: root.deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("backend/assistant_helper.py"),
                                     trusted: { [weak self] url in self?.isTrusted(url) == true })
        assistant = bridge
        let config = WKWebViewConfiguration()
        config.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "endlessAssistant")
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
        window.title = "Endless Control"
        window.minSize = NSSize(width: 720, height: 520)
        window.backgroundColor = HostSettings.surface
        window.isReleasedWhenClosed = false
        window.center()
        window.contentView = webView
        self.window = window
        NotificationCenter.default.addObserver(self, selector: #selector(windowClosing),
                                               name: NSWindow.willCloseNotification, object: window)
        // Shown in its saved place, so it never jumps after appearing.
        settings.restore(window)

        if pageURL.isFileURL {
            webView.loadFileURL(pageURL, allowingReadAccessTo: pageURL.deletingLastPathComponent())
        } else {
            webView.load(URLRequest(url: pageURL))
        }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc private func windowClosing(_ notification: Notification) { assistant?.stop() }
    func applicationWillTerminate(_ notification: Notification) { assistant?.stop(); settings.flush() }
    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) { assistant?.stop() }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { assistant?.stop() }

    // --- trusted page and navigation ---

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
        candidates.append(URL(fileURLWithPath: fileManager.currentDirectoryPath)
            .appendingPathComponent("web/dist/index.html"))
        if let resources = Bundle.main.resourceURL {
            candidates.append(resources.appendingPathComponent("web/dist/index.html"))
        }

        return candidates.first { fileManager.fileExists(atPath: $0.path) }
    }
}
