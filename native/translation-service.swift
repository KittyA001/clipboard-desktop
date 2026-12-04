import AppKit
import SwiftUI

@available(macOS 15.0, *)
private final class TranslationHostingView: NSHostingView<SelectionTranslationView> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

// 翻译只挂载到当前截图窗口，不监听外部选区，也不注册系统服务。
@available(macOS 15.0, *)
@MainActor
final class SelectionTranslationService {
    private(set) var model = SelectionTranslationModel()
    private var host: TranslationHostingView?
    private weak var container: NSView?
    private weak var returnResponder: NSResponder?
    private var localEvents: Any?

    func start(language: String) {
        model.interfaceLanguage = language
        model.onClose = { [weak self] in self?.hide() }
        guard localEvents == nil else { return }
        // 原生正文获得焦点时，Esc 只关闭译文，不把事件继续传给截图取消逻辑。
        localEvents = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, self.host != nil, event.window === self.container?.window,
                  event.window?.attachedSheet == nil, event.keyCode == 53 else { return event }
            self.hide()
            return nil
        }
    }

    var canTranslateCapture: Bool { container?.window?.attachedSheet == nil }

    // 宿主是 Electron 的当前截图内容视图，系统语言包提示仍由 Translation 框架呈现。
    @discardableResult func translateCapturedText(_ text: String, in view: NSView, frame: CGRect) -> CGFloat {
        guard canTranslateCapture, view.window != nil,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.utf16.count <= 20_000 else { return 0 }
        hide()
        container = view
        returnResponder = view.window?.firstResponder
        model.select(text)
        model.expand()
        let content = TranslationHostingView(rootView: SelectionTranslationView(model: model, expand: {}))
        // 嵌入截图时固定原生控件的浅色外观，不继承宿主窗口的深色模式。
        content.appearance = NSAppearance(named: .aqua)
        content.wantsLayer = true
        host = content
        view.addSubview(content, positioned: .above, relativeTo: nil)
        return layout(in: view, frame: frame)
    }

    // 阴影留白放在预留矩形外侧，白色弹框的宽度和上下间距均与网页面板对齐。
    func layout(in view: NSView, frame: CGRect) -> CGFloat {
        guard container === view, let host else { return 0 }
        let shadowFrame = frame.insetBy(dx: -TranslationPanelLayout.shadowInset, dy: -TranslationPanelLayout.shadowInset)
        let rectangle = CGRect(x: shadowFrame.minX,
                               y: view.isFlipped ? shadowFrame.minY : view.bounds.height - shadowFrame.maxY,
                               width: shadowFrame.width, height: shadowFrame.height)
        if host.frame != rectangle { host.frame = rectangle }
        return model.panelSize(width: rectangle.width).height - TranslationPanelLayout.shadowInset * 2
    }

    func hide() {
        if let host, let window = container?.window, let responder = window.firstResponder as? NSView,
           responder === host || responder.isDescendant(of: host) { window.makeFirstResponder(returnResponder) }
        host?.removeFromSuperview()
        host = nil
        container = nil
        returnResponder = nil
        model.cancel()
    }

    func setLanguage(_ value: String) { model.interfaceLanguage = value }
    func stop() {
        hide()
        if let localEvents { NSEvent.removeMonitor(localEvents) }
        localEvents = nil
    }
}

@available(macOS 15.0, *)
@MainActor private var translationService: SelectionTranslationService?

// C 接口只供当前 Electron 主进程调用，原生句柄不暴露给渲染进程。
@_cdecl("shitie_translation_start")
@MainActor public func startSelectionTranslation(_ language: UnsafePointer<CChar>) {
    if #available(macOS 15.0, *) {
        if translationService == nil { translationService = SelectionTranslationService() }
        translationService?.start(language: String(cString: language))
    }
}

@_cdecl("shitie_translation_hide")
@MainActor public func hideSelectionTranslation() { if #available(macOS 15.0, *) { translationService?.hide() } }

@_cdecl("shitie_translation_language")
@MainActor public func setSelectionTranslationLanguage(_ language: UnsafePointer<CChar>) {
    if #available(macOS 15.0, *) { translationService?.setLanguage(String(cString: language)) }
}

@_cdecl("shitie_translation_stop")
@MainActor public func stopSelectionTranslation() {
    if #available(macOS 15.0, *) { translationService?.stop(); translationService = nil }
}

@_cdecl("shitie_translation_available")
@MainActor public func captureTranslationAvailable() -> Bool {
    if #available(macOS 15.0, *) { return translationService?.canTranslateCapture == true }
    return false
}

@_cdecl("shitie_translation_embed_text")
@MainActor public func embedCapturedTranslation(_ pointer: UnsafeMutableRawPointer, _ text: UnsafePointer<CChar>,
                                               _ x: Double, _ y: Double, _ width: Double, _ height: Double) -> Double {
    if #available(macOS 15.0, *) {
        let view = Unmanaged<NSView>.fromOpaque(pointer).takeUnretainedValue()
        return Double(translationService?.translateCapturedText(String(cString: text), in: view,
            frame: CGRect(x: x, y: y, width: width, height: height)) ?? 0)
    }
    return 0
}

@_cdecl("shitie_translation_layout")
@MainActor public func layoutCapturedTranslation(_ pointer: UnsafeMutableRawPointer,
                                                _ x: Double, _ y: Double, _ width: Double, _ height: Double) -> Double {
    if #available(macOS 15.0, *) {
        let view = Unmanaged<NSView>.fromOpaque(pointer).takeUnretainedValue()
        return Double(translationService?.layout(in: view, frame: CGRect(x: x, y: y, width: width, height: height)) ?? 0)
    }
    return 0
}
