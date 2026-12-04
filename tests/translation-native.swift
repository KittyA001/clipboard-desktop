import AppKit
import ApplicationServices
import SwiftUI
import Translation

// 所有内容均为生成文本，复制写入内存；窗口从不显示，不选择其他应用中的文字。
@main
struct TranslationNativeTests {
    @MainActor static func main() async throws {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let screen = CGRect(x: 0, y: 30, width: 1440, height: 840)
        let selection = CGRect(x: 300, y: 400, width: 200, height: 20)
        let size = CGSize(width: TranslationPanelLayout.width, height: TranslationPanelLayout.maximumHeight)
        let above = translationPanelFrame(selection: selection, size: size, visibleFrame: screen)
        precondition(above.minY == selection.maxY + 8)
        precondition(screen.contains(above))
        let highSelection = CGRect(x: 10, y: 840, width: 100, height: 20)
        let below = translationPanelFrame(selection: highSelection, size: size, visibleFrame: screen)
        precondition(below.maxY == highSelection.minY - 8)
        precondition(screen.contains(below))
        for frame in [CGRect(x: -1920, y: -300, width: 1920, height: 1080), CGRect(x: 1500, y: 900, width: 320, height: 200)] {
            for point in [CGPoint(x: frame.minX, y: frame.minY), CGPoint(x: frame.maxX - 1, y: frame.maxY - 1)] {
                let bounds = translationPanelFrame(selection: CGRect(origin: point, size: CGSize(width: 1, height: 18)), size: size, visibleFrame: frame)
                precondition(frame.contains(bounds), "负坐标、副屏和小屏边缘都不能越界")
            }
        }
        print("✓ 选区上方定位、顶部自动下移、副屏负坐标和窄屏限制通过")
        let capture = capturedTranslationSelection(text: "Generated screenshot text", rectangle: CGRect(x: -1180, y: -150, width: 180, height: 60), mainScreenTop: 900)
        precondition(capture?.bounds == CGRect(x: -1180, y: 990, width: 180, height: 60) && capture?.application == getpid())
        precondition(capturedTranslationSelection(text: " ", rectangle: selection, mainScreenTop: 900) == nil)
        precondition(capturedTranslationSelection(text: "Text", rectangle: .zero, mainScreenTop: 900) == nil)
        precondition(capturedTranslationSelection(text: String(repeating: "🙂", count: 10001), rectangle: selection, mainScreenTop: 900) == nil)
        print("✓ 截图文字传入、屏幕坐标转换、副屏负坐标及空白/超长/无效区域限制通过")

        // 生成的接口返回值覆盖普通控件、网页标记和数值范围，不读取真实应用内容。
        let marker = "generated-text-marker" as CFString
        var range = CFRange(location: 8, length: 6)
        let rangeValue = AXValueCreate(.cfRange, &range)!
        var rectangle = CGRect(x: 240, y: 180, width: 160, height: 20)
        let rectangleValue = AXValueCreate(.cgRect, &rectangle)!
        var attributeReads: [String] = []
        var parameterReads: [String] = []
        let webpage = readTranslationSelectionContent(attribute: { name in
            attributeReads.append(name as String)
            return name as String == "AXSelectedTextMarkerRange" ? marker : nil
        }, parameterized: { name, parameter in
            parameterReads.append(name as String)
            precondition(CFEqual(parameter, marker))
            if name as String == "AXStringForTextMarkerRange" { return "Generated Codex selection" as CFString }
            if name as String == "AXBoundsForTextMarkerRange" { return rectangleValue }
            return nil
        })
        precondition(webpage?.text == "Generated Codex selection" && webpage?.bounds == rectangle)
        precondition(!attributeReads.contains("AXValue"), "网页选区不能读取全文")
        precondition(parameterReads == ["AXStringForTextMarkerRange", "AXBoundsForTextMarkerRange"])
        let native = readTranslationSelectionContent(attribute: { name in
            if name as String == "AXSelectedText" { return "原生选区文字" as CFString }
            if name as String == "AXSelectedTextRange" { return rangeValue }
            return nil
        }, parameterized: { name, _ in name as String == "AXBoundsForRange" ? rectangleValue : nil })
        precondition(native?.text == "原生选区文字" && native?.bounds == rectangle)
        let ranged = readTranslationSelectionContent(attribute: { name in name as String == "AXSelectedTextRange" ? rangeValue : nil }, parameterized: { name, parameter in
            precondition(CFEqual(parameter, rangeValue))
            return name as String == "AXStringForRange" ? "按选区读取" as CFString : nil
        })
        precondition(ranged?.text == "按选区读取" && ranged?.bounds == nil)
        var readSecureContent = false
        let secure = readTranslationSelectionContent(attribute: { name in
            if name as String == "AXSubrole" { return kAXSecureTextFieldSubrole as CFString }
            readSecureContent = true
            return "不能读取" as CFString
        }, parameterized: { _, _ in readSecureContent = true; return nil })
        precondition(secure == nil && !readSecureContent)
        for text in ["", " \n\t", String(repeating: "🙂", count: 10_001)] {
            let ignored = readTranslationSelectionContent(attribute: { name in name as String == "AXSelectedTextMarkerRange" ? marker : nil }, parameterized: { name, _ in name as String == "AXStringForTextMarkerRange" ? text as CFString : nil })
            precondition(ignored == nil, "空白、折叠和超长网页选区不显示翻译按钮")
        }
        range.length = 0
        let collapsedRange = AXValueCreate(.cfRange, &range)!
        let collapsed = readTranslationSelectionContent(attribute: { name in name as String == "AXSelectedTextRange" ? collapsedRange : nil }, parameterized: { _, _ in preconditionFailure("折叠选区不能请求任何原文") })
        precondition(collapsed == nil)
        print("✓ Codex 网页文本标记、普通选区、数值选区、密码跳过和空白及超长限制通过；未读取全文或使用剪贴板")

        // VS Code 等编辑器可能仅提供多个范围，微信等自定义容器可能把选区放在子控件。
        var secondRange = CFRange(location: 24, length: 4)
        let secondRangeValue = AXValueCreate(.cfRange, &secondRange)!
        let multiple = readTranslationSelectionContent(attribute: { name in
            if name as String == "AXSelectedTextRange" { return collapsedRange }
            return name as String == "AXSelectedTextRanges" ? [rangeValue, secondRangeValue] as CFArray : nil
        }, parameterized: { name, value in
            if name as String == "AXStringForRange" { return CFEqual(value, rangeValue) ? "First" as CFString : "第二段" as CFString }
            if name as String == "AXBoundsForRange" { return rectangleValue }
            return nil
        })
        precondition(multiple?.text == "First\n第二段" && multiple?.bounds == rectangle)
        let childSelection = TranslationSelectionContent(text: "Generated child selection", bounds: rectangle)
        var inspected: [Int] = []
        let sameNode: (Int, Int) -> Bool = { $0 == $1 }
        let readNode: (Int) -> TranslationSelectionContent? = { value in
            inspected.append(value)
            return value == 5 ? childSelection : nil
        }
        let parentNode: (Int) -> Int? = { $0 == 1 ? 2 : nil }
        let childNodes: (Int) -> [Int] = { value in
            if value == 1 { return [4] }; if value == 4 { return [1, 5] }; return []
        }
        let nested = findTranslationSelection(candidates: [1, 3], same: sameNode, read: readNode, parent: parentNode, children: childNodes, canContinue: { true })
        precondition(nested?.text == childSelection.text && inspected.filter { $0 == 1 }.count == 1)
        var visited = 0
        let exhausted = findTranslationSelection(candidates: [0], same: sameNode, read: { _ in visited += 1; return nil }, parent: { _ in nil }, children: { [$0 + 1] }, canContinue: { true })
        precondition(exhausted == nil && visited == 64, "无选区时最多检查 64 个节点，不扫描整棵应用树")
        let timedOut = findTranslationSelection(candidates: [1], same: sameNode, read: { _ in preconditionFailure("超时不能继续读取") }, parent: { _ in nil }, children: { _ in [] }, canContinue: { false })
        precondition(timedOut == nil)
        print("✓ 编辑器多选区、命中点/焦点子控件、循环去重及查询数量和时间限制通过；未读取真实应用")

        // 系统服务仅使用独立测试粘贴板，关闭翻译后可重复传入同一选区。
        let servicePasteboard = NSPasteboard.withUniqueName()
        defer { servicePasteboard.releaseGlobally() }
        var serviceRequests: [String] = []
        let provider = TranslationServicesProvider(chinese: { true }, translate: { serviceRequests.append($0) })
        precondition(provider.responds(to: NSSelectorFromString("translateSelection:userData:error:")))
        var serviceError: NSString?
        for _ in 0..<2 {
            servicePasteboard.clearContents()
            servicePasteboard.setString("Still selected text", forType: .string)
            provider.translateSelection(servicePasteboard, userData: nil, error: &serviceError)
            precondition(serviceError == nil)
        }
        precondition(serviceRequests == ["Still selected text", "Still selected text"])
        for text in [" \n", String(repeating: "a", count: 20_001)] {
            servicePasteboard.clearContents()
            servicePasteboard.setString(text, forType: .string)
            provider.translateSelection(servicePasteboard, userData: nil, error: &serviceError)
            precondition(serviceError != nil && serviceRequests.count == 2)
        }
        print("✓ 右键系统服务的原生消息签名、同一选区重复翻译、空白与长度校验通过；未改动系统剪贴板")

        // 菜单位于屏幕右下方时，浮窗仍须贴近左上方的原文，而不是菜单点击处。
        let sourceBounds = CGRect(x: 30, y: 750, width: 150, height: 22)
        let sourceMouse = CGPoint(x: 100, y: 760)
        let menuMouse = CGPoint(x: 1080, y: 300)
        let serviceText = "Generated source text"
        let currentSource = TranslationSelection(text: "Generated\nsource text", bounds: sourceBounds, application: 1234)
        let cachedSource = TranslationSelection(text: serviceText, bounds: CGRect(x: 300, y: 500, width: 150, height: 22), application: 1234)
        let serviceSelection = resolveTranslationServiceSelection(text: serviceText, application: 1234, mouse: sourceMouse, current: currentSource, previous: cachedSource)
        precondition(serviceSelection.bounds == sourceBounds && serviceSelection.text == serviceText, "服务原文换行差异不影响定位，当前选区优先于缓存")
        let serviceFrame = translationPanelFrame(selection: serviceSelection.bounds, size: size, visibleFrame: screen)
        precondition(serviceFrame.maxY == sourceBounds.minY - 8 && screen.contains(serviceFrame), "原文靠近顶部时紧贴下方 8pt 显示")
        precondition(abs(serviceFrame.midX - menuMouse.x) > 500, "不能以菜单点击处定位浮窗")
        let otherText = TranslationSelection(text: "Unrelated text", bounds: .zero, application: 1234)
        let cachedSelection = resolveTranslationServiceSelection(text: serviceText, application: 1234, mouse: sourceMouse, current: otherText, previous: cachedSource)
        precondition(cachedSelection.bounds == cachedSource.bounds, "当前读取到其他文本时使用匹配的原文缓存")
        let otherApplication = TranslationSelection(text: serviceText, bounds: .zero, application: 2345)
        let clickSelection = resolveTranslationServiceSelection(text: serviceText, application: 1234, mouse: sourceMouse, current: otherApplication, previous: otherText)
        precondition(clickSelection.bounds.minX == sourceMouse.x && clickSelection.bounds.maxY == sourceMouse.y, "没有有效选区坐标时使用原文处的右键位置，忽略其他应用或其他文本")
        print("✓ 右键翻译优先原文坐标、空格换行匹配、同应用缓存与原文点击位置，并在顶部紧贴下方显示；未读取真实选区")

        var copies: [String] = []
        let model = SelectionTranslationModel(writeText: { copies.append($0); return true })
        model.select("Hello, world!")
        precondition(model.source == "en" && model.target == "zh-Hans")
        precondition(!model.expanded && model.configuration == nil && copies.isEmpty)
        model.expand()
        let first = model.revision
        precondition(model.loading && model.configuration != nil && copies.isEmpty)
        model.setSource("ja")
        precondition(model.revision > first)
        model.complete("旧译文", request: first)
        precondition(model.output.isEmpty, "旧请求不能覆盖新方向的结果")
        model.setTarget("en")
        model.swap()
        precondition(model.source == "en" && model.target == "ja")
        model.complete("こんにちは", request: model.revision)
        model.copyOutput()
        precondition(copies == ["こんにちは"] && model.copied)
        let previous = model.revision
        model.cancel()
        model.complete("迟到结果", request: previous)
        model.copyOutput()
        precondition(model.original.isEmpty && model.output.isEmpty && copies.count == 1)
        model.select("A new selection")
        precondition(model.source == "en" && model.target == "ja" && !model.copied, "关闭并重新划词后保留上次语言方向")
        model.expand()
        precondition(model.configuration?.source == Locale.Language(identifier: "en") && model.configuration?.target == Locale.Language(identifier: "ja"))
        model.setTarget("en")
        precondition(model.output == "A new selection" && model.configuration == nil && !model.loading)
        print("✓ 默认英译中、语言修改与交换、旧结果隔离、关闭清理、仅主动复制写入通过")

        // 语言选择和交换只在本次运行记忆，新模型模拟重启后恢复默认值。
        let directionModel = SelectionTranslationModel(writeText: { _ in false })
        directionModel.select("First generated direction sample")
        directionModel.expand()
        directionModel.setSource("ja")
        directionModel.setTarget("fr")
        directionModel.cancel()
        directionModel.select("Second generated direction sample")
        directionModel.expand()
        precondition(directionModel.source == "ja" && directionModel.target == "fr")
        precondition(directionModel.configuration?.source == Locale.Language(identifier: "ja") && directionModel.configuration?.target == Locale.Language(identifier: "fr"))
        directionModel.swap()
        directionModel.select("Third generated direction sample")
        precondition(directionModel.source == "fr" && directionModel.target == "ja" && directionModel.configuration == nil)
        let restartedModel = SelectionTranslationModel(writeText: { _ in false })
        restartedModel.select("Generated sample after restart")
        precondition(restartedModel.source == "en" && restartedModel.target == "zh-Hans")
        directionModel.cancel()
        print("✓ 重新划词、关闭重开及交换方向沿用上次选择，新运行恢复英译中；未写入磁盘或请求翻译")

        // 在离屏截图窗口内挂载译文，不创建独立面板、不监听或读取外部选区。
        let service = SelectionTranslationService()
        let previousProvider = NSApplication.shared.servicesProvider
        service.start(language: "zh-CN")
        precondition(NSApplication.shared.servicesProvider as AnyObject? === previousProvider as AnyObject?)
        service.model.setTarget("en")
        let screenshot = NSPanel(contentRect: CGRect(x: 0, y: 0, width: 900, height: 600), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        screenshot.isReleasedWhenClosed = false
        let container = NSView(frame: CGRect(x: 0, y: 0, width: 900, height: 600))
        let canvas = NSView(frame: container.bounds)
        container.addSubview(canvas)
        screenshot.contentView = container
        let windowCount = NSApplication.shared.windows.count
        let embeddedHeight = service.translateCapturedText("Generated screenshot translation", in: container, frame: CGRect(x: 100, y: 80, width: 538, height: 200))
        precondition(embeddedHeight > 100 && !screenshot.isVisible)
        precondition(NSApplication.shared.windows.count == windowCount && container.subviews.count == 2)
        precondition(container.subviews.last?.frame == CGRect(x: 94, y: 314, width: 550, height: 212), "转换 AppKit 坐标，并将四周阴影留白放在工具栏预留矩形外侧")
        precondition(service.model.output == "Generated screenshot translation")
        // 离屏缓存生成内容，核对译文白色边缘和工具栏预留矩形对齐。
        if let embedded = container.subviews.last, let bitmap = embedded.bitmapImageRepForCachingDisplay(in: embedded.bounds) {
            embedded.layoutSubtreeIfNeeded()
            embedded.cacheDisplay(in: embedded.bounds, to: bitmap)
            let url = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent("capture-translation-toolbar-width-preview.png")
            try bitmap.representation(using: .png, properties: [:])!.write(to: url)
        }
        service.model.swap()
        let revision = service.model.revision
        service.model.complete("Updated generated translation", request: revision)
        precondition(service.layout(in: container, frame: CGRect(x: 200, y: 400, width: 400, height: 160)) > 0)
        precondition(container.subviews.last?.frame == CGRect(x: 194, y: 34, width: 412, height: 172), "调整尺寸后可见弹框继续与工具栏预留矩形对齐")
        // 已安装语言包时验证嵌套 NSHostingView 的真实 translationTask，不主动申请下载。
        if await translationLanguageAvailability().status(from: Locale.Language(identifier: "en"), to: Locale.Language(identifier: "zh-Hans")) == .installed {
            service.model.select("Hello, world!")
            service.model.expand()
            service.model.setTarget("zh-Hans")
            for _ in 0..<80 {
                if !service.model.loading { break }
                try await Task.sleep(for: .milliseconds(100))
            }
            precondition(!service.model.loading && service.model.failure == nil && !service.model.output.isEmpty)
            precondition(service.model.output != "Hello, world!", "截图子视图必须执行真实本地翻译，不能只挂载空面板")
            precondition(!screenshot.isVisible && !screenshot.isKeyWindow && NSApplication.shared.windows.count == windowCount)
            if let embedded = container.subviews.last, let bitmap = embedded.bitmapImageRepForCachingDisplay(in: embedded.bounds) {
                embedded.layoutSubtreeIfNeeded()
                embedded.cacheDisplay(in: embedded.bounds, to: bitmap)
                let url = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent("capture-translation-native-preview.png")
                try bitmap.representation(using: .png, properties: [:])!.write(to: url)
            }
            print("✓ 隐藏截图子视图自动完成真实英译中，未请求语言包、显示窗口或写入剪贴板")
        }
        let lastSource = service.model.source, lastTarget = service.model.target
        service.model.onClose?()
        precondition(container.subviews.count == 1 && container.subviews.first === canvas)
        precondition(service.layout(in: container, frame: .zero) == 0 && !service.model.expanded)
        precondition(service.model.source == lastSource && service.model.target == lastTarget)
        service.model.complete("Late translation", request: revision)
        precondition(service.model.output.isEmpty, "关闭后迟到结果不能重新挂载译文")
        service.stop()
        screenshot.close()
        let restartedService = SelectionTranslationService()
        precondition(restartedService.model.source == "en" && restartedService.model.target == "zh-Hans")
        restartedService.stop()
        print("✓ 离屏截图内嵌译文、坐标和尺寸同步、关闭不销毁截图、过期结果及无系统服务注册通过")
        func keyEvent(_ key: String, modifiers: NSEvent.ModifierFlags) -> NSEvent {
            NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: modifiers, timestamp: 0,
                windowNumber: 0, context: nil, characters: key, charactersIgnoringModifiers: key, isARepeat: false, keyCode: 0)!
        }
        let defaultShortcut = TranslationScreenshotShortcut("Alt+A")
        precondition(defaultShortcut.matches(keyEvent("a", modifiers: [.option])))
        precondition(defaultShortcut.matches(keyEvent("a", modifiers: [.option, .capsLock])))
        precondition(!defaultShortcut.matches(keyEvent("a", modifiers: [])))
        precondition(!defaultShortcut.matches(keyEvent("a", modifiers: [.option, .command])))
        let customShortcut = TranslationScreenshotShortcut("Control+Shift+S")
        precondition(customShortcut.matches(keyEvent("S", modifiers: [.control, .shift])))
        precondition(!customShortcut.matches(keyEvent("a", modifiers: [.option])))
        precondition(TranslationScreenshotShortcut("CommandOrControl+9").matches(keyEvent("9", modifiers: [.command])))
        print("✓ 截图保留译文、语言方向及请求，暂停后继续完成、恢复关闭和自定义截图快捷键匹配通过；未显示窗口")

        model.select("Generated layout sample")
        model.expand()
        model.complete("短译文。", request: model.revision)
        let shortSize = model.panelSize()
        model.complete(String(repeating: "这是一段用于验证长译文自动换行和高度上限的生成文本。\n", count: 80), request: model.revision)
        let longSize = model.panelSize()
        precondition(shortSize.width == 360 && shortSize.height < longSize.height)
        precondition(longSize.height == 320 && model.panelSize(width: 280).height <= 320)
        precondition(translationPanelFrame(selection: highSelection, size: longSize, visibleFrame: screen).maxY == highSelection.minY - 8)
        print("✓ 短译文自适应收紧、长译文限制最大高度 320、窄屏与顶部避让通过")

        // 只模拟系统返回的安装状态，不展示或改写真实的系统下载弹框。
        let downloading = SelectionTranslationModel(writeText: { _ in false })
        downloading.select("Generated download sample")
        downloading.setSource("ja")
        downloading.setTarget("fr")
        downloading.expand()
        precondition(downloading.beginPreparation(status: .supported) && downloading.needsDownload)
        downloading.deferDownload()
        downloading.cancel()
        downloading.select("A later selection")
        downloading.expand()
        precondition(!downloading.beginPreparation(status: .supported), "关闭或完成提示后重新划词，不自动重复打开同一语言组合的下载窗口")
        precondition(downloading.downloadDeferred && !downloading.loading && !downloading.needsDownload && downloading.failure == nil, "未就绪是等待状态，不能显示成翻译失败")
        downloading.swap()
        precondition(!downloading.beginPreparation(status: .supported), "交换方向不能重复提示相同语言包")
        downloading.requestDownload()
        precondition(downloading.loading && downloading.checkingDownload && !downloading.downloadChecked)
        precondition(downloading.beginPreparation(status: .supported), "用户明确点击下载入口时才允许重新打开系统窗口")
        downloading.deferDownload()
        precondition(downloading.downloadDeferred && downloading.downloadChecked && !downloading.checkingDownload && downloading.failure == nil, "系统返回但语言包尚未就绪时，显示明确检查反馈并继续等待")
        downloading.requestTranslation()
        precondition(downloading.beginPreparation(status: .installed), "完成系统下载后直接翻译，无需重复确认")
        precondition(!downloading.downloadDeferred && !downloading.needsDownload && downloading.loading && !downloading.downloadChecked)
        downloading.setTarget("de")
        precondition(downloading.beginPreparation(status: .supported), "未提示过的新语言组合仍允许首次系统确认")
        downloading.cancel()
        let restartedDownload = SelectionTranslationModel(source: "ja", target: "fr", writeText: { _ in false })
        restartedDownload.select("Generated sample after restart")
        restartedDownload.expand()
        precondition(restartedDownload.beginPreparation(status: .supported), "新运行不会继承上次关闭下载窗口的记录")
        restartedDownload.cancel()
        print("✓ 系统下载提示关闭后不自动重弹、交换方向去重、主动下载入口、安装后直接翻译与新语言首次提示通过；未触发真实下载")

        // 用异步安装状态模拟下载完成，验证无需点击即可重新翻译，且不会反复请求下载。
        func waitUntil(_ condition: () -> Bool) async throws {
            for _ in 0..<100 {
                if condition() { return }
                try await Task.sleep(for: .milliseconds(10))
            }
            preconditionFailure("等待语言包自动更新超时")
        }
        var downloaded = false
        var checks = 0
        let automaticDownload = SelectionTranslationModel(source: "en", target: "ru", languageStatus: { source, target in
            precondition(source == Locale.Language(identifier: "en") && target == Locale.Language(identifier: "ru"))
            checks += 1
            return downloaded ? .installed : .supported
        }, downloadCheckInterval: .milliseconds(10), writeText: { _ in false })
        automaticDownload.select("Generated automatic download sample")
        automaticDownload.expand()
        precondition(automaticDownload.beginPreparation(status: .supported))
        automaticDownload.deferDownload()
        let waitingRequest = automaticDownload.revision
        try await waitUntil { checks >= 2 }
        precondition(automaticDownload.revision == waitingRequest && automaticDownload.downloadDeferred && !automaticDownload.needsDownload)
        downloaded = true
        try await waitUntil { automaticDownload.revision > waitingRequest }
        precondition(automaticDownload.loading && !automaticDownload.downloadDeferred && automaticDownload.failure == nil)
        precondition(automaticDownload.original == "Generated automatic download sample" && automaticDownload.source == "en" && automaticDownload.target == "ru")
        precondition(automaticDownload.configuration?.target == Locale.Language(identifier: "ru"))
        automaticDownload.complete("Автоматический перевод", request: automaticDownload.revision)
        let completedChecks = checks
        try await Task.sleep(for: .milliseconds(40))
        precondition(checks == completedChecks && automaticDownload.output == "Автоматический перевод")
        automaticDownload.cancel()

        // 状态查询挂起时关闭、切换方向或选择新文本，旧安装结果均不能恢复旧任务。
        for action in ["close", "language", "selection"] {
            var pendingStatus: CheckedContinuation<LanguageAvailability.Status, Never>?
            var staleChecks = 0
            let pendingDownload = SelectionTranslationModel(languageStatus: { _, _ in
                staleChecks += 1
                return await withCheckedContinuation { pendingStatus = $0 }
            }, downloadCheckInterval: .milliseconds(10), writeText: { _ in false })
            pendingDownload.select("Generated stale sample")
            pendingDownload.expand()
            pendingDownload.deferDownload()
            try await waitUntil { pendingStatus != nil }
            if action == "close" { pendingDownload.cancel() }
            if action == "language" { pendingDownload.setTarget("ja") }
            if action == "selection" { pendingDownload.select("Generated replacement selection") }
            let changedRequest = pendingDownload.revision
            pendingStatus?.resume(returning: .installed)
            try await Task.sleep(for: .milliseconds(40))
            precondition(pendingDownload.revision == changedRequest && staleChecks == 1 && pendingDownload.output.isEmpty)
            if action == "close" { precondition(!pendingDownload.expanded && pendingDownload.configuration == nil) }
            if action == "language" { precondition(pendingDownload.target == "ja" && pendingDownload.loading) }
            if action == "selection" { precondition(pendingDownload.original == "Generated replacement selection" && !pendingDownload.expanded) }
            pendingDownload.cancel()
        }
        print("✓ 语言包安装后自动重新翻译、未就绪持续只读检查、完成后停止及关闭/切换语言/新选区隔离通过；未触发真实下载")

        // 先填入生成译文再离屏渲染，翻译任务会因已完成而跳过，不弹出语言下载提示。
        let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        model.select("This is a generated preview.")
        model.expand()
        model.complete("这是一段用于离屏验证的译文。\n\n语言选择器、交换方向、滚动译文与复制按钮都应完整显示。", request: model.revision)
        let previewSize = model.panelSize()
        let window = NSPanel(contentRect: CGRect(origin: .zero, size: previewSize), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let host = NSHostingView(rootView: SelectionTranslationView(model: model, expand: {}))
        window.contentView = host
        host.frame = CGRect(origin: .zero, size: previewSize)
        try await Task.sleep(for: .milliseconds(100))
        host.layoutSubtreeIfNeeded()
        if let bitmap = host.bitmapImageRepForCachingDisplay(in: host.bounds) {
            host.cacheDisplay(in: host.bounds, to: bitmap)
            try bitmap.representation(using: .png, properties: [:])!.write(to: directory.appendingPathComponent("translation-panel-preview.png"))
        }
        precondition(!window.isVisible && !window.isKeyWindow, "原生预览不能弹出或取得焦点")
        // 等待系统完整语言列表返回后，两个原生菜单都必须同步新增选项。
        func languagePickers(in view: NSView) -> [NSPopUpButton] {
            if let picker = view as? NSPopUpButton { return [picker] }
            return view.subviews.flatMap { languagePickers(in: $0) }
        }
        await model.loadLanguages()
        try await Task.sleep(for: .milliseconds(100))
        host.layoutSubtreeIfNeeded()
        let pickers = languagePickers(in: host)
        precondition(pickers.count == 2, "原文和目标语言选择器都必须存在")
        for picker in pickers {
            let languages = picker.itemArray.compactMap { $0.representedObject as? String }
            precondition(languages == model.languages, "异步加载的全部系统语言必须显示在下拉菜单中，不能只保留初始中英选项")
        }
        precondition(pickers[0].selectedItem?.representedObject as? String == model.source)
        precondition(pickers[1].selectedItem?.representedObject as? String == model.target)
        print("✓ 两个原生下拉菜单同步系统支持的全部 \(model.languages.count) 种语言，保持当前翻译方向；未打开菜单或下载语言包")
        // 同一个承载视图分别验证短文本收紧、长文本在高度上限内滚动。
        for (name, text) in [("short", "你好，世界！"), ("long", String(repeating: "这是一段用于验证长译文自动换行和滚动显示的生成文本。\n", count: 40))] {
            model.complete(text, request: model.revision)
            let bounds = CGRect(origin: .zero, size: model.panelSize())
            window.setFrame(bounds, display: false)
            host.frame = bounds
            try await Task.sleep(for: .milliseconds(50))
            host.layoutSubtreeIfNeeded()
            precondition(window.frame.size == bounds.size && !window.isVisible && !window.isKeyWindow)
            if let bitmap = host.bitmapImageRepForCachingDisplay(in: host.bounds) {
                host.cacheDisplay(in: host.bounds, to: bitmap)
                try bitmap.representation(using: .png, properties: [:])!.write(to: directory.appendingPathComponent("translation-panel-\(name)-preview.png"))
            }
        }
        model.cancel()
        // 离屏预览收紧后的中英文划词按钮，确认文字完整且保持居中。
        for language in ["zh-CN", "en"] {
            model.interfaceLanguage = language
            let bounds = CGRect(origin: .zero, size: model.panelSize())
            window.setFrame(bounds, display: false)
            host.frame = bounds
            try await Task.sleep(for: .milliseconds(50))
            host.layoutSubtreeIfNeeded()
            if let bitmap = host.bitmapImageRepForCachingDisplay(in: host.bounds) {
                host.cacheDisplay(in: host.bounds, to: bitmap)
                try bitmap.representation(using: .png, properties: [:])!.write(to: directory.appendingPathComponent("translation-button-\(language)-preview.png"))
            }
        }
        // 等待下载与手动检查结果分别离屏渲染，不将系统未就绪显示成错误。
        let waitingPreview = SelectionTranslationModel(source: "en", target: "uk", languageStatus: { _, _ in .supported }, downloadCheckInterval: .seconds(30), writeText: { _ in false })
        waitingPreview.select("Generated waiting preview")
        waitingPreview.expand()
        waitingPreview.deferDownload()
        host.rootView = SelectionTranslationView(model: waitingPreview, expand: {})
        for state in ["waiting", "checked"] {
            if state == "checked" { waitingPreview.requestDownload(); waitingPreview.deferDownload() }
            let bounds = CGRect(origin: .zero, size: waitingPreview.panelSize())
            window.setFrame(bounds, display: false)
            host.frame = bounds
            try await Task.sleep(for: .milliseconds(50))
            host.layoutSubtreeIfNeeded()
            precondition(waitingPreview.failure == nil && !window.isVisible && !window.isKeyWindow)
            if let bitmap = host.bitmapImageRepForCachingDisplay(in: host.bounds) {
                host.cacheDisplay(in: host.bounds, to: bitmap)
                try bitmap.representation(using: .png, properties: [:])!.write(to: directory.appendingPathComponent("translation-download-\(state)-preview.png"))
            }
        }
        waitingPreview.cancel()
        window.close()
        print("✓ 原生 SwiftUI 浮窗离屏渲染通过，未显示窗口或修改系统剪贴板")

        // 只在语言包已经安装时验证生成文本的真实翻译，绝不请求或自动下载语言包。
        if #available(macOS 26.0, *) {
            let source = Locale.Language(identifier: "en")
            let target = Locale.Language(identifier: "zh-Hans")
            let status = await translationLanguageAvailability().status(from: source, to: target)
            if status == .installed {
                let session: TranslationSession
                if #available(macOS 26.4, *) { session = TranslationSession(installedSource: source, target: target, preferredStrategy: .lowLatency) }
                else { session = TranslationSession(installedSource: source, target: target) }
                let result = try await session.translate("Hello, world!")
                precondition(!result.targetText.isEmpty && result.targetText != result.sourceText)
                let liveModel = SelectionTranslationModel(writeText: { _ in false })
                liveModel.select("Hello, world!")
                liveModel.expand()
                await liveModel.translate(using: session, request: liveModel.revision)
                precondition(!liveModel.output.isEmpty && !liveModel.loading && liveModel.failure == nil)
                liveModel.cancel()
                print("✓ 已安装中英语言包的真实本地翻译通过：\(result.targetText)")

                // 使用已安装会话避免任何下载弹框，仅模拟系统安装状态尚未更新的返回路径。
                var pendingStatusReads = 0
                let pendingModel = SelectionTranslationModel(languageStatus: { _, _ in
                    pendingStatusReads += 1
                    return .supported
                }, downloadCheckInterval: .seconds(30), writeText: { _ in false })
                pendingModel.select("Generated pending language sample")
                pendingModel.expand()
                await pendingModel.translate(using: session, request: pendingModel.revision)
                precondition(pendingModel.downloadDeferred && !pendingModel.loading && pendingModel.failure == nil && !pendingModel.downloadChecked)
                pendingModel.requestDownload()
                precondition(pendingModel.checkingDownload && pendingModel.loading)
                await pendingModel.translate(using: session, request: pendingModel.revision)
                precondition(pendingStatusReads == 4 && pendingModel.downloadChecked && pendingModel.downloadDeferred)
                precondition(!pendingModel.loading && !pendingModel.checkingDownload && pendingModel.failure == nil && pendingModel.output.isEmpty)
                pendingModel.cancel()
                precondition(!pendingModel.downloadDeferred && !pendingModel.downloadChecked && !pendingModel.checkingDownload)
                print("✓ 系统准备接口返回但尚未就绪时保持等待，主动检查实际重跑并显示结果；使用已安装会话，未下载或弹窗")
            } else { print("中英语言包尚未安装；未触发下载，首次使用时由用户在系统提示中确认。") }

            // 新安装语言也必须通过完整模型路径，不仅依赖安装状态或中英样例。
            for identifier in ["uk", "ru"] {
                let target = Locale.Language(identifier: identifier)
                guard await translationLanguageAvailability().status(from: source, to: target) == .installed else { continue }
                let session: TranslationSession
                if #available(macOS 26.4, *) { session = TranslationSession(installedSource: source, target: target, preferredStrategy: .lowLatency) }
                else { session = TranslationSession(installedSource: source, target: target) }
                let installedModel = SelectionTranslationModel(target: identifier, writeText: { _ in false })
                installedModel.select("Hello, world!")
                installedModel.expand()
                installedModel.deferDownload()
                installedModel.requestDownload()
                await installedModel.translate(using: session, request: installedModel.revision)
                precondition(!installedModel.output.isEmpty && installedModel.output != "Hello, world!")
                precondition(!installedModel.downloadDeferred && !installedModel.checkingDownload && installedModel.failure == nil)
                print("✓ 已安装 en → \(identifier) 从等待状态主动检查并完成真实本地翻译：\(installedModel.output)")
                installedModel.cancel()
            }
        }
    }
}
