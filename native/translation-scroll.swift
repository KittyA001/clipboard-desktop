import AppKit
import SwiftUI

// 滑块只绘制 3pt 的浅灰圆角，不绘制轨道，仍由系统处理拖动、滚轮和触控板。
final class TranslationScroller: NSScroller {
    override class var isCompatibleWithOverlayScrollers: Bool { true }

    override func drawKnobSlot(in slotRect: NSRect, highlight flag: Bool) {}

    override func drawKnob() {
        let knob = rect(for: .knob)
        guard knob.height > 0 else { return }
        let thumb = CGRect(x: knob.midX - 1.5, y: knob.minY, width: 3, height: knob.height)
        NSColor(srgbRed: 222 / 255, green: 224 / 255, blue: 225 / 255, alpha: 1).setFill()
        NSBezierPath(roundedRect: thumb, xRadius: 1.5, yRadius: 1.5).fill()
    }
}

// 在译文内容内部定位所属滚动视图，只修改当前浮窗，不影响应用其他滚动条。
final class TranslationScrollAppearanceView: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    override func viewDidMoveToSuperview() { super.viewDidMoveToSuperview(); scheduleAppearance() }
    override func viewDidMoveToWindow() { super.viewDidMoveToWindow(); scheduleAppearance() }

    func scheduleAppearance() {
        DispatchQueue.main.async { [weak self] in self?.applyAppearance() }
    }

    private func applyAppearance() {
        guard let scroll = enclosingScrollView else { return }
        scroll.scrollerStyle = .overlay
        scroll.drawsBackground = false
        scroll.contentView.drawsBackground = false
        scroll.autohidesScrollers = true
        if !(scroll.verticalScroller is TranslationScroller) {
            let scroller = TranslationScroller(frame: .zero)
            scroller.controlSize = .small
            scroller.scrollerStyle = .overlay
            scroll.verticalScroller = scroller
        }
    }
}

// 保留 SwiftUI 正文选择与排版，只接入原生滚动条外观。
struct TranslationScrollAppearance: NSViewRepresentable {
    func makeNSView(context: Context) -> TranslationScrollAppearanceView { TranslationScrollAppearanceView() }
    func updateNSView(_ view: TranslationScrollAppearanceView, context: Context) { view.scheduleAppearance() }
}
