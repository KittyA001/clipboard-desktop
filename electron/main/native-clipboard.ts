import { createRequire } from 'node:module'
import type { ClipboardSnapshot, PasteboardItem } from './clipboard-formats'

const require = createRequire(import.meta.url)

// 模块加载在主进程，避免剪贴板权限与辅助功能授权分散到子程序。
export interface NativeClipboard {
  read(): ClipboardSnapshot
  write(items: PasteboardItem[]): number
  writeFiles(paths: string[]): number
  changeCount(): number
}

export function loadNativeClipboard(modulePath: string): NativeClipboard {
  return require(modulePath) as NativeClipboard
}
