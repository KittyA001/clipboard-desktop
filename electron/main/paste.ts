import { createRequire } from 'node:module'
import { setTimeout } from 'node:timers/promises'

const require = createRequire(import.meta.url)

// 原应用进程及插入点坐标，坐标不可用时由窗口按鼠标位置定位。
export interface PasteTarget {
  pid: number
  anchor?: { x: number; y: number }
}

// 系统设置的可见状态与管理窗口所在桌面，用于权限操作结束后返回原界面。
export interface SystemSettingsWindowState { visible: boolean; managerOnActiveSpace: boolean }

// 原生模块与权限检测共用 Electron 主进程，避免子进程授权不一致。
interface NativePasteBridge {
  isTrusted(): boolean
  getTarget(): PasteTarget
  restore(pid: number): void
  isTargetReady(pid: number): boolean
  postPaste(pid: number): void
  systemSettingsWindowState(handle: Buffer): SystemSettingsWindowState
  observeSystemSettingsWindow(handle: Buffer, onChange: () => void): void
  stopObservingSystemSettingsWindow(): void
  keepBelowSystemSettings(handle: Buffer): void
}

export class PasteBridge {
  private readonly native: NativePasteBridge

  constructor(modulePath: string) {
    this.native = require(modulePath) as NativePasteBridge
  }

  isTrusted(): boolean {
    return this.native.isTrusted()
  }

  systemSettingsWindowState(handle: Buffer): SystemSettingsWindowState {
    return this.native.systemSettingsWindowState(handle)
  }

  // 临时订阅系统设置关闭相关事件，并保持原窗口停用时可见、无进出场动画。
  observeSystemSettingsWindow(handle: Buffer, onChange: () => void): () => void {
    this.native.observeSystemSettingsWindow(handle, onChange)
    return () => this.native.stopObservingSystemSettingsWindow()
  }

  // 原窗口紧邻系统权限页下方，关闭权限页时不先露出其他应用。
  keepBelowSystemSettings(handle: Buffer): void {
    this.native.keepBelowSystemSettings(handle)
  }

  async getTarget(): Promise<PasteTarget> {
    const target = this.native.getTarget()
    if (!Number.isInteger(target.pid) || target.pid <= 0) throw new Error('无法获取原应用。')
    return target
  }

  async paste(target: PasteTarget): Promise<void> {
    if (!this.isTrusted()) throw new Error('请先在系统设置的辅助功能中允许拾贴。')
    this.native.restore(target.pid)
    const deadline = Date.now() + 1500
    while (!this.native.isTargetReady(target.pid)) {
      if (Date.now() >= deadline) throw new Error('无法恢复原输入框，请松开修饰键后重试。')
      await setTimeout(20)
    }
    // 给系统保留焦点切换时间，同时保持主进程事件循环正常运行。
    await setTimeout(250)
    this.native.postPaste(target.pid)
    await setTimeout(150)
  }

  async restore(target: PasteTarget): Promise<void> {
    this.native.restore(target.pid)
  }
}
