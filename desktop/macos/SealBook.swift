// SealBook menu bar app (macOS 12+).
// Double-click: opens the viewer and puts a wax-seal status icon in the menu bar.
// The icon is green while the hash chain verifies, red (with a notification) when it breaks.
// It only runs the local `sealbook` CLI (status --json / view); it never touches the log itself.
import AppKit
import ServiceManagement
import UserNotifications

struct LaunchConfig: Decodable {
    let node: String
    let script: String
    let home: String?
}

struct Alert: Decodable {
    let ko: String
    let en: String
    let name: String?
    let preview: String?
}

struct Status: Decodable {
    let ok: Bool
    let records: Int
    let last: String?
    let issues: [String]
    let viewer: String?
    let alerts_high: Int?
    let alerts_medium: Int?
    let last_alert: Alert?
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var item: NSStatusItem!
    private var config: LaunchConfig?
    private var lastOK: Bool?
    private var lastHigh: Int?
    private var current: Status?
    private var timer: Timer?
    private let ko = (Locale.preferredLanguages.first ?? "").hasPrefix("ko")
    private let launchedAt = Date()
    private let background = CommandLine.arguments.contains("--background")
    private var lastOpen = Date.distantPast

    private func L(_ ko: String, _ en: String) -> String { self.ko ? ko : en }

    func applicationDidFinishLaunching(_ notification: Notification) {
        config = loadConfig()
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.image = AppDelegate.seal(state: nil)
        item.button?.toolTip = "SealBook"
        rebuildMenu()
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
        refresh()
        timer = Timer.scheduledTimer(withTimeInterval: 20, repeats: true) { [weak self] _ in self?.refresh() }
        if !background { openViewer() }
    }

