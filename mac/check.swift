import AppKit
import Darwin
import WebKit

// check.sh だけが組み込む。操作は自分の窓の中だけに送り、本人のブラウザとクリップボードには触らない。
@MainActor
enum Check {
    static let environment = ProcessInfo.processInfo.environment
    static var app: CoS!
    static var webView: WKWebView { app.webView }
    static var failed = false
    static var outside: [URL] = []

    static func start(_ app: CoS) {
        self.app = app
        if environment["COS_CHECK_KEEP"] == nil {
            DispatchQueue.main.asyncAfter(deadline: .now() + 60) {
                expect("60秒で終わる", false)
                exit(1)
            }
        }
        app.openOutside = { outside.append($0) }
        usePrivatePasteboard()
        // 窓を本人の画面の前に出さないので、隠れた窓として扱われ、CoS の出現のアニメーションが透明のまま止まる。見えている窓と同じに扱わせる。
        app.webView.setValue(false, forKey: "windowOcclusionDetectionEnabled")
        Task {
            switch environment["COS_CHECK"] {
            case "time": await time()
            case "drive": await drive()
            case "look": await look()
            case "restart": await restart()
            case "unreachable": await unreachable()
            default: break
            }
            if environment["COS_CHECK_KEEP"] == nil { exit(failed ? 1 : 0) }
        }
    }

    static func expect(_ name: String, _ passed: Bool, _ detail: Any = "") {
        if !passed { failed = true }
        print(passed ? "ok  " : "FAIL", name, detail)
        fflush(stdout)
    }

    @discardableResult
    static func js(_ source: String) async -> Any? {
        try? await webView.callAsyncJavaScript(source, contentWorld: .page)
    }

    static func pause(_ seconds: Double) async {
        try? await Task.sleep(for: .seconds(seconds))
    }

