import type { BrowserWindow } from 'electron'
import type { SystemSettingsWindowState } from './paste'

interface PermissionReturnOptions {
  readState: (view: BrowserWindow) => SystemSettingsWindowState
  observe: (view: BrowserWindow, onChange: () => void) => () => void
  keepBelowSettings: (view: BrowserWindow) => void
  canReturn: () => boolean
  bringToFront: (view: BrowserWindow) => void
}

// 只在用户从可见主界面进入系统权限页时观察，结束后恢复原窗口层级。
export class PermissionWindowReturn {
  private timer: ReturnType<typeof setInterval> | null = null
  private generation = 0
  private stopObserving: (() => void) | null = null

  constructor(private readonly options: PermissionReturnOptions) {}

  track(view: BrowserWindow | null): () => void {
    this.cancel()
    if (view === null || view.isDestroyed() || !view.isVisible()) return () => {}
    const generation = this.generation
    let observedSettings = false
    let returning = false
    const deadline = Date.now() + 10 * 60_000
    const openingDeadline = Date.now() + 15_000
    const check = () => {
      if (generation !== this.generation || returning) return
      if (view.isDestroyed() || !view.isVisible() || !this.options.canReturn() || Date.now() >= deadline) { this.cancel(); return }
      try {
        const state = this.options.readState(view)
        if (state.visible) {
          observedSettings = true
          if (state.managerOnActiveSpace) this.options.keepBelowSettings(view)
          return
        }
        if (!observedSettings) {
          if (Date.now() >= openingDeadline) this.cancel()
          return
        }
        // 原窗口始终保持可见，在原生关闭事件中直接恢复焦点，随后才结束无动画保护。
        returning = true
        try {
          if (state.managerOnActiveSpace) {
            this.options.bringToFront(view)
            view.webContents.send('history:changed')
          }
        } finally { this.cancel() }
      } catch (error) {
        this.cancel()
        console.error('查询系统权限窗口状态失败：', error)
      }
    }
    this.stopObserving = this.options.observe(view, check)
    // 系统激活与鼠标事件优先触发检查；短轮询补充不产生应用切换的关闭操作。
    this.timer = setInterval(check, 32)
    this.timer.unref()
    return () => { if (generation === this.generation) this.cancel() }
  }

  // 用户主动关闭、最小化、开始截图或退出时不再恢复主窗口。
  cancel(): void {
    this.generation++
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
    this.stopObserving?.()
    this.stopObserving = null
  }
}