    // Launching the app again (Dock, Finder, Spotlight) just opens the viewer.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        // LaunchServices may send a reopen right after launch: don't open a second tab, and stay quiet in --background starts.
        if Date().timeIntervalSince(launchedAt) > 3 || !background { openViewer() }
        return false
    }

    private func loadConfig() -> LaunchConfig? {
        guard let url = Bundle.main.url(forResource: "sealbook", withExtension: "json"),
              let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(LaunchConfig.self, from: data)
    }

    private func runCLI(_ args: [String], done: ((Int32, Data) -> Void)? = nil) {
        guard let cfg = config else { return }
        DispatchQueue.global(qos: .utility).async {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: cfg.node)
            var a = [cfg.script] + args
            if let home = cfg.home { a += ["--home", home] }
            p.arguments = a
            let out = Pipe()
            p.standardOutput = out
            p.standardError = FileHandle.nullDevice
            do { try p.run() } catch { DispatchQueue.main.async { done?(-1, Data()) }; return }
            let data = out.fileHandleForReading.readDataToEndOfFile()
            p.waitUntilExit()
            DispatchQueue.main.async { done?(p.terminationStatus, data) }
        }
    }

    @objc private func refresh() {
        runCLI(["status", "--json"]) { [weak self] _, data in
            guard let self = self else { return }
            let st = try? JSONDecoder().decode(Status.self, from: data)
            self.current = st
            self.item.button?.image = AppDelegate.seal(state: st?.ok)
            if let st = st {
                if self.lastOK == true && !st.ok { self.notifyBroken(st) }
                self.lastOK = st.ok
                let high = st.alerts_high ?? 0
                if let prev = self.lastHigh, high > prev { self.notifyRisk(st) }
                self.lastHigh = high
            }
            self.rebuildMenu()
        }
    }

    @objc private func openViewer() {
        if Date().timeIntervalSince(lastOpen) < 2 { return }
        lastOpen = Date()
        runCLI(["view"])
    }

    private func notifyBroken(_ st: Status) {
        let c = UNMutableNotificationContent()
        c.title = L("SealBook: 봉인이 깨졌습니다", "SealBook: seal broken")
        c.body = st.issues.first ?? L("기록이 바뀌었거나 지워졌습니다.", "Records were changed or removed.")
        c.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "sealbook-broken", content: c, trigger: nil))
    }

    private func notifyRisk(_ st: Status) {
        let c = UNMutableNotificationContent()
        c.title = L("SealBook: 위험 행동 감지", "SealBook: risky action")
        if let a = st.last_alert {
            c.subtitle = ko ? a.ko : a.en
            c.body = String(((a.name ?? "") + " " + (a.preview ?? "")).prefix(180))
        }
        c.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "sealbook-risk-\(Date().timeIntervalSince1970)", content: c, trigger: nil))
    }

    private func rebuildMenu() {
        let m = NSMenu()
        let head: String
        if config == nil {
            head = L("설정 파일이 없습니다 (sealbook install-app 다시 실행)", "Missing config (run sealbook install-app again)")
        } else if let st = current {
            head = st.ok ? L("✅ 봉인 온전함 · 기록 \(st.records)개", "✅ Seal intact · \(st.records) records")
                         : L("❌ 봉인이 깨졌습니다", "❌ Seal broken")
        } else {
            head = L("확인 중…", "Checking…")
        }
        let h = NSMenuItem(title: head, action: nil, keyEquivalent: "")
        h.isEnabled = false
        m.addItem(h)
        if let st = current, !st.ok, let first = st.issues.first {
            let i = NSMenuItem(title: "   " + String(first.prefix(70)), action: nil, keyEquivalent: "")
            i.isEnabled = false
            m.addItem(i)
        }
        if let st = current, (st.alerts_high ?? 0) + (st.alerts_medium ?? 0) > 0 {
            let i = NSMenuItem(title: L("⚠ 위험 행동 \(st.alerts_high ?? 0)건 · 주의 \(st.alerts_medium ?? 0)건", "⚠ \(st.alerts_high ?? 0) risky · \(st.alerts_medium ?? 0) caution"), action: #selector(openViewer), keyEquivalent: "")
            i.target = self
            m.addItem(i)
        }
        if let last = current?.last, let d = ISO8601DateFormatter.withFraction.date(from: last) {
            let f = DateFormatter()
            f.dateStyle = .short
            f.timeStyle = .short
            let i = NSMenuItem(title: L("마지막 기록: ", "Last record: ") + f.string(from: d), action: nil, keyEquivalent: "")
            i.isEnabled = false
            m.addItem(i)
        }
        m.addItem(.separator())
        m.addItem(withTitle: L("화면 열기", "Open viewer"), action: #selector(openViewer), keyEquivalent: "o").target = self
        m.addItem(withTitle: L("지금 검증", "Verify now"), action: #selector(refresh), keyEquivalent: "r").target = self
        if #available(macOS 13.0, *) {
            let auto = NSMenuItem(title: L("로그인할 때 실행", "Open at login"), action: #selector(toggleLogin), keyEquivalent: "")
            auto.target = self
            auto.state = SMAppService.mainApp.status == .enabled ? .on : .off
            m.addItem(auto)
        }
        m.addItem(.separator())
        m.addItem(withTitle: L("SealBook 종료", "Quit SealBook"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        item.menu = m
    }

    @objc private func toggleLogin() {
        if #available(macOS 13.0, *) {
            do {
                if SMAppService.mainApp.status == .enabled { try SMAppService.mainApp.unregister() }
                else { try SMAppService.mainApp.register() }
            } catch {
                let a = NSAlert()
                a.messageText = L("로그인 항목을 바꾸지 못했습니다", "Could not change the login item")
                a.informativeText = error.localizedDescription
                a.runModal()
            }
            rebuildMenu()
        }
    }

    /// 18pt wax seal: green = intact, red = broken, gray = unknown.
    static func seal(state: Bool?) -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let img = NSImage(size: size, flipped: false) { rect in
            let color: NSColor = state == nil ? NSColor(white: 0.55, alpha: 1)
                : state! ? NSColor(red: 0.12, green: 0.42, blue: 0.30, alpha: 1)
                : NSColor(red: 0.70, green: 0.16, blue: 0.12, alpha: 1)
            let c = NSPoint(x: rect.midX, y: rect.midY)
            let path = NSBezierPath()
            let n = 96
            for i in 0...n {
                let a = Double(i) / Double(n) * 2 * Double.pi
                let r = 7.6 + 0.9 * cos(12 * a)
                let p = NSPoint(x: c.x + CGFloat(r * cos(a)), y: c.y + CGFloat(r * sin(a)))
                if i == 0 { path.move(to: p) } else { path.line(to: p) }
            }
            path.close()
            color.setFill()
            path.fill()
            let mark = NSBezierPath()
            mark.lineWidth = 1.9
            mark.lineCapStyle = .round
            mark.lineJoinStyle = .round
            if state == false {
                mark.move(to: NSPoint(x: c.x, y: c.y + 3.6)); mark.line(to: NSPoint(x: c.x, y: c.y - 0.6))
                mark.move(to: NSPoint(x: c.x, y: c.y - 3.4)); mark.line(to: NSPoint(x: c.x, y: c.y - 3.5))
            } else if state == true {
                mark.move(to: NSPoint(x: c.x - 3.3, y: c.y + 0.1)); mark.line(to: NSPoint(x: c.x - 0.9, y: c.y - 2.4)); mark.line(to: NSPoint(x: c.x + 3.4, y: c.y + 2.6))
            } else {
                mark.move(to: NSPoint(x: c.x - 2.6, y: c.y)); mark.line(to: NSPoint(x: c.x + 2.6, y: c.y))
            }
            NSColor(red: 0.98, green: 0.93, blue: 0.85, alpha: 1).setStroke()
            mark.stroke()
            return true
        }
        img.isTemplate = false
        return img
    }
}

extension ISO8601DateFormatter {
    static let withFraction: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