    static func wait(_ seconds: Double = 6, for condition: () async -> Bool) async -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline {
            if await condition() { return true }
            await pause(0.02)
        }
        return false
    }

    static let composer = "document.querySelector('[data-testid=composer-input]')"
    static func composerReady() async -> Bool { await js("return !!\(composer) && !\(composer).disabled") as? Bool == true }
    static func draft() async -> String { await js("return \(composer)?.value") as? String ?? "" }
    static func sent() async -> Int { await js("return document.querySelectorAll('[data-role=user]').length") as? Int ?? -1 }

    static func snapshot(_ name: String) async {
        guard let directory = environment["COS_CHECK_OUT"],
              let image = try? await webView.takeSnapshot(configuration: nil),
              let bitmap = image.tiffRepresentation.flatMap(NSBitmapImageRep.init(data:)) else { return expect("撮影 \(name)", false) }
        try? bitmap.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: "\(directory)/\(name).png"))
    }

    // MARK: 差し替え

    static var inputMethod: ((NSEvent) -> Bool)?

    static func swizzle(_ type: AnyClass, _ selector: Selector, _ make: (IMP) -> Any) {
        let method = class_getInstanceMethod(type, selector)!
        method_setImplementation(method, imp_implementationWithBlock(make(method_getImplementation(method))))
    }

    static func usePrivatePasteboard() {
        typealias Named = @convention(c) (AnyObject, Selector, NSString) -> NSPasteboard
        let named = NSSelectorFromString("pasteboardWithName:")
        swizzle(object_getClass(NSPasteboard.self)!, named) { original in
            let call = unsafeBitCast(original, to: Named.self)
            let block: @convention(block) (AnyObject, NSString) -> NSPasteboard = { target, name in
                call(target, named, name as String == NSPasteboard.Name.general.rawValue ? "local.cos.check" : name)
            }
            return block
        }
    }

    static var fullScreenToggles = 0

    // 本当にフルスクリーンにすると本人の画面を奪うので、届いた回数だけを数える。
    static func countFullScreenToggles() {
        swizzle(NSWindow.self, #selector(NSWindow.toggleFullScreen(_:))) { _ in
            let block: @convention(block) (AnyObject, AnyObject?) -> Void = { _, _ in fullScreenToggles += 1 }
            return block
        }
    }

    static func useFakeInputMethod() {
        typealias Handle = @convention(c) (AnyObject, Selector, NSEvent, @escaping @convention(block) (Bool) -> Void) -> Void
        let selector = NSSelectorFromString("handleEventByInputMethod:completionHandler:")
        swizzle(NSTextInputContext.self, selector) { original in
            let call = unsafeBitCast(original, to: Handle.self)
            let block: @convention(block) (AnyObject, NSEvent, @escaping @convention(block) (Bool) -> Void) -> Void = { target, event, done in
                if let inputMethod { done(inputMethod(event)) } else { call(target, selector, event, done) }
            }
            return block
        }
    }

    static func key(_ characters: String, _ code: UInt16, _ modifiers: NSEvent.ModifierFlags = [], ignoring: String? = nil) -> NSEvent {
        NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: modifiers, timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: app.window.windowNumber, context: nil, characters: characters, charactersIgnoringModifiers: ignoring ?? characters,
            isARepeat: false, keyCode: code)!
    }

    // 背面のアプリにはキーウインドウが無く、メニューの操作が窓に届かない。押したキーに当たる項目を探し、自分の窓へ直接渡す。
    static func command(_ characters: String) -> Bool {
        let items = NSApp.mainMenu!.items.flatMap { $0.submenu!.items }
        guard let item = items.first(where: { $0.keyEquivalent == characters && $0.keyEquivalentModifierMask == .command }) else { return false }
        if let target = item.target { return NSApp.sendAction(item.action!, to: target, from: item) }
        return app.window.firstResponder!.tryToPerform(item.action!, with: item) || NSApp.sendAction(item.action!, to: nil, from: item)
    }

    // MARK: 場面

    static func processAge() -> Double {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var name = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        sysctl(&name, 4, &info, &size, nil, 0)
        let start = info.kp_proc.p_un.__p_starttime
        return Date().timeIntervalSince1970 - Double(start.tv_sec) - Double(start.tv_usec) / 1e6
    }

    static func time() async {
        let ready = await wait(30, for: composerReady)
        let age = processAge()
        expect("起動から入力欄が使えるまで", ready, String(format: "%.3f", age))
    }

    // 使っているサーバーに向けてもよい場面。文は送らずに消す。
    static func look() async {
        expect("入力欄が出る", await wait(for: composerReady))
        _ = await wait { webView.inputContext != nil }
        let userInput = webView as! any NSTextInputClient
        userInput.insertText("入力の確認", replacementRange: NSRange(location: NSNotFound, length: 0))
        expect("文が入る", await wait(3) { await draft() == "入力の確認" })
        await snapshot("look")
        _ = command("a") && command("x")
        expect("消せる", await wait(3) { await draft() == "" })
    }

    static func drive() async {
        expect("入力欄が出る", await wait(for: composerReady))
        expect("安全な文脈で、クリップボードに書ける", await js("return isSecureContext && !!navigator.clipboard") as? Bool == true)

        let userInput = webView as! any NSTextInputClient
        let replacement = NSRange(location: NSNotFound, length: 0)
        await js("\(composer).focus(); window.keys = []; addEventListener('keydown', (e) => keys.push([e.key, e.keyCode, e.isComposing].join()), true); addEventListener('compositionend', () => keys.push('compositionend'), true)")
        useFakeInputMethod()
        inputMethod = { _ in
            userInput.setMarkedText("日本語", selectedRange: NSRange(location: 3, length: 0), replacementRange: replacement)
            return true
        }
        _ = await wait { webView.inputContext != nil }
        app.window.sendEvent(key("a", 0))
        _ = await wait(3) { await draft() == "日本語" }
        inputMethod = { _ in
            userInput.insertText("日本語", replacementRange: replacement)
            return true
        }
        app.window.sendEvent(key("\r", 36))
        await pause(1)
        let order = await js("return keys.join(' / ')") ?? ""
        let (confirmedDraft, confirmedSent) = (await draft(), await sent())
        expect("変換確定の Enter では送らない", confirmedDraft == "日本語" && confirmedSent == 0, order)
        await snapshot("1-composed")

        inputMethod = nil
        countFullScreenToggles()
        await js("window.fullScreenKeys = 0; window.takeFullScreen = false; addEventListener('keydown', (e) => { if (!(e.metaKey && e.ctrlKey && e.key === 'f')) return; fullScreenKeys++; if (takeFullScreen) e.preventDefault() }, true)")
        let pressFullScreen = {
            let event = key("\u{06}", 3, [.command, .control], ignoring: "f")
            if !app.window.performKeyEquivalent(with: event) { NSApp.sendEvent(event) }
        }
        let pageKeys = { await js("return fullScreenKeys") as? Int ?? -1 }
        for count in 1...2 {
            pressFullScreen()
            _ = await wait(3) { fullScreenToggles == count }
        }
        let seen = await pageKeys()
        expect("入力欄にいるときの ⌃⌘F は、ページを通って2回ともフルスクリーンの切り替えに届く", fullScreenToggles == 2 && seen == 2, "切り替え=\(fullScreenToggles) ページ=\(seen)")
        await js("takeFullScreen = true")
        pressFullScreen()
        _ = await wait(3) { await pageKeys() == 3 }
        await pause(1)
        expect("ページが ⌃⌘F を止めると、切り替わらない", fullScreenToggles == 2, fullScreenToggles)
        await js("takeFullScreen = false")
        expect("⌘A と ⌘C が効く", command("a") && command("c"))
        expect("写した文が入る", await wait(3) { NSPasteboard(name: .general).string(forType: .string) == "日本語" })
        expect("本人のクリップボードには触らない", NSPasteboard.general.string(forType: .string) != "日本語")
        expect("⌘X が効く", command("x"))
        expect("切り取ると空になる", await wait(3) { await draft() == "" })
        expect("⌘V が効く", command("v"))
        expect("貼った文が入る", await wait(3) { await draft() == "日本語" })
        expect("⌘Z が効く", command("z"))
        expect("取り消すと貼る前に戻る", await wait(3) { await draft() == "" })

        let board = NSPasteboard(name: .general)
        board.clearContents()
        board.setData(try! Data(contentsOf: URL(fileURLWithPath: environment["COS_CHECK_IMAGE"]!)), forType: .png)
        _ = command("v")
        expect("画像を貼ると添えられる", await wait(5) { await js("return !!document.querySelector('[data-testid=remove-image]')") as? Bool == true })
        await snapshot("2-image")

        userInput.insertText("こんにちは", replacementRange: replacement)
        _ = await wait(3) { await draft() == "こんにちは" }
        app.window.sendEvent(key("\r", 36))
        expect("ふつうの Enter で送る", await wait { await sent() == 1 })
        expect("返事が届く", await wait(20) { await js("return document.querySelector('[data-conversation-id]')?.dataset.runStatus") as? String == "done" })
        expect("文と返事が見える", await wait(3) {
            await js("return [...document.querySelectorAll('[data-role=user],[data-role=assistant]')].every((m) => getComputedStyle(m).opacity === '1')") as? Bool == true
        })
        await snapshot("3-replied")
        let conversation = webView.url

        await js("window.link = (href, target) => { const a = document.createElement('a'); a.href = href; a.target = target; document.body.append(a); a.click(); a.remove() }")
        await js("link('https://example.com/blank', '_blank')")
        await js("link('https://example.com/same', '')")
        await js("link('file:///etc/hosts', '_blank')")
        await pause(1)
        expect("外へのリンクは既定のブラウザへ渡す", outside.map(\.path) == ["/blank", "/same"], outside)
        expect("外へのリンクで画面は動かない", webView.url == conversation)
        await js("link('/favicon.svg', '_blank')")
        expect("CoS の中の別窓のリンクは、同じ窓で開く", await wait(5) { webView.url?.path == "/favicon.svg" && !webView.isLoading })
        expect("⌘[ が効く", command("["))
        expect("戻ると会話が出る", await wait { let ready = await composerReady(); return webView.url == conversation && ready })

        expect("⌘+ が効く", command("+") && command("=") && command(";"))
        expect("拡大する", abs(webView.pageZoom - 1.3) < 0.001, webView.pageZoom)
        expect("⌘- が効く", command("-"))
        expect("縮小する", abs(webView.pageZoom - 1.2) < 0.001, webView.pageZoom)
        expect("⌘0 が効く", command("0") && webView.pageZoom == 1)

        await js("window.mark = 1")
        expect("⌘R が効く", command("r"))
        expect("読み込み直す", await wait { let ready = await composerReady(); let mark = await js("return window.mark"); return ready && !(mark is Int) })

        await js("window.mark = 1; window.hold = (e) => e.preventDefault(); addEventListener('beforeunload', hold)")
        answerAlert(.alertFirstButtonReturn)
        _ = command("r")
        await pause(1)
        expect("送り終わっていない文があれば、読み込み直す前に確かめる", alerts == 1)
        expect("取り消すと、読み込み直さない", await js("return window.mark") as? Int == 1)
        answerAlert(.alertFirstButtonReturn)
        app.window.performClose(nil)
        await pause(1)
        expect("送り終わっていない文があれば、閉じる前に確かめる", alerts == 2 && app.window.isVisible)
        await js("removeEventListener('beforeunload', hold)")

        kill(webView.value(forKey: "_webProcessIdentifier") as! pid_t, SIGKILL)
        expect("画面のプロセスが止まると、読み込み直す", await wait { let ready = await composerReady(); let mark = await js("return window.mark"); return ready && !(mark is Int) })
        kill(webView.value(forKey: "_webProcessIdentifier") as! pid_t, SIGKILL)
        expect("続けて止まると、理由とボタンを出す", await wait(5) { !app.failure.isHidden })
        app.reload()
        expect("ボタンで戻る", await wait { let ready = await composerReady(); return ready && app.failure.isHidden })

        await js("document.cookie = 'check=kept; max-age=3600; path=/'; localStorage.setItem('check', 'kept')")
        app.window.setFrame(NSRect(x: 140, y: 160, width: 900, height: 700), display: true)
        await pause(2)
        print(failed ? "drive: 外れあり" : "drive: 全部通った")
        fflush(stdout)
        if failed { exit(1) }
        app.window.performClose(nil)
        await pause(5)
        expect("窓を閉じるとアプリが終わる", false)
    }

    static func restart() async {
        _ = await wait(for: composerReady)
        expect("Cookie が残る", (await js("return document.cookie") as? String)?.contains("check=kept") == true)
        expect("localStorage が残る", await js("return localStorage.getItem('check')") as? String == "kept")
        expect("窓の大きさと位置が残る", app.window.frame == NSRect(x: 140, y: 160, width: 900, height: 700), app.window.frame)
    }

    static func unreachable() async {
        expect("サーバーに届かないと、理由とボタンを出す", await wait { !app.failure.isHidden })
        let label = (app.failure.arrangedSubviews[0] as! NSTextField).stringValue
        print("    ", label.replacingOccurrences(of: "\n", with: " "))
        app.home = URL(string: environment["COS_CHECK_REAL"]!)!
        (app.failure.arrangedSubviews[1] as! NSButton).performClick(nil)
        expect("届くようになると、ボタンで戻る", await wait { let ready = await composerReady(); return ready && app.failure.isHidden })
    }

    static var alerts = 0
    static func answerAlert(_ response: NSApplication.ModalResponse) {
        let timer = Timer(timeInterval: 0.05, repeats: true) { timer in
            MainActor.assumeIsolated {
                guard NSApp.modalWindow != nil else { return }
                timer.invalidate()
                alerts += 1
                NSApp.stopModal(withCode: response)
            }
        }
        RunLoop.main.add(timer, forMode: .common)
    }
}
