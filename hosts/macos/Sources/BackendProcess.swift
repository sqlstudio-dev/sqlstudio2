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

import Foundation
import Security

/// How to start the backend: the interpreter, backend/desktop_backend.py and the per-user config.json.
struct BackendLaunch {
    let python: URL
    let script: URL
    let config: URL
    var extraArguments: [String] = []

    /// The backend in the app bundle (Resources/backend with desktop_backend.py and app/), or the folder named by
    /// ENDLESS_BACKEND_DIR; nil for a development build without one, whose backend is started separately.
    static func resolve(config: URL, environment: [String: String] = ProcessInfo.processInfo.environment,
                        resources: URL? = Bundle.main.resourceURL) -> BackendLaunch? {
        let folder: URL
        if let configured = environment["ENDLESS_BACKEND_DIR"], !configured.isEmpty {
            folder = URL(fileURLWithPath: configured, isDirectory: true)
        } else if let resources {
            folder = resources.appendingPathComponent("backend", isDirectory: true)
        } else {
            return nil
        }
        let script = folder.appendingPathComponent("desktop_backend.py")
        let manager = FileManager.default
        guard manager.fileExists(atPath: script.path), manager.fileExists(atPath: folder.appendingPathComponent("app/main.py").path) else {
            return nil
        }
        return BackendLaunch(python: AssistantBridge.pythonExecutable(environment: environment, resources: resources), script: script, config: config)
    }

    /// ENDLESS_BACKEND_READY_TIMEOUT in seconds (1 to 600) when set, otherwise 60 seconds.
    static func readyTimeout(environment: [String: String] = ProcessInfo.processInfo.environment) -> TimeInterval {
        if let text = environment["ENDLESS_BACKEND_READY_TIMEOUT"], let seconds = Int(text), (1...600).contains(seconds) {
            return TimeInterval(seconds)
        }
        return 60
    }
}

/// Start-up failed. `reason`: the backend's reason, or exited, timeout, protocol or launch_failed.
struct BackendStartError: Error {
    let reason: String
    let message: String
    var logPath: String?
}

/// The backend child this host owns. It is started with a fresh launch identifier on stdin and accepted only when its
/// own stdout reports that identifier. stdin stays open as the child's lifeline: when the host quits or dies, the pipe
/// closes and the backend shuts down.
final class BackendProcess {
    private static let maxReportLength = 65536
    private static let shutdownGrace: TimeInterval = 5

    let port: Int
    /// This launch's credential: every API request must carry it in X-Endless-Credential. Given only to the trusted
    /// page, never put in a URL, a log or config.json.
    let credential: String
    /// Why the port could not be saved to config.json; the backend runs regardless.
    let configError: String?
    /// Called on the main queue when the child ends while the host still owns it.
    var onUnexpectedExit: (() -> Void)?
    private let process: Process
    private let input: Pipe
    private var stopped = false

    private init(process: Process, input: Pipe, port: Int, credential: String, configError: String?) {
        self.process = process
        self.input = input
        self.port = port
        self.credential = credential
        self.configError = configError
    }

    var baseURL: URL { URL(string: "http://127.0.0.1:\(port)/")! }

