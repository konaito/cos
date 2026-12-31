import AppKit
import Carbon.HIToolbox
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
            let limit = environment["COS_CHECK"] == "launcher" ? 150.0 : 60.0
            DispatchQueue.main.asyncAfter(deadline: .now() + limit) {
                expect("\(Int(limit))秒で終わる", false)
                exit(1)
            }
        }
        app.openOutside = { outside.append($0) }
        app.activate = { activations += 1 }
        // ランチャーは本人の画面の手前に出るので、検証では見えないまま後ろに置く。
        app.launcher.present = { panel in
            panel.level = .normal
            panel.alphaValue = 0
            panel.orderBack(nil)
        }
        app.launcher.webView.setValue(false, forKey: "windowOcclusionDetectionEnabled")
        usePrivatePasteboard()
        // 窓を本人の画面の前に出さないので、隠れた窓として扱われ、CoS の出現のアニメーションが透明のまま止まる。見えている窓と同じに扱わせる。
        app.webView.setValue(false, forKey: "windowOcclusionDetectionEnabled")
        Task {
            switch environment["COS_CHECK"] {
            case "time": await time()
            case "drive": await drive()
            case "look": await look()
            case "restart":
                await restart()
                await keys()
            case "launcher": await launcher()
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
        app.window.performClose(nil)
        await pause(1)
        expect("窓を閉じるのは、確かめずに隠すだけ", alerts == 1 && !app.window.isVisible)
        _ = app.applicationShouldHandleReopen(NSApp, hasVisibleWindows: false)
        expect("Dock のアイコンで窓が戻る", app.window.isVisible)
        answerAlert(.alertFirstButtonReturn)
        NSApp.terminate(nil)
        await pause(1)
        expect("送り終わっていない文があれば、終了する前に確かめる", alerts == 2 && app.window.isVisible, "alerts=\(alerts) visible=\(app.window.isVisible)")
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
        NSApp.terminate(nil)
        await pause(5)
        expect("終了するとアプリが終わる", false)
    }

    static var activations = 0
    static var panel: LauncherPanel { app.launcher.panel }

    @discardableResult
    static func page(_ source: String) async -> Any? {
        try? await app.launcher.webView.callAsyncJavaScript(source, contentWorld: .page)
    }

    static let launcherInput = "document.querySelector('[data-testid=launcher-input]')"
    static func launcherDraft() async -> String { await page("return \(launcherInput)?.value") as? String ?? "" }
    static func target() async -> String { await page("return document.querySelector('[data-part=launcher-target]')?.dataset.target") as? String ?? "" }
    static func conversations() async -> [String] {
        await page("return (await (await fetch('/api/conversations')).json()).map((c) => c.id)") as? [String] ?? []
    }
    static func said(_ id: String) async -> [String] {
        await page("return (await (await fetch('/api/conversations/\(id)/log')).json()).filter((e) => e.kind === 'user_queued').map((e) => e.text)") as? [String] ?? []
    }

    // 実際のキーは送らず、登録したホットキーが押された知らせを自分のアプリにだけ渡す。
    static func pressHotkey() {
        var event: EventRef?
        CreateEvent(nil, OSType(kEventClassKeyboard), UInt32(kEventHotKeyPressed), 0, EventAttributes(kEventAttributeNone), &event)
        SendEventToEventTarget(event, GetApplicationEventTarget())
    }

    static func panelKey(_ characters: String, _ code: Int, _ flags: NSEvent.ModifierFlags = []) -> NSEvent {
        NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: panel.windowNumber, context: nil, characters: characters, charactersIgnoringModifiers: characters,
            isARepeat: false, keyCode: UInt16(code))!
    }

    static func type(_ text: String) async {
        await page("\(launcherInput).focus(); \(launcherInput).select()")
        (app.launcher.webView as! any NSTextInputClient).insertText(text, replacementRange: NSRange(location: NSNotFound, length: 0))
        _ = await wait(3) { await launcherDraft() == text }
    }

    static func open() async {
        if !panel.isVisible { pressHotkey() }
        _ = await wait(5) { await page("return document.activeElement === \(launcherInput)") as? Bool == true }
        _ = await wait { app.launcher.webView.inputContext != nil }
    }

    static func shot(_ name: String) async {
        guard let directory = environment["COS_CHECK_OUT"],
              let image = try? await app.launcher.webView.takeSnapshot(configuration: nil),
              let bitmap = image.tiffRepresentation.flatMap(NSBitmapImageRep.init(data:)) else { return expect("撮影 \(name)", false) }
        try? bitmap.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: "\(directory)/\(name).png"))
    }

    static func launcher() async {
        expect("入力欄が出る", await wait(for: composerReady))
        expect("ホットキーを登録できる", app.launcher.registration == noErr, "\(app.launcher.hotkey?.label ?? "-") status=\(app.launcher.registration ?? -1) アクセシビリティの許可=\(AXIsProcessTrusted())")
        expect("始まりでは閉じている", !panel.isVisible)
        pressHotkey()
        expect("ホットキーで開く", await wait(3) { panel.isVisible })
        pressHotkey()
        expect("もう一度で閉じる", await wait(3) { !panel.isVisible })
        await open()
        expect("開くと入力欄に移る", await page("return document.activeElement === \(launcherInput)") as? Bool == true)
        app.launcher.webView.window?.sendEvent(panelKey("\u{1b}", kVK_Escape))
        expect("Esc で閉じる", await wait(3) { !panel.isVisible })

        await open()
        // 同じサーバーに前の回の会話が残るので、回ごとに違う語で見分ける。
        let tag = "庭\(UUID().uuidString.prefix(8))"
        let userInput = app.launcher.webView as! any NSTextInputClient
        let replacement = NSRange(location: NSNotFound, length: 0)
        let before = await conversations()
        await page("window.keys = []; addEventListener('keydown', (e) => keys.push([e.key, e.keyCode, e.isComposing].join()), true); addEventListener('compositionend', () => keys.push('compositionend'), true)")
        useFakeInputMethod()
        let marked = { (text: String) in
            userInput.setMarkedText(text, selectedRange: NSRange(location: text.utf16.count, length: 0), replacementRange: replacement)
        }
        inputMethod = { _ in
            marked("日本語")
            return true
        }
        panel.sendEvent(panelKey("a", kVK_ANSI_A))
        _ = await wait(3) { await launcherDraft() == "日本語" }
        let selected = await target()
        panel.sendEvent(panelKey("\u{F701}", kVK_DownArrow))
        panel.sendEvent(panelKey("\u{1b}", kVK_Escape))
        await pause(0.5)
        let kept = await target()
        expect("変換中の上下と Esc は、選択を動かさず、閉じない", panel.isVisible && kept == selected)
        inputMethod = { _ in
            userInput.insertText("日本語", replacementRange: replacement)
            return true
        }
        panel.sendEvent(panelKey("\r", kVK_Return))
        await pause(1)
        let order = await page("return keys.join(' / ')") ?? ""
        let (confirmed, unsent) = (await launcherDraft(), await conversations())
        expect("変換確定の Enter では送らない", confirmed == "日本語" && unsent == before && panel.isVisible, order)
        inputMethod = nil

        // 予測変換の確定は、打った読みより長い候補に置き換わる。
        inputMethod = { _ in
            marked("きょう")
            return true
        }
        panel.sendEvent(panelKey("a", kVK_ANSI_A))
        _ = await wait(3) { await launcherDraft() == "日本語きょう" }
        inputMethod = { _ in
            userInput.insertText("今日の予定", replacementRange: replacement)
            return true
        }
        panel.sendEvent(panelKey("\r", kVK_Return))
        await pause(1)
        let (predicted, stillUnsent) = (await launcherDraft(), await conversations())
        expect("予測変換の確定の Enter でも送らない", predicted == "日本語今日の予定" && stillUnsent == before && panel.isVisible, predicted)
        inputMethod = nil
        panel.sendEvent(panelKey("\r", kVK_Return))
        expect("確定した後の Enter で送る", await wait(5) { !panel.isVisible })
        _ = await wait { await path().hasPrefix("/c/") }
        let first = String(await path().dropFirst(3))
        await pause(1)
        let (sentOnce, onceAfter) = (await said(first), await conversations())
        expect("送るのは1回だけ", sentOnce == ["日本語今日の予定"] && onceAfter.count == before.count + 1, sentOnce)
        await open()
        await type("日本語")
        _ = panel.performKeyEquivalent(with: panelKey("a", kVK_ANSI_A, .command))
        _ = panel.performKeyEquivalent(with: panelKey("x", kVK_ANSI_X, .command))
        expect("パネルで ⌘A と ⌘X が効く", await wait(3) { await launcherDraft() == "" })
        _ = panel.performKeyEquivalent(with: panelKey("v", kVK_ANSI_V, .command))
        expect("パネルで ⌘V が効く", await wait(3) { await launcherDraft() == "日本語" })

        await js("history.pushState(null, '', '/'); dispatchEvent(new PopStateEvent('popstate'))")
        _ = await wait(for: composerReady)
        await js("\(composer).focus(); \(composer).select()")
        (webView as! any NSTextInputClient).insertText("メインの書きかけ", replacementRange: replacement)
        _ = await wait(3) { await draft() == "メインの書きかけ" }
        await js("window.kept = 1")
        let activated = activations
        await type("ゆっくり \(tag)の話")
        await pause(1.2)
        let asking = await page("return document.querySelector('[data-part=launcher-status]').textContent") as? String ?? ""
        let waitingTarget = await target()
        expect("候補を計算している間も、送り先は新しい会話", waitingTarget == "new" && !asking.isEmpty, "\(waitingTarget) \(asking)")
        let height = await page("return Math.ceil(document.querySelector('[data-launcher]').getBoundingClientRect().height)") as? Int ?? -1
        expect("パネルの高さが中身に合う", abs(panel.frame.height - CGFloat(height)) <= 1 && height > 100, "パネル=\(panel.frame.height) 中身=\(height) 表示域=\(await page("return innerHeight") ?? "-")")
        await shot("launcher-1-asking")
        let began = Date()
        panel.sendEvent(panelKey("\r", kVK_Return))
        expect("計算を待たずに送り、パネルが閉じる", await wait(3) { !panel.isVisible }, String(format: "%.2f秒", Date().timeIntervalSince(began)))
        _ = await wait { await path().hasPrefix("/c/") }
        let made = String(await path().dropFirst(3))
        let afterNew = await conversations()
        expect("新しい会話が1件できて、その会話が開く", afterNew.count == onceAfter.count + 1 && !onceAfter.contains(made), made)
        expect("新しい会話に文が届く", await wait { await said(made).contains("ゆっくり \(tag)の話") })
        expect("読み込み直さずに移り、前面に出す", await js("return window.kept") as? Int == 1 && app.window.isVisible && activations == activated + 1)
        _ = await wait(20) { await js("return document.querySelector('[data-conversation-id]')?.dataset.runStatus") as? String == "done" }

        await js("history.pushState(null, '', '/'); dispatchEvent(new PopStateEvent('popstate'))")
        expect("メインの書きかけが残る", await wait { await draft() == "メインの書きかけ" })
        app.window.performClose(nil)
        expect("窓を閉じてもアプリは残り、窓は隠れる", await wait(3) { !app.window.isVisible })

        await open()
        expect("送った後は入力が空", await launcherDraft() == "")
        let existing = await conversations()
        await type("あいまい \(tag)")
        expect("合う会話が先頭に出て、送り先になる", await wait(10) { await target() == made }, await target())
        await shot("launcher-2-best")
        panel.sendEvent(panelKey("\r", kVK_Return))
        expect("閉じていた窓が出て、その会話が開く", await wait { let now = await path(); return app.window.isVisible && now == "/c/\(made)" })
        expect("選んだ会話に文が届く", await wait { await said(made).contains("あいまい \(tag)") })
        let afterThread = await conversations()
        expect("会話は増えない", afterThread.count == existing.count, "\(existing.count) → \(afterThread.count)")
        var elsewhere = 0
        for id in afterThread where id != made {
            if await said(id).contains("あいまい \(tag)") { elsewhere += 1 }
        }
        expect("ほかの会話には届かない", elsewhere == 0, elsewhere)

        // ⌘Enter は、合う会話が先頭のときも、選び直した後も、計算中も、新しい会話に送る。
        let aimsThread = { await wait(10) { await target() != "new" } }
        let cases: [(String, String, () async -> Bool)] = [
            ("合う会話が先頭", "あいまい \(tag) 一", aimsThread),
            ("別の候補を選んだ後", "あいまい \(tag) 二", {
                guard await aimsThread() else { return false }
                let top = await target()
                panel.sendEvent(panelKey("\u{F701}", kVK_DownArrow))
                panel.sendEvent(panelKey("\u{F701}", kVK_DownArrow))
                return await wait(3) { let now = await target(); return now != "new" && now != top }
            }),
            ("計算中", "ゆっくり あいまい \(tag) 三", {
                await pause(1.2)
                return await target() == "new"
            }),
        ]
        for (name, text, ready) in cases {
            await open()
            let prior = await conversations()
            await type(text)
            let stage = await ready()
            let aimed = await target()
            await page("window.got = []; addEventListener('keydown', (e) => got.push([e.key, e.metaKey, e.keyCode, e.isComposing].join()), true)")
            if name == "合う会話が先頭" { await shot("launcher-3-command") }
            let handled = panel.performKeyEquivalent(with: panelKey("\r", kVK_Return, .command))
            if !handled { panel.sendEvent(panelKey("\r", kVK_Return, .command)) }
            await pause(0.3)
            print("     ページに届いたキー:", await page("return window.got?.join(' / ') ?? '（読み直した後）'") ?? "-")
            _ = await wait(5) { !panel.isVisible }
            _ = await wait { let now = await path(); return now.hasPrefix("/c/") && !prior.contains(String(now.dropFirst(3))) }
            let new = String(await path().dropFirst(3))
            await pause(1)
            let (arrived, picked, after) = (await said(new), aimed == "new" ? [] : await said(aimed), await conversations())
            expect("⌘Enter で新しい会話に送る: \(name)", stage && !prior.contains(new) && arrived == [text] && !picked.contains(text) && after.count == prior.count + 1, "new=\(new) 届いた=\(arrived) 件数=\(prior.count)→\(after.count) 直前の送り先=\(aimed) 受けた段=\(handled ? "キー相当" : "keyDown")")
        }

        await open()
        await type("ぜんぜん別の話をする")
        panel.sendEvent(panelKey("\u{F701}", kVK_DownArrow))
        await pause(0.3)
        await shot("launcher-4-picked")
        panel.sendEvent(panelKey("\u{F700}", kVK_UpArrow))
        expect("上下キーで選び直せる", await wait(3) { await target() == "new" })
        panel.sendEvent(panelKey("\u{1b}", kVK_Escape))
        _ = await wait(3) { !panel.isVisible }
        await open()
        expect("閉じても書きかけは残る", await launcherDraft() == "ぜんぜん別の話をする")
        await shot("launcher-5-kept")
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

    // NSApplication がキーを渡すのと同じ順に、窓のキー相当、メニュー、窓の順で渡す。返すのは、受けた段。
    @discardableResult
    static func press(_ characters: String, _ code: Int, _ flags: NSEvent.ModifierFlags, repeated: Bool = false) async -> String {
        let event = NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: app.window.windowNumber, context: nil, characters: characters, charactersIgnoringModifiers: characters,
            isARepeat: repeated, keyCode: UInt16(code))!
        let stage: String
        if app.window.performKeyEquivalent(with: event) { stage = "窓" }
        else if NSApp.mainMenu!.performKeyEquivalent(with: event) { stage = "メニュー" }
        else { app.window.sendEvent(event); stage = "keyDown" }
        await pause(0.4)
        return stage
    }

    static func control(_ down: Bool) async {
        app.window.sendEvent(NSEvent.keyEvent(
            with: .flagsChanged, location: .zero, modifierFlags: down ? .control : [], timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: app.window.windowNumber, context: nil, characters: "", charactersIgnoringModifiers: "",
            isARepeat: false, keyCode: UInt16(kVK_Control))!)
        await pause(0.2)
    }

    static func yes(_ expression: String) async -> Bool {
        await wait(5) { await js("return !!(\(expression))") as? Bool == true }
    }

    static func path() async -> String { await js("return location.pathname") as? String ?? "" }

    static func arrive(_ name: String, _ expected: String, _ stage: String) async {
        _ = await wait(5) { await path() == expected }
        let actual = await path()
        expect(name, actual == expected, "受けた段=\(stage) \(actual == expected ? "" : "\(actual) != \(expected)")")
    }

    static func keys() async {
        expect("入力欄が出る", await wait(for: composerReady))
        _ = await wait { webView.inputContext != nil }
        let taken = Set(NSApp.mainMenu!.items.flatMap { $0.submenu!.items }.filter { $0.keyEquivalentModifierMask == .command }.map(\.keyEquivalent))
        expect("メニューは、画面のショートカットのキーを使わない", taken.isDisjoint(with: ["n", "o", "f", "s", "d", "1", "2", "3", "4", "5", "6", "7", "8"]))

        await js("window.keys = []; for (const t of ['keydown', 'keyup']) addEventListener(t, (e) => keys.push([t, e.key, e.metaKey, e.ctrlKey, e.shiftKey, e.isComposing, e.keyCode].join()), true)")
        _ = await yes("document.querySelectorAll('[data-slot=aui_thread-list-item]').length >= 8")
        let listed = await js("return [...document.querySelectorAll('[data-slot=aui_thread-list-item]')].map((e) => '/c/' + e.dataset.conversationLink)") as? [String] ?? []
        guard listed.count >= 8 else { return expect("会話が8件以上ある", false, listed.count) }

        let userInput = webView as! any NSTextInputClient
        userInput.insertText("書きかけ", replacementRange: NSRange(location: NSNotFound, length: 0))
        _ = await wait(3) { await draft() == "書きかけ" }

        var stage = await press("2", kVK_ANSI_2, .command)
        await arrive("⌘2 で2番目が開く", listed[1], stage)
        stage = await press("8", kVK_ANSI_8, .command)
        await arrive("⌘8 で8番目が開く", listed[7], stage)
        stage = await press("o", kVK_ANSI_O, .command)
        await arrive("⌘O で新しい会話が開く", "/", stage)
        expect("書きかけの文が残る", await wait(3) { await draft() == "書きかけ" })

        await js("window.kept = 1")
        stage = await press(",", kVK_ANSI_Comma, .command)
        await arrive("⌘, で設定が開く", "/settings", stage)
        expect("設定の画面に移る", await yes("document.querySelector('[data-page=settings]')"))
        let kept = await js("return window.kept") as? Int
        expect("読み込み直さずに移る", kept == 1)
        await snapshot("keys-settings")
        stage = await press("o", kVK_ANSI_O, .command)
        await arrive("設定から ⌘O で戻る", "/", stage)
        expect("設定を開いても書きかけの文が残る", await wait(3) { await draft() == "書きかけ" })

        stage = await press("n", kVK_ANSI_N, .command)
        expect("⌘N で対応待ちの一覧が開く", await yes("document.querySelector('[data-part=attention-panel]')"), "受けた段=\(stage)")
        await snapshot("keys-attention")
        stage = await press("o", kVK_ANSI_O, .command)
        expect("⌘O で一覧が閉じる", await yes("!document.querySelector('[data-part=attention-panel]')"), "受けた段=\(stage)")

        for index in 0..<3 {
            await press(String(index + 1), [kVK_ANSI_1, kVK_ANSI_2, kVK_ANSI_3][index], .command)
        }
        await arrive("順に3つ開く", listed[2], "-")
        await control(true)
        stage = await press("\t", kVK_Tab, .control)
        await arrive("Ctrl+Tab で直前へ", listed[1], stage)
        stage = await press("\t", kVK_Tab, .control)
        await arrive("押したままもう一度で、その前へ", listed[0], stage)
        await control(false)
        await control(true)
        stage = await press("\t", kVK_Tab, .control)
        await arrive("Ctrl を離すと順番が確定する", listed[2], stage)
        stage = await press("\u{19}", kVK_Tab, [.control, .shift])
        await arrive("Ctrl+Shift+Tab は逆向き", listed[0], stage)
        await control(false)

        let sidebar = "document.querySelector('[data-slot=sidebar][data-state]').dataset.state"
        stage = await press("s", kVK_ANSI_S, .command)
        expect("⌘S でサイドバーが閉じる", await yes("\(sidebar) === 'collapsed'"), "受けた段=\(stage)")
        stage = await press("f", kVK_ANSI_F, .command)
        let search = "document.activeElement === document.querySelector('[data-slot=aui_thread-list-search] input')"
        expect("⌘F でサイドバーが開いて検索欄に移る", await yes("\(sidebar) === 'expanded' && \(search)"), "受けた段=\(stage)")

        app.window.setFrame(NSRect(x: 140, y: 160, width: 420, height: 700), display: true)
        await pause(1)
        stage = await press("f", kVK_ANSI_F, .command)
        let sheet = "document.querySelector('[data-slot=sidebar][data-mobile=true]')"
        expect("狭い窓の ⌘F", await yes("\(sheet) && \(search)"), "受けた段=\(stage)")
        await snapshot("keys-narrow")
        await press("s", kVK_ANSI_S, .command)
        expect("狭い窓の ⌘S で閉じる", await yes("!\(sheet)"))
        stage = await press("3", kVK_ANSI_3, .command)
        await arrive("狭い窓で閉じたままの ⌘3", listed[2], stage)
        app.window.setFrame(NSRect(x: 140, y: 160, width: 1100, height: 800), display: true)
        await pause(1)

        await press("o", kVK_ANSI_O, .command)
        _ = await wait(for: composerReady)
        await js("\(composer).value = ''")
        await js("\(composer).focus()")
        await press("a", kVK_ANSI_A, .command)
        userInput.insertText("失敗する仕事を頼む", replacementRange: NSRange(location: NSNotFound, length: 0))
        _ = await wait(3) { await draft() == "失敗する仕事を頼む" }
        await press("\r", kVK_Return, [])
        let button = "document.querySelector('[data-testid=attention-ack-here]')"
        expect("対応待ちのボタンが出る", await wait(30) { await js("return !!\(button)") as? Bool == true })
        stage = await press("d", kVK_ANSI_D, .command, repeated: true)
        await pause(1)
        expect("押しっぱなしのくり返しの ⌘D は何もしない", await js("return !!\(button)") as? Bool == true, "受けた段=\(stage)")
        stage = await press("d", kVK_ANSI_D, .command)
        expect("⌘D で対応済みになる", await yes("!\(button)"), "受けた段=\(stage)")

        useFakeInputMethod()
        inputMethod = { _ in
            userInput.setMarkedText("へんかん", selectedRange: NSRange(location: 4, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0))
            return true
        }
        app.window.sendEvent(key("h", UInt16(kVK_ANSI_H)))
        _ = await wait(3) { await draft().contains("へんかん") }
        inputMethod = { _ in false }
        let before = await path()
        stage = await press("o", kVK_ANSI_O, .command)
        await pause(1)
        let after = await path()
        expect("変換中の ⌘O は動かない", before == after, "受けた段=\(stage)")
        inputMethod = nil
        print("    ", await js("return keys.slice(-6).join(' / ')") ?? "")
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
