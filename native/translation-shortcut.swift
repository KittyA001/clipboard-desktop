import AppKit

// 与偏好设置中的截图快捷键同步，截图按键交给截图模块处理，不触发翻译关闭。
struct TranslationScreenshotShortcut {
    private let key: String
    private let modifiers: NSEvent.ModifierFlags

    init(_ value: String) {
        let components = value.split(separator: "+").map(String.init)
        key = components.last ?? ""
        var modifiers: NSEvent.ModifierFlags = []
        for modifier in components.dropLast() {
            switch modifier {
            case "Command", "CommandOrControl": modifiers.insert(.command)
            case "Control": modifiers.insert(.control)
            case "Alt": modifiers.insert(.option)
            case "Shift": modifiers.insert(.shift)
            default: break
            }
        }
        self.modifiers = modifiers
    }

    func matches(_ event: NSEvent) -> Bool {
        event.type == .keyDown && event.charactersIgnoringModifiers?.uppercased() == key
            && event.modifierFlags.intersection([.command, .control, .option, .shift]) == modifiers
    }
}