    /// Starts the backend; `completion` runs once on the main queue.
    static func start(_ launch: BackendLaunch, timeout: TimeInterval,
                      completion: @escaping (Result<BackendProcess, BackendStartError>) -> Void) {
        let process = Process(), input = Pipe(), output = Pipe()
        process.executableURL = launch.python
        process.arguments = ["-I", launch.script.path, "--config", launch.config.path] + launch.extraArguments
        process.currentDirectoryURL = launch.script.deletingLastPathComponent()
        process.standardInput = input
        process.standardOutput = output
        _ = fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        do { try process.run() } catch {
            completion(.failure(BackendStartError(reason: "launch_failed",
                message: "The backend's Python runtime could not be started (\(launch.python.path)): \(error.localizedDescription)")))
            return
        }

        let instance = randomIdentifier(bytes: 16)
        let credential = randomIdentifier(bytes: 32)
        var finished = false
        func finish(_ result: Result<BackendProcess, BackendStartError>) {
            guard !finished else { return }
            finished = true
            if case .failure = result { DispatchQueue.global().async { terminate(process, input: input) } }
            completion(result)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + timeout) {
            finish(.failure(BackendStartError(reason: "timeout", message: "The backend did not become ready within \(Int(timeout)) seconds.")))
        }
        DispatchQueue.global().async {
            try? input.fileHandleForWriting.write(contentsOf: Data("{\"instance\":\"\(instance)\",\"credential\":\"\(credential)\"}\n".utf8))
            let reader = output.fileHandleForReading
            var line = Data()
            while line.count <= maxReportLength && line.last != 10 {
                let chunk = reader.availableData
                if chunk.isEmpty { break }
                line.append(chunk)
            }
            let complete = line.last == 10 && line.count <= maxReportLength
            DispatchQueue.main.async {
                guard complete else {
                    let message = process.isRunning ? "The backend closed its report channel during start-up."
                        : "The backend stopped during start-up (exit code \(process.terminationStatus))."
                    finish(.failure(BackendStartError(reason: "exited", message: message)))
                    return
                }
                switch parseReport(line, instance: instance) {
                case .failure(let error):
                    finish(.failure(error))
                case .success(let report):
                    let backend = BackendProcess(process: process, input: input, port: report.port, credential: credential,
                                                 configError: report.configError)
                    process.terminationHandler = { [weak backend] _ in
                        DispatchQueue.main.async {
                            guard let backend, !backend.stopped else { return }
                            backend.stopped = true
                            backend.onUnexpectedExit?()
                        }
                    }
                    if finished { backend.stop() } else { finish(.success(backend)) }
                }
            }
        }
    }

    /// The child's one report; anything malformed, or carrying another launch's identifier, is refused.
    static func parseReport(_ line: Data, instance: String) -> Result<(port: Int, configError: String?), BackendStartError> {
        let refused = BackendStartError(reason: "protocol", message: "The backend's start-up report was not recognized.")
        guard let object = try? JSONSerialization.jsonObject(with: line) as? [String: Any],
              object["instance"] as? String == instance else { return .failure(refused) }
        switch object["event"] as? String {
        case "error":
            return .failure(BackendStartError(reason: object["reason"] as? String ?? "startup_failed",
                                              message: object["message"] as? String ?? "The backend could not start.",
                                              logPath: object["log"] as? String))
        case "ready":
            guard let port = object["port"] as? Int, (1...65535).contains(port) else { return .failure(refused) }
            return .success((port, object["configError"] as? String))
        default:
            return .failure(refused)
        }
    }

    /// Closes the lifeline so the backend shuts down cleanly, then ends it if it has not. Blocks for at most a few seconds.
    func stop() {
        guard !stopped else { return }
        stopped = true
        BackendProcess.terminate(process, input: input)
    }

    private static func terminate(_ process: Process, input: Pipe) {
        try? input.fileHandleForWriting.close()
        let deadline = Date().addingTimeInterval(shutdownGrace)
        while process.isRunning && Date() < deadline { usleep(50_000) }
        guard process.isRunning else { return }
        process.terminate()
        usleep(1_000_000)
        if process.isRunning { kill(process.processIdentifier, SIGKILL) }
    }

    /// Hex of `count` bytes from the system's secure random generator.
    private static func randomIdentifier(bytes count: Int) -> String {
        var bytes = [UInt8](repeating: 0, count: count)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            fatalError("The system's secure random generator failed.")
        }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    /// The script run at the start of every document: on the trusted page only, it defines window.__ENDLESS_DESKTOP__
    /// with this backend's address and credential (web/src/api/apiRuntime.ts), read-only. The check uses protocol and
    /// host rather than location.origin, which WebKit may report as "null" for the app's URL scheme.
    func pageScript(trustedOrigin: String) -> String {
        let origin = String(decoding: try! JSONEncoder().encode(trustedOrigin), as: UTF8.self)
        return "(() => { if (location.protocol + '//' + location.host !== \(origin)) return; "
            + "Object.defineProperty(window, '__ENDLESS_DESKTOP__', { value: Object.freeze("
            + "{ apiUrl: 'http://127.0.0.1:\(port)', credential: '\(credential)' }) }); })();"
    }
}
