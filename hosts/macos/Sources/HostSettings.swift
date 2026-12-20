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

/// Settings in the host: the main window's place and size, kept in
/// ~/Library/Application Support/SQLStudio2/workspace.json. Other sections of the file are kept when one is written.
/// Until it exists, the file of earlier builds (Application Support/EndlessControl) is read; that one is never written.
final class HostSettings: NSObject, NSWindowDelegate {
    static let defaultSize = NSSize(width: 1120, height: 760)
    static let surface = NSColor(srgbRed: 0x1e / 255, green: 0x1e / 255, blue: 0x1e / 255, alpha: 1)
    /// The page's background in its light theme.
    static let lightSurface = NSColor.white
    private static let reachableWidth: CGFloat = 120
    private static let titleHeight: CGFloat = 28
    private static let maxFileSize = 1024 * 1024

    private let fileURL: URL?
    private let previousURL: URL?
    private weak var window: NSWindow?
    private var saveTimer: Timer?
    private var normalFrame: NSRect?
    private var restored = false

    override init() {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
        fileURL = support?.appendingPathComponent("SQLStudio2", isDirectory: true).appendingPathComponent("workspace.json")
        previousURL = support?.appendingPathComponent("EndlessControl", isDirectory: true).appendingPathComponent("workspace.json")
        super.init()
    }

    /// The per-user config.json beside workspace.json; the backend reads and saves `backend.port` there.
    var configURL: URL? { fileURL?.deletingLastPathComponent().appendingPathComponent("config.json") }

    /// Puts the main window where it was last, before it is shown.
    func restore(_ window: NSWindow) {
        self.window = window
        window.delegate = self
        if let saved = load()["mainWindow"] as? [String: Any], let frame = HostSettings.frame(saved) {
            window.setFrame(HostSettings.fit(frame, HostSettings.areas()), display: false)
            normalFrame = window.frame
            if saved["maximized"] as? Bool == true { window.zoom(nil) }
            if saved["fullscreen"] as? Bool == true { DispatchQueue.main.async { window.toggleFullScreen(nil) } }
        }
        restored = true
    }

    /// Writes a pending change now: the app is closing.
    func flush() {
        guard saveTimer != nil else { return }
        saveTimer?.invalidate()
        saveTimer = nil
        saveGeometry()
    }

    // --- workspace.json: a missing or damaged file reads as empty ---

    private func load() -> [String: Any] {
        let current = fileURL.flatMap { FileManager.default.fileExists(atPath: $0.path) ? $0 : nil }
        guard let url = current ?? previousURL,
              let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize, size <= HostSettings.maxFileSize,
              let data = try? Data(contentsOf: url),
              let value = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return [:] }
        return value
    }

    private func save(_ section: String, _ value: [String: Any]) {
        guard let url = fileURL else { return }
        var workspace = load()
        workspace[section] = value
        do {
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            let data = try JSONSerialization.data(withJSONObject: workspace, options: [.prettyPrinted, .sortedKeys])
            try data.write(to: url, options: .atomic)
        } catch {
            NSLog("workspace.json could not be written: %@", error.localizedDescription)
        }
    }

    // --- geometry ---

    /// Usable parts of the displays, the one with the menu bar first.
    private static func areas() -> [NSRect] { NSScreen.screens.map { $0.visibleFrame } }

    private static func frame(_ saved: [String: Any]) -> NSRect? {
        func number(_ name: String) -> CGFloat? {
            guard let n = (saved[name] as? NSNumber)?.doubleValue, n.isFinite, abs(n) <= 100_000 else { return nil }
            return CGFloat(n)
        }
        guard let x = number("x"), let y = number("y"), let width = number("width"), let height = number("height"),
              width >= 100, height >= 100 else { return nil }
        return NSRect(x: x, y: y, width: width, height: height)
    }

    /// A window whose title bar is on a display stays; one of a disconnected display moves into the first one.
    static func fit(_ wanted: NSRect, _ areas: [NSRect]) -> NSRect {
        guard let first = areas.first else { return wanted }
        let title = NSRect(x: wanted.minX, y: wanted.maxY - titleHeight, width: wanted.width, height: titleHeight)
        let reachable = areas.map { ($0, $0.intersection(title)) }
            .filter { $0.1.width >= reachableWidth && $0.1.height >= titleHeight }
            .max { $0.1.width < $1.1.width }?.0
        let area = reachable ?? first
        let size = NSSize(width: min(wanted.width, area.width), height: min(wanted.height, area.height))
        // AppKit's origin is the bottom left: keep the title bar where it was.
        if reachable != nil { return NSRect(x: wanted.minX, y: wanted.maxY - size.height, width: size.width, height: size.height) }
        return NSRect(x: area.midX - size.width / 2, y: area.midY - size.height / 2, width: size.width, height: size.height)
    }

    private func saveGeometry() {
        guard restored, let window = window, !window.isMiniaturized else { return }
        let fullscreen = window.styleMask.contains(.fullScreen)
        let maximized = window.isZoomed && !fullscreen
        if !fullscreen && !maximized { normalFrame = window.frame }
        let frame = normalFrame ?? window.frame
        save("mainWindow", ["x": frame.minX, "y": frame.minY, "width": frame.width, "height": frame.height,
                            "maximized": maximized, "fullscreen": fullscreen, "monitor": window.screen?.localizedName ?? ""])
    }

    private func geometryChanged(_ notification: Notification) {
        guard restored, notification.object as? NSWindow === window else { return }
        saveTimer?.invalidate()
        saveTimer = Timer.scheduledTimer(withTimeInterval: 0.7, repeats: false) { [weak self] _ in
            self?.saveTimer = nil
            self?.saveGeometry()
        }
    }

    func windowDidResize(_ notification: Notification) { geometryChanged(notification) }
    func windowDidMove(_ notification: Notification) { geometryChanged(notification) }
    func windowDidEnterFullScreen(_ notification: Notification) { geometryChanged(notification) }
    func windowDidExitFullScreen(_ notification: Notification) { geometryChanged(notification) }

    func windowWillClose(_ notification: Notification) {
        guard notification.object as? NSWindow === window else { return }
        saveTimer?.invalidate()
        saveTimer = nil
        saveGeometry()
    }
}
