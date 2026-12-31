import AppKit
import Carbon.HIToolbox
import WebKit

struct Hotkey: Equatable {
    let keyCode: Int
    let modifiers: Int
    let label: String

    private static let modifierKeys = [
        ("control", controlKey, "⌃"), ("option", optionKey, "⌥"), ("shift", shiftKey, "⇧"), ("command", cmdKey, "⌘"),
    ]
    private static let keys: [String: Int] = [
        "space": kVK_Space,
        "a": kVK_ANSI_A, "b": kVK_ANSI_B, "c": kVK_ANSI_C, "d": kVK_ANSI_D, "e": kVK_ANSI_E, "f": kVK_ANSI_F, "g": kVK_ANSI_G,
        "h": kVK_ANSI_H, "i": kVK_ANSI_I, "j": kVK_ANSI_J, "k": kVK_ANSI_K, "l": kVK_ANSI_L, "m": kVK_ANSI_M, "n": kVK_ANSI_N,
        "o": kVK_ANSI_O, "p": kVK_ANSI_P, "q": kVK_ANSI_Q, "r": kVK_ANSI_R, "s": kVK_ANSI_S, "t": kVK_ANSI_T, "u": kVK_ANSI_U,
        "v": kVK_ANSI_V, "w": kVK_ANSI_W, "x": kVK_ANSI_X, "y": kVK_ANSI_Y, "z": kVK_ANSI_Z,
        "f13": kVK_F13, "f14": kVK_F14, "f15": kVK_F15, "f16": kVK_F16, "f17": kVK_F17, "f18": kVK_F18, "f19": kVK_F19,
    ]

    // "option+space" の形。修飾キーの無い指定は、ふだんの入力を奪うので受けない。
    static func parse(_ text: String) -> Hotkey? {
        var parts = text.lowercased().split(separator: "+").map(String.init)
        guard let name = parts.popLast(), let keyCode = keys[name], !parts.isEmpty else { return nil }
        let used = modifierKeys.filter { parts.contains($0.0) }
        guard used.count == parts.count else { return nil }
        return Hotkey(
            keyCode: keyCode, modifiers: used.reduce(0) { $0 | $1.1 },
            label: used.map(\.2).joined() + (name == "space" ? "Space" : name.uppercased()))
    }

    var takenBySystem: Bool {
        var list: Unmanaged<CFArray>?
        guard CopySymbolicHotKeys(&list) == noErr, let all = list?.takeRetainedValue() as? [[String: Any]] else { return false }
        return all.contains {
            $0[kHISymbolicHotKeyEnabled as String] as? Bool == true && $0[kHISymbolicHotKeyCode as String] as? Int == keyCode
                && $0[kHISymbolicHotKeyModifiers as String] as? Int == modifiers
        }
    }
}

final class LauncherPanel: NSPanel {
    override var canBecomeKey: Bool { true }

    // 画面を読めなかったときは、ページが Esc を受けられないので、ここで閉じる。読めていれば、変換中の Esc を奪わないように何もしない。
    var closesOnCancel = false

    override func cancelOperation(_ sender: Any?) {
        if closesOnCancel { orderOut(nil) }
    }

    // アプリが前面でない間は、メニューのキー相当に頼れないので、編集の操作はここで渡す。
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection([.command, .control, .option, .shift])
        let key = event.charactersIgnoringModifiers?.lowercased() ?? ""
        if flags == .command, key == "w" {
            orderOut(nil)
            return true
        }
        let edits = ["x": "cut:", "c": "copy:", "v": "paste:", "a": "selectAll:", "z": "undo:"]
        let action = flags == .command ? edits[key] : flags == [.command, .shift] && key == "z" ? "redo:" : nil
        if let action, firstResponder?.tryToPerform(Selector((action)), with: self) == true { return true }
        return super.performKeyEquivalent(with: event)
    }
}

@MainActor
final class Launcher: NSObject, NSWindowDelegate, WKNavigationDelegate, WKScriptMessageHandler {
    static let width: CGFloat = 672
    static let messageName = "cosLauncher"

