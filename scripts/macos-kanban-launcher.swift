import AppKit
import Darwin
import Foundation

private let port = 18990
private let origin = URL(string: "http://127.0.0.1:\(port)")!
private let boardURL = origin.appending(path: "mod-runtime/workflow-center/").absoluteString
    + "?workspace=sessions&source=local"

private func error(_ message: String) -> NSError {
    NSError(domain: "Newma Kanban", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
}

private func ensurePortAvailable() throws {
    let descriptor = socket(AF_INET, SOCK_STREAM, 0)
    guard descriptor >= 0 else { throw error("无法检查本机服务端口。") }
    defer { close(descriptor) }
    var reuse: Int32 = 1
    setsockopt(descriptor, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))
    var address = sockaddr_in()
    address.sin_family = sa_family_t(AF_INET)
    address.sin_port = UInt16(port).bigEndian
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    let result = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            bind(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
        }
    }
    guard result == 0 else { throw error("端口 \(port) 已被占用。请退出正在运行的旧版看板，再试一次。") }
}

@MainActor
private final class KanbanApplication: NSObject, NSApplicationDelegate {
    private let server = Process()
    private var stopping = false
    private var termination: DispatchSourceSignal?
    private var launchError: Error?
    private let stateOverride: URL?
    private let headless: Bool

    init(arguments: [String]) throws {
        headless = !arguments.isEmpty
        if arguments.isEmpty {
            stateOverride = nil
        } else if arguments.count == 2 && arguments[0] == "--test-state" && arguments[1].hasPrefix("/") {
            stateOverride = URL(filePath: arguments[1], directoryHint: .isDirectory)
        } else {
            throw error("无效的启动参数。")
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        signal(SIGTERM, SIG_IGN)
        let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        term.setEventHandler { [weak self] in self?.quit() }
        term.resume()
        termination = term
        if !headless { installMenu() }
        do { try launch() } catch { fail(error) }
    }

    private func launch() throws {
        try ensurePortAvailable()
        guard let resources = Bundle.main.resourceURL else { throw error("运行包缺少资源目录。") }
        let state = stateOverride ?? FileManager.default.homeDirectoryForCurrentUser
            .appending(path: "Library/Application Support/Newma Desk/local-kanban/data")
        try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        let log = state.appending(path: "kanban-startup.log")
        // Keep one startup log per account and do not log any environment variables.
        try Data().write(to: log, options: .atomic)
        let output = try FileHandle(forWritingTo: log)
        server.executableURL = resources.appending(path: "python/bin/python3.12")
        server.arguments = [
            "-I", "-B", "-m", "newma_workflow.workflow_runtime.local_sessions",
            "--port", String(port), "--frontend-dist", resources.appending(path: "dist-sessions").path,
            "--tasks-path", state.appending(path: "kanban-tasks.sqlite3").path,
            "--receipts-path", state.appending(path: "local-session-receipts.sqlite3").path,
        ]
        server.currentDirectoryURL = resources
        server.standardOutput = output
        server.standardError = output
        server.terminationHandler = { [weak self] child in
            let status = child.terminationStatus
            Task { @MainActor [weak self] in
                guard let self, !self.stopping else { return }
                self.fail(error("本机看板已退出（\(status)）。启动日志位于 \(log.path)。"))
            }
        }
        try server.run()
    }

    private func installMenu() {
        let menu = NSMenu()
        let app = NSMenuItem()
        menu.addItem(app)
        let actions = NSMenu()
        app.submenu = actions
        actions.addItem(withTitle: "在浏览器打开看板", action: #selector(openBoard), keyEquivalent: "o").target = self
        actions.addItem(.separator())
        actions.addItem(withTitle: "退出 Newma 看板", action: #selector(quit), keyEquivalent: "q").target = self
        NSApp.mainMenu = menu
    }

    @objc private func openBoard() {
        if let link = URL(string: boardURL) { NSWorkspace.shared.open(link) }
    }

    @objc private func quit() {
        stopping = true
        if server.isRunning {
            server.terminate()
            server.waitUntilExit()
        }
        NSApp.stop(nil)
        if let event = NSEvent.otherEvent(with: .applicationDefined, location: .zero, modifierFlags: [],
                                          timestamp: 0, windowNumber: 0, context: nil,
                                          subtype: 0, data1: 0, data2: 0) {
            NSApp.postEvent(event, atStart: true)
        }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        quit()
        return .terminateCancel
    }

    private func fail(_ failure: Error) {
        launchError = failure
        if !headless {
            NSApp.activate(ignoringOtherApps: true)
            let alert = NSAlert(error: failure)
            alert.messageText = "无法启动 Newma 看板"
            alert.runModal()
        }
        quit()
    }

    func run() -> Int32 {
        let app = NSApplication.shared
        app.setActivationPolicy(headless ? .prohibited : .regular)
        app.delegate = self
        app.run()
        if let launchError {
            FileHandle.standardError.write(Data((launchError.localizedDescription + "\n").utf8))
            return 1
        }
        return 0
    }
}

@main
private struct Main {
    @MainActor
    static func main() {
        do {
            exit(try KanbanApplication(arguments: Array(CommandLine.arguments.dropFirst())).run())
        } catch {
            FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
            exit(2)
        }
    }
}
