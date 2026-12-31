import AppKit
import WebKit

@main
@MainActor
final class CoS: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate {
    static let shared = CoS()
    static let fallbackHome = URL(string: "http://127.0.0.1:4517")!
    static let name = Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String ?? "CoS"

    var home = [
        UserDefaults.standard.string(forKey: "url"),
        Bundle.main.object(forInfoDictionaryKey: "CoSURL") as? String,
    ].lazy.compactMap { $0.flatMap(URL.init(string:)) }.first { $0.host != nil } ?? fallbackHome
    var openOutside: (URL) -> Void = { NSWorkspace.shared.open($0) }
    var activate: () -> Void = { NSApp.activate() }
    lazy var launcher = Launcher(app: self)
    private var hotkeyProblem: String?
    private var hideAfterFullScreen = false

    let webView = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
    let window = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 1100, height: 800),
        styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    let failure = NSStackView()
    private let failureReason = NSTextField(wrappingLabelWithString: "")
    private var lastCrash = Date.distantPast

    static func main() {
        NSApplication.shared.delegate = shared
        NSApplication.shared.run()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSWindow.allowsAutomaticWindowTabbing = false
        #if CHECK
        let fallbackHotkey = "none"
        #else
        let fallbackHotkey = "option+space"
        #endif
        hotkeyProblem = launcher.register(UserDefaults.standard.string(forKey: "hotkey") ?? fallbackHotkey)
        NSApp.mainMenu = mainMenu()

        webView.navigationDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        let zoom = UserDefaults.standard.double(forKey: "zoom")
        if zoom > 0 { webView.pageZoom = zoom }

        failure.orientation = .vertical
        failure.spacing = 12
        failure.isHidden = true
        failureReason.alignment = .center
        failureReason.preferredMaxLayoutWidth = 420
        failure.addArrangedSubview(failureReason)
        failure.addArrangedSubview(NSButton(title: "再読み込み", target: self, action: #selector(reload)))

        let content = NSView()
        for view in [webView, failure] {
            view.translatesAutoresizingMaskIntoConstraints = false
            content.addSubview(view)
        }
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: content.topAnchor),
            webView.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            failure.centerXAnchor.constraint(equalTo: content.centerXAnchor),
            failure.centerYAnchor.constraint(equalTo: content.centerYAnchor),
        ])

        window.title = CoS.name
        window.contentView = content
        window.contentMinSize = NSSize(width: 360, height: 400)
        window.isReleasedWhenClosed = false
        window.isRestorable = false
        window.delegate = self
        if !window.setFrameUsingName("main") { window.center() }
        window.setFrameAutosaveName("main")
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(webView)

        webView.load(URLRequest(url: home))
        launcher.load()
        #if CHECK
        Check.start(self)
        #endif
    }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

    // MARK: 閉じる

    // ランチャーを呼べるように、窓は隠すだけにしてアプリは残す。
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if window.styleMask.contains(.fullScreen) {
            hideAfterFullScreen = true
            window.toggleFullScreen(nil)
        } else {
            window.orderOut(nil)
        }
        return false
    }

    func windowDidExitFullScreen(_ notification: Notification) {
        if hideAfterFullScreen { window.orderOut(nil) }
        hideAfterFullScreen = false
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        showWindow()
        return false
    }

    private func showWindow() {
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        confirmLeaving([webView, launcher.webView], to: "終了") { NSApp.reply(toApplicationShouldTerminate: $0) }
        return .terminateLater
    }

    // WKWebView は、閉じるときも読み込み直すときも beforeunload の確認を出さない。公開の API に受け口が無いので、ページに直接たずねる。
    private func confirmLeaving(_ pages: [WKWebView], to action: String, then finish: @escaping (Bool) -> Void) {
        var answered = false
        var waiting = pages.count
        let answer = { (held: Bool) in
            if answered { return }
            answered = true
            guard held else { return finish(true) }
            self.launcher.hide()
            self.activate()
            let alert = NSAlert()
            alert.messageText = "送り終わっていない文があります"
            alert.informativeText = "\(action)すると、その文は失われます。"
            alert.addButton(withTitle: "キャンセル")
            alert.addButton(withTitle: action)
            finish(alert.runModal() == .alertSecondButtonReturn)
        }
        for page in pages {
            page.evaluateJavaScript("!dispatchEvent(new Event('beforeunload', { cancelable: true }))") { held, _ in
                waiting -= 1
                if held as? Bool == true { answer(true) } else if waiting == 0 { answer(false) }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { answer(false) }
    }

    // MARK: 読み込み

    @objc func reload() {
        guard failure.isHidden else { return load() }
        confirmLeaving([webView], to: "再読み込み") { if $0 { self.load() } }
    }

    private func load() {
        if let url = webView.url, isHome(url) {
            webView.reload()
        } else {
            webView.load(URLRequest(url: home))
        }
    }

    func isHome(_ url: URL) -> Bool {
        url.scheme == home.scheme && url.host == home.host && url.port == home.port
    }

    private func show(failure reason: String?) {
        failureReason.stringValue = reason ?? ""
        failure.isHidden = reason == nil
        webView.isHidden = reason != nil
        if reason == nil { window.makeFirstResponder(webView) }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        let opensNewWindow = action.targetFrame == nil
        guard opensNewWindow || (action.navigationType == .linkActivated && action.targetFrame!.isMainFrame) else { return .allow }
        if isHome(url) || url.host != nil && url.host == webView.url?.host {
            guard opensNewWindow else { return .allow }
            webView.load(URLRequest(url: url))
        } else if ["http", "https", "mailto"].contains(url.scheme) {
            openOutside(url)
        }
        return .cancel
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        show(failure: nil)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let error = error as NSError
        let interruptedByPolicy = error.domain == "WebKitErrorDomain" && error.code == 102
        if error.code == NSURLErrorCancelled || interruptedByPolicy { return }
        show(failure: "\(home.host ?? "") を開けませんでした。\n\(error.localizedDescription)")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        let crashedAgain = lastCrash.timeIntervalSinceNow > -10
        lastCrash = Date()
        if crashedAgain {
            show(failure: "画面の表示が繰り返し停止しました。")
        } else {
            load()
        }
    }

    // MARK: 画面の中の移動

    // 画面の中で移る。読み込み直すと、送り終わっていない文が失われる。
    func show(path: String, forward: Bool = true) {
        if forward {
            showWindow()
            activate()
        }
        let target = URL(string: path, relativeTo: home)!.absoluteURL
        guard failure.isHidden, let url = webView.url, isHome(url) else {
            webView.load(URLRequest(url: target))
            return
        }
        let move = "document.getElementById('root') ? (location.pathname === path || (history.pushState(null, '', path), dispatchEvent(new PopStateEvent('popstate'))), true) : false"
        webView.callAsyncJavaScript("return \(move)", arguments: ["path": path], in: nil, in: .page) { result in
            if case .success(let moved) = result, moved as? Bool == true { return }
            self.webView.load(URLRequest(url: target))
        }
    }

    @objc private func openSettings() { show(path: "/settings") }

    @objc private func openLauncher() { launcher.show() }

    // MARK: 拡大縮小

    private func setZoom(_ zoom: Double) {
        webView.pageZoom = min(max(zoom, 0.5), 3)
        UserDefaults.standard.set(webView.pageZoom, forKey: "zoom")
    }

    @objc private func zoomIn() { setZoom(webView.pageZoom + 0.1) }
    @objc private func zoomOut() { setZoom(webView.pageZoom - 0.1) }
    @objc private func resetZoom() { setZoom(1) }

    // MARK: メニュー

    private func mainMenu() -> NSMenu {
        let bar = NSMenu()
        func add(_ title: String, _ items: [NSMenuItem]) {
            let menu = NSMenu(title: title)
            menu.items = items
            let holder = NSMenuItem()
            holder.submenu = menu
            bar.addItem(holder)
        }
        func item(_ title: String, _ action: Selector, _ key: String) -> NSMenuItem {
            NSMenuItem(title: title, action: action, keyEquivalent: key)
        }
        // 宛先を決めないと、再読み込みは確認を通らずに WKWebView の reload へ届く。
        func own(_ title: String, _ action: Selector, _ key: String) -> NSMenuItem {
            let item = item(title, action, key)
            item.target = self
            return item
        }
        // 「+」は配列によって Shift が要る。Shift なしの同じキー（US の「=」、JIS の「;」）でも拡大する。
        let unshiftedZoomIn = ["=", ";"].map { key in
            let hidden = own("拡大", #selector(zoomIn), key)
            hidden.isHidden = true
            hidden.allowsKeyEquivalentWhenHidden = true
            return hidden
        }
        let fullScreen = item("フルスクリーンにする", #selector(NSWindow.toggleFullScreen(_:)), "f")
        fullScreen.keyEquivalentModifierMask = [.command, .control]
        fullScreen.target = window
        let launcherTitle = launcher.hotkey.map { "ランチャーを開く（\($0.label)\(hotkeyProblem == nil ? "" : " に問題があります")）" } ?? "ランチャーを開く"
        let launcherItem = own(launcherTitle, #selector(openLauncher), "")
        launcherItem.toolTip = hotkeyProblem
        add(CoS.name, [
            launcherItem,
            own("設定…", #selector(openSettings), ","),
            .separator(),
            item("\(CoS.name)を隠す", #selector(NSApplication.hide(_:)), "h"),
            .separator(),
            item("\(CoS.name)を終了", #selector(NSApplication.terminate(_:)), "q"),
        ])
        add("編集", [
            item("取り消す", Selector(("undo:")), "z"),
            item("やり直す", Selector(("redo:")), "Z"),
            .separator(),
            item("カット", #selector(NSText.cut(_:)), "x"),
            item("コピー", #selector(NSText.copy(_:)), "c"),
            item("ペースト", #selector(NSText.paste(_:)), "v"),
            item("すべてを選択", #selector(NSText.selectAll(_:)), "a"),
        ])
        add("表示", [
            own("再読み込み", #selector(reload), "r"),
            item("戻る", #selector(WKWebView.goBack(_:)), "["),
            .separator(),
            own("拡大", #selector(zoomIn), "+"),
        ] + unshiftedZoomIn + [
            own("縮小", #selector(zoomOut), "-"),
            own("実際のサイズ", #selector(resetZoom), "0"),
            .separator(),
            fullScreen,
        ])
        add("ウインドウ", [
            item("しまう", #selector(NSWindow.performMiniaturize(_:)), "m"),
            item("閉じる", #selector(NSWindow.performClose(_:)), "w"),
        ])
        return bar
    }
}
