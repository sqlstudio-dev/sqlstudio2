import Foundation
import WebKit
import Darwin

/// One private helper per trusted main document. A navigation invalidates the pipe and pending reply.
final class AssistantBridge: NSObject, WKScriptMessageHandlerWithReply {
    private let trusted: (URL?) -> Bool
    private let script: URL
    private var child: Process?
    private var input: Pipe?
    private var output: Pipe?
    private var pending: ((Any?, String?) -> Void)?
    private var timeout: DispatchWorkItem?

    init(script: URL, trusted: @escaping (URL?) -> Bool) {
        self.script = script
        self.trusted = trusted
    }

    /// ENDLESS_ASSISTANT_PYTHON when set (development), else the private runtime in the app bundle
    /// (Contents/Resources/runtime/bin/python3), else the system's python3 for a development build without one.
    static func pythonExecutable(environment: [String: String] = ProcessInfo.processInfo.environment,
                                 resources: URL? = Bundle.main.resourceURL) -> URL {
        if let configured = environment["ENDLESS_ASSISTANT_PYTHON"], !configured.isEmpty { return URL(fileURLWithPath: configured) }
        if let bundled = resources?.appendingPathComponent("runtime/bin/python3"),
           FileManager.default.isExecutableFile(atPath: bundled.path) { return bundled }
        return URL(fileURLWithPath: "/usr/bin/python3")
    }

    func stop() {
        timeout?.cancel()
        timeout = nil
        if let process = child, process.isRunning { process.terminate() }
        child = nil
        input = nil
        output = nil
        let reply = pending
        pending = nil
        reply?(nil, "Assistant transport closed")
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, trusted(message.frameInfo.request.url), trusted(message.webView?.url),
              pending == nil, let body = message.body as? String, body.utf8.count <= 65535,
              !body.contains("\n"), !body.contains("\r") else {
            replyHandler(nil, "Assistant request unavailable")
            return
        }
        if child == nil {
            let process = Process(), stdin = Pipe(), stdout = Pipe()
            process.executableURL = AssistantBridge.pythonExecutable()
            process.arguments = ["-I", script.path]
            process.standardInput = stdin
            process.standardOutput = stdout
            _ = fcntl(stdin.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
            do { try process.run() } catch { replyHandler(nil, "Assistant runtime unavailable"); return }
            child = process
            input = stdin
            output = stdout
        }
        guard let process = child, let writer = input?.fileHandleForWriting, let reader = output?.fileHandleForReading else {
            replyHandler(nil, "Assistant runtime unavailable")
            return
        }
        pending = replyHandler
        let deadline = DispatchWorkItem { [weak self] in self?.stop() }
        timeout = deadline
        DispatchQueue.main.asyncAfter(deadline: .now() + 5, execute: deadline)
        DispatchQueue.global().async {
            let result: String?
            do {
                try writer.write(contentsOf: Data((body + "\n").utf8))
                var line = Data()
                while line.count < 65536 && line.last != 10 {
                    let chunk = reader.availableData
                    if chunk.isEmpty { break }
                    line.append(chunk)
                }
                result = line.count <= 65536 && line.last == 10 ? String(data: line, encoding: .utf8) : nil
            } catch { result = nil }
            DispatchQueue.main.async {
                guard self.child === process else { return }
                guard let result = result else { self.stop(); return }
                self.timeout?.cancel()
                self.timeout = nil
                let reply = self.pending
                self.pending = nil
                reply?(result, nil)
            }
        }
    }
}
