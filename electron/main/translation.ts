import { createRequire } from 'node:module'
import type { AppLanguage } from '../../shared/types'
import type { BrowserWindow, Rectangle } from 'electron'

// 翻译由 Apple 语言包在本机完成，原生视图只嵌入主进程持有的截图窗口。
interface NativeTranslation {
  start(language: AppLanguage): boolean
  hide(): void
  setLanguage(language: AppLanguage): void
  stop(): void
  available(): boolean
  embedText(view: Buffer, text: string, bounds: Rectangle): number
  layout(view: Buffer, bounds: Rectangle): number
}
const require = createRequire(import.meta.url)

export class TranslationController {
  private readonly native: NativeTranslation | null

  constructor(modulePath: string) {
    this.native = process.platform === 'darwin' ? require(modulePath) as NativeTranslation : null
  }

  start(language: AppLanguage): boolean { return this.native?.start(language) === true }
  available(): boolean { return this.native?.available() === true }
  showText(view: BrowserWindow, text: string, bounds: Rectangle): number { return this.native?.embedText(view.getNativeWindowHandle(), text, bounds) ?? 0 }
  layout(view: BrowserWindow, bounds: Rectangle): number { return this.native?.layout(view.getNativeWindowHandle(), bounds) ?? 0 }
  hide(): void { this.native?.hide() }
  setLanguage(language: AppLanguage): void { this.native?.setLanguage(language) }
  dispose(): void { this.native?.stop() }
}
