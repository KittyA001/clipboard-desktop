import AppKit

// 系统服务可能把网页选区的空格转换为换行，定位匹配忽略这些排版差异。
func translationSelectionFingerprint(_ text: String) -> Int {
    text.split(whereSeparator: \.isWhitespace).joined(separator: " ").hashValue
}

// 优先使用当前选区坐标，其次使用同一应用和文本的缓存，最后贴近右键原文的位置。
func resolveTranslationServiceSelection(text: String, application: pid_t, mouse: CGPoint,
                                        current: TranslationSelection?, previous: TranslationSelection?) -> TranslationSelection {
    let fingerprint = translationSelectionFingerprint(text)
    for candidate in [current, previous] {
        if let candidate, candidate.application == application, translationSelectionFingerprint(candidate.text) == fingerprint {
            return TranslationSelection(text: text, bounds: candidate.bounds, application: application)
        }
    }
    return TranslationSelection(text: text, bounds: CGRect(x: mouse.x, y: mouse.y - 16, width: 1, height: 16), application: application)
}

// 系统“服务”通过专用粘贴板传入当前选区，不改写用户的系统剪贴板。
@MainActor
final class TranslationServicesProvider: NSObject {
    private let chinese: () -> Bool
    private let translate: (String) -> Void

    init(chinese: @escaping () -> Bool, translate: @escaping (String) -> Void) {
        self.chinese = chinese
        self.translate = translate
    }

    @objc(translateSelection:userData:error:)
    func translateSelection(_ pasteboard: NSPasteboard, userData: String?, error: AutoreleasingUnsafeMutablePointer<NSString?>) {
        error.pointee = nil
        guard let text = pasteboard.string(forType: .string), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              text.utf16.count <= 20_000 else {
            error.pointee = (chinese() ? "所选文本为空或过长，请重新选择。" : "The selection is empty or too long. Please select a shorter text.") as NSString
            return
        }
        translate(text)
    }
}
