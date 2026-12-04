import AppKit
import ApplicationServices

// 原生单击验证浮窗首次点击，不使用浏览器注入点击来代替系统鼠标。
if CommandLine.arguments.count == 4, CommandLine.arguments[1] == "--click",
   let x = Double(CommandLine.arguments[2]), let y = Double(CommandLine.arguments[3]) {
    let point = CGPoint(x: x, y: y)
    let source = CGEventSource(stateID: .privateState)!
    CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left)!.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.05)
    CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left)!.post(tap: .cghidEventTap)
    CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left)!.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.1)
    exit(0)
}

// 独立测试应用接收真实粘贴，不操作用户正在编辑的文档。
if CommandLine.arguments.contains("--show-history") {
    let source = CGEventSource(stateID: .privateState)!
    let down = CGEvent(keyboardEventSource: source, virtualKey: 9, keyDown: true)!
    let up = CGEvent(keyboardEventSource: source, virtualKey: 9, keyDown: false)!
    down.flags = .maskAlternate
    up.flags = []
    down.post(tap: .cghidEventTap)
    up.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.2)
    exit(0)
}

// 使用真实回车事件验证小浮窗键盘粘贴，避免浏览器测试工具额外抢焦点。
if CommandLine.arguments.contains("--press-enter") {
    let source = CGEventSource(stateID: .privateState)!
    let down = CGEvent(keyboardEventSource: source, virtualKey: 36, keyDown: true)!
    let up = CGEvent(keyboardEventSource: source, virtualKey: 36, keyDown: false)!
    down.flags = []
    up.flags = []
    down.post(tap: .cghidEventTap)
    up.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.2)
    exit(0)
}

final class InspectableTextView: NSTextView {
    var pasteCount = 0
    var didPaste: (() -> Void)?
    var fileDestination: URL?
    var pastedFiles: [String] = []
    var pasteError = ""
    override func paste(_ sender: Any?) {
        pasteCount += 1
        if let destination = fileDestination,
           let files = NSPasteboard.general.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !files.isEmpty {
            do {
                try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)
                for file in files {
                    let target = destination.appendingPathComponent(file.lastPathComponent)
                    try FileManager.default.copyItem(at: file, to: target)
                    pastedFiles.append(target.path)
                }
            } catch { pasteError = error.localizedDescription }
        } else { super.paste(sender) }
        didPaste?()
    }
}

final class PasteTarget: NSObject, NSApplicationDelegate, NSTextViewDelegate {
    let output: URL
    var window: NSWindow!
    var textView: InspectableTextView!

    init(output: URL) { self.output = output }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let main = NSMenu()
        let edit = NSMenuItem(title: "Edit", action: nil, keyEquivalent: "")
        let submenu = NSMenu(title: "Edit")
        submenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.submenu = submenu
        main.addItem(edit)
        NSApp.mainMenu = main
        window = NSWindow(contentRect: NSRect(x: 200, y: 200, width: 480, height: 300), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "拾贴自动粘贴验证"
        textView = InspectableTextView(frame: window.contentView!.bounds)
        if CommandLine.arguments.count > 2 { textView.fileDestination = URL(fileURLWithPath: CommandLine.arguments[2]) }
        textView.didPaste = { self.publish() }
        textView.isEditable = true
        textView.isRichText = true
        textView.importsGraphics = true
        textView.delegate = self
        window.contentView = textView
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(textView)
        NSApp.activate(ignoringOtherApps: true)
        publish()
        FileHandle.standardInput.readabilityHandler = { handle in
            let data = handle.availableData
            guard !data.isEmpty else { return }
            if String(decoding: data, as: UTF8.self).contains("clear") {
                DispatchQueue.main.async {
                    self.textView.string = ""
                    self.publish()
                    self.window.makeKeyAndOrderFront(nil)
                    self.window.makeFirstResponder(self.textView)
                    NSApp.activate(ignoringOtherApps: true)
                }
            }
        }
    }

    func textDidChange(_ notification: Notification) { publish() }

    func publish() {
        var attachments = 0
        var boldRanges = 0
        let content = textView.attributedString()
        content.enumerateAttribute(.attachment, in: NSRange(location: 0, length: content.length)) { value, _, _ in
            if value != nil { attachments += 1 }
        }
        content.enumerateAttribute(.font, in: NSRange(location: 0, length: content.length)) { value, _, _ in
            if let font = value as? NSFont, NSFontManager.shared.traits(of: font).contains(.boldFontMask) { boldRanges += 1 }
        }
        let data = try! JSONSerialization.data(withJSONObject: ["text": textView.string, "attachments": attachments, "pasteCount": textView.pasteCount, "boldRanges": boldRanges, "files": textView.pastedFiles, "pasteError": textView.pasteError, "types": NSPasteboard.general.types?.map { $0.rawValue } ?? []])
        try! data.write(to: output, options: .atomic)
    }
}

let app = NSApplication.shared
let delegate = PasteTarget(output: URL(fileURLWithPath: CommandLine.arguments[1]))
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
