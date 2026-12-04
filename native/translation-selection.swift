import AppKit
import ApplicationServices

// 原生文本控件与网页选区共享结果，坐标保持辅助功能接口的屏幕坐标。
struct TranslationSelectionContent {
    let text: String
    let bounds: CGRect?
}

// 截图提供左上角屏幕坐标，转为译文使用的 AppKit 坐标，支持副屏负坐标。
func capturedTranslationSelection(text: String, rectangle: CGRect, mainScreenTop: CGFloat) -> TranslationSelection? {
    guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.utf16.count <= 20_000,
          !rectangle.isEmpty, rectangle.origin.x.isFinite, rectangle.origin.y.isFinite,
          rectangle.width.isFinite, rectangle.height.isFinite, mainScreenTop.isFinite else { return nil }
    return TranslationSelection(text: text, bounds: CGRect(x: rectangle.minX, y: mainScreenTop - rectangle.maxY, width: rectangle.width, height: rectangle.height), application: getpid())
}

// 只接受有效的选区矩形，忽略折叠选区及异常坐标。
private func translationSelectionRectangle(_ value: CFTypeRef?) -> CGRect? {
    guard let value, CFGetTypeID(value) == AXValueGetTypeID(), AXValueGetType(value as! AXValue) == .cgRect else { return nil }
    var rectangle = CGRect.zero
    guard AXValueGetValue(value as! AXValue, .cgRect, &rectangle), !rectangle.isEmpty,
          rectangle.origin.x.isFinite, rectangle.origin.y.isFinite, rectangle.width.isFinite, rectangle.height.isFinite else { return nil }
    return rectangle
}

// 按选区读取，不取 AXValue 全文、不模拟复制；闭包便于用生成数据验证不同应用的接口。
func readTranslationSelectionContent(
    attribute: (CFString) -> CFTypeRef?,
    parameterized: (CFString, CFTypeRef) -> CFTypeRef?
) -> TranslationSelectionContent? {
    guard attribute(kAXSubroleAttribute as CFString) as? String != kAXSecureTextFieldSubrole as String else { return nil }
    if let text = attribute(kAXSelectedTextAttribute as CFString) as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        guard text.utf16.count <= 20_000 else { return nil }
        let bounds = attribute(kAXSelectedTextRangeAttribute as CFString).flatMap { parameterized(kAXBoundsForRangeParameterizedAttribute as CFString, $0) }
        return TranslationSelectionContent(text: text, bounds: translationSelectionRectangle(bounds))
    }

    // Codex、Chromium 和 WebKit 的正文选区可能只提供文本标记范围。
    if let range = attribute(kAXSelectedTextMarkerRangeAttribute as CFString),
       let text = parameterized(kAXStringForTextMarkerRangeParameterizedAttribute as CFString, range) as? String,
       !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        guard text.utf16.count <= 20_000 else { return nil }
        let bounds = parameterized(kAXBoundsForTextMarkerRangeParameterizedAttribute as CFString, range)
        return TranslationSelectionContent(text: text, bounds: translationSelectionRectangle(bounds))
    }

    // 部分控件只提供数值选区，通过参数化接口读取这段文字，避免取出整个输入框。
    if let value = attribute(kAXSelectedTextRangeAttribute as CFString), CFGetTypeID(value) == AXValueGetTypeID(), AXValueGetType(value as! AXValue) == .cfRange {
        var range = CFRange()
        if AXValueGetValue(value as! AXValue, .cfRange, &range), range.location >= 0, range.length > 0, range.length <= 20_000,
              let text = parameterized(kAXStringForRangeParameterizedAttribute as CFString, value) as? String,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.utf16.count <= 20_000 {
            let bounds = parameterized(kAXBoundsForRangeParameterizedAttribute as CFString, value)
            return TranslationSelectionContent(text: text, bounds: translationSelectionRectangle(bounds))
        }
    }

    // 编辑器可能只公开多选区数组；逐段读取，不回退到 AXValue 全文。
    if let ranges = attribute("AXSelectedTextRanges" as CFString) as? [AXValue], !ranges.isEmpty, ranges.count <= 32 {
        var texts: [String] = []
        var bounds: CGRect?
        var length = 0
        for value in ranges {
            guard AXValueGetType(value) == .cfRange else { return nil }
            var range = CFRange()
            guard AXValueGetValue(value, .cfRange, &range), range.location >= 0, range.length > 0, range.length <= 20_000,
                  let text = parameterized(kAXStringForRangeParameterizedAttribute as CFString, value) as? String,
                  !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            length += text.utf16.count + (texts.isEmpty ? 0 : 1)
            guard length <= 20_000 else { return nil }
            texts.append(text)
            if let rectangle = translationSelectionRectangle(parameterized(kAXBoundsForRangeParameterizedAttribute as CFString, value)) {
                bounds = bounds.map { $0.union(rectangle) } ?? rectangle
            }
        }
        return TranslationSelectionContent(text: texts.joined(separator: "\n"), bounds: bounds)
    }
    return nil
}

// 命中点和焦点容器有时不持有选区，有限遍历其父级、选中子级和编辑子控件。
func findTranslationSelection<Element>(
    candidates: [Element], same: (Element, Element) -> Bool,
    read: (Element) -> TranslationSelectionContent?, parent: (Element) -> Element?,
    children: (Element) -> [Element], canContinue: () -> Bool
) -> TranslationSelectionContent? {
    var visited: [Element] = []
    var roots = candidates
    for candidate in candidates {
        var current: Element? = candidate
        for _ in 0..<8 {
            guard let element = current, canContinue(), visited.count < 64,
                  !visited.contains(where: { same($0, element) }) else { break }
            visited.append(element)
            if let content = read(element) { return content }
            current = parent(element)
        }
    }
    var expanded: [Element] = []
    // 只扩展当前命中/焦点子树，避免向整个应用的所有窗口扫描。
    while !roots.isEmpty, expanded.count < 64, visited.count < 64, canContinue() {
        let element = roots.removeFirst()
        if expanded.contains(where: { same($0, element) }) { continue }
        expanded.append(element)
        if !visited.contains(where: { same($0, element) }) {
            visited.append(element)
            if let content = read(element) { return content }
        }
        roots.append(contentsOf: children(element).prefix(16))
    }
    return nil
}
