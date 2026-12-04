import AppKit
import Foundation

// 只传递变化计数，剪贴板内容仍由 Electron 主进程读取。
var lastChangeCount = -1
let pasteboard = NSPasteboard.general
setvbuf(stdout, nil, _IOLBF, 0)

func checkClipboard() {
    let changeCount = pasteboard.changeCount
    if changeCount != lastChangeCount {
        lastChangeCount = changeCount
        print(changeCount)
    }
}

checkClipboard()
let timer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { _ in
    checkClipboard()
}
RunLoop.main.run()
