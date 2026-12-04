import AppKit

// 内容按实际排版测量，短译文收紧高度，长译文在最大高度内滚动。
enum TranslationPanelLayout {
    static let width: CGFloat = 360
    static let maximumHeight: CGFloat = 320
    static let horizontalPadding: CGFloat = 12
    static let shadowInset: CGFloat = 6
    static let chromeHeight: CGFloat = 114
    // 与提取文字正文一致：13pt 系统常规字体、#444 字色、1.7 倍行高。
    static let contentFont = NSFont.systemFont(ofSize: 13, weight: .regular)
    static let contentColor = NSColor(srgbRed: 68.0 / 255, green: 68.0 / 255, blue: 68.0 / 255, alpha: 1)
    static let contentLineHeight: CGFloat = 13 * 1.7
    static let contentLineSpacing = max(0, contentLineHeight - NSLayoutManager().defaultLineHeight(for: contentFont))

    static func textHeight(_ text: String, width: CGFloat) -> CGFloat {
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = contentLineSpacing
        let bounds = (text as NSString).boundingRect(with: CGSize(width: max(1, width), height: .greatestFiniteMagnitude),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: [.font: contentFont, .paragraphStyle: paragraph], context: nil)
        return ceil(max(contentLineHeight, bounds.height))
    }
}