    private unowned let app: CoS
    let panel = LauncherPanel(
        contentRect: NSRect(x: 0, y: 0, width: Launcher.width, height: 140),
        styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    let webView: WKWebView
    var present: (LauncherPanel) -> Void = { $0.makeKeyAndOrderFront(nil) }
    private let failure = NSTextField(wrappingLabelWithString: "CoS を開けませんでした。もう一度開くと読み込み直します。")
    private var loaded = false
    private(set) var hotkey: Hotkey?
    private(set) var registration: OSStatus?
    private var reference: EventHotKeyRef?

    init(app: CoS) {
        self.app = app
        webView = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
        super.init()
        webView.configuration.userContentController.add(self, name: Launcher.messageName)
        webView.navigationDelegate = self
        webView.setValue(false, forKey: "drawsBackground")

        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.animationBehavior = .utilityWindow
        panel.delegate = self

        failure.alignment = .center
        failure.drawsBackground = true
        failure.backgroundColor = .windowBackgroundColor
        failure.isHidden = true
        // Auto Layout で貼ると、隠れたラベルの1行分の高さに、パネルが縮められる。
        let content = NSView(frame: panel.contentLayoutRect)
        for view in [webView, failure] as [NSView] {
            view.frame = content.bounds
            view.autoresizingMask = [.width, .height]
            content.addSubview(view)
        }
        panel.contentView = content
    }

    // MARK: ホットキー

    // 戻り値は、登録できなかった理由。
    @discardableResult
    func register(_ setting: String) -> String? {
        guard setting != "none" else { return nil }
        guard let key = Hotkey.parse(setting) else { return report("hotkey の指定「\(setting)」を読めません") }
        hotkey = key
        var pressed = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(
            GetApplicationEventTarget(),
            { _, _, _ in
                MainActor.assumeIsolated { CoS.shared.launcher.toggle() }
                return noErr
            }, 1, &pressed, nil, nil)
        // 専有を指定しないと、ほかのアプリが専有していても成功が返り、重なりに気付けない。
        let status = RegisterEventHotKey(
            UInt32(key.keyCode), UInt32(key.modifiers), EventHotKeyID(signature: 0x436f_534c, id: 1),
            GetApplicationEventTarget(), OptionBits(kEventHotKeyExclusive), &reference)
        registration = status
        if status != noErr { return report("\(key.label) を登録できません（\(status)）。ほかのアプリが使っている可能性があります") }
        if key.takenBySystem { return report("\(key.label) は、macOS のショートカットにも割り当てられています") }
        return nil
    }

    private func report(_ problem: String) -> String {
        NSLog("CoS のランチャー: %@", problem)
        return problem
    }

    // MARK: 開閉

    @objc func toggle() { panel.isVisible ? hide() : show() }

    func show() {
        place(height: panel.frame.height)
        present(panel)
        panel.makeFirstResponder(webView)
        if loaded { announce() } else { load() }
    }

    func hide() {
        guard panel.isVisible else { return }
        panel.orderOut(nil)
        webView.evaluateJavaScript("dispatchEvent(new Event('cos:launcher-hidden'))")
    }

    func windowDidResignKey(_ notification: Notification) { hide() }

    func load() {
        loaded = false
        webView.load(URLRequest(url: app.home.appendingPathComponent("launcher")))
    }

    private func announce() {
        webView.evaluateJavaScript("dispatchEvent(new Event('cos:launcher-shown'))")
    }

    private func place(height: CGFloat) {
        let mouse = NSEvent.mouseLocation
        guard let screen = NSScreen.screens.first(where: { $0.frame.contains(mouse) }) ?? NSScreen.main else { return }
        let area = screen.visibleFrame
        let top = area.maxY - area.height * 0.2
        panel.setFrame(NSRect(x: area.midX - Launcher.width / 2, y: top - height, width: Launcher.width, height: height), display: true)
    }

    private func resize(to height: CGFloat) {
        var frame = panel.frame
        frame.origin.y = frame.maxY - height
        frame.size.height = height
        panel.setFrame(frame, display: true)
        panel.invalidateShadow()
    }

    // MARK: 画面とのやりとり

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, origin.host == app.home.host, origin.port == app.home.port ?? 0,
              let body = message.body as? [String: Any] else { return }
        switch body["type"] as? String {
        case "close": hide()
        case "height":
            if let height = body["height"] as? Double, height > 0 { resize(to: min(CGFloat(height), 640)) }
        case "open":
            guard let path = body["path"] as? String, path == "/" || path.hasPrefix("/c/") else { return }
            // 送信を待つ間にほかへ移っていたら、前面は奪わない。
            let watching = panel.isVisible
            hide()
            app.show(path: path, forward: watching)
        default: break
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url, app.isHome(url), action.targetFrame != nil else { return .cancel }
        return .allow
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loaded = true
        failure.isHidden = true
        panel.closesOnCancel = false
        if panel.isVisible { announce() }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
        loaded = false
        failure.isHidden = false
        panel.closesOnCancel = true
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        loaded = false
        if panel.isVisible { load() }
    }
}
