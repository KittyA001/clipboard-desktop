import { app, BrowserWindow, dialog, globalShortcut, nativeImage, type Display, type NativeImage } from 'electron'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { CaptureSelection, ScrollCaptureState } from '../../shared/types'
import { translate } from '../../shared/i18n'
import { validateScrollCrop, type ScrollProgress } from '../../shared/scroll-capture'
import type { HistoryStore } from './store'
import type { ClipboardMonitor } from './clipboard'
import { encodeCaptureBitmap } from './capture-image'

interface NativeScrollFrame { width: number; height: number; sequence: number; pixels: Buffer }
interface NativeScroll {
  start(options: { displayId: number; x: number; y: number; width: number; height: number; pixelWidth: number; pixelHeight: number; excludedWindowIds: number[] }): Promise<void>
  startInput(bounds: CaptureSelection): void
  inputState(): 0 | 1 | 2
  scrollBy(distance: number): void
  frame(sequence: number): NativeScrollFrame | null
  stop(): void
}
interface ScrollOptions {
  store: HistoryStore
  monitor: ClipboardMonitor
  loadPage(view: BrowserWindow, hash: string): Promise<void>
  prepareWindow(handle: Buffer): void
  focusWindow(handle: Buffer): void
  onClose(): void
}
interface WorkerResult { progress: ScrollProgress; pixels?: Uint8Array }

// 长截图独立管理原生流、后台匹配线程与两个非激活窗口，不打开主界面。
export class ScrollCaptureController {
  private readonly id = randomUUID()
  private readonly native: NativeScroll
  private worker: Worker | null = null
  private outline: BrowserWindow | null = null
  private controls: BrowserWindow | null = null
  private readonly readiness = new Map<number, { ready: Promise<void>; resolve(): void }>()
  private readonly requests = new Map<number, { resolve(result: WorkerResult): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>()
  private requestId = 0
  private sequence = 0
  private timer: ReturnType<typeof setInterval> | null = null
  private tick: Promise<void> | null = null
  private nextScrollAt = 0
  private settleUntil = 0
  private heightAtScroll = 0
  private stalledSteps = 0
  private scrollDistance = 0
  private alignmentDeadline = 0
  private closed = false
  private sourceStopped = false
  private image: NativeImage | null = null
  private current: ScrollCaptureState

  constructor(private readonly options: ScrollOptions, selection: CaptureSelection) {
    const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
    this.native = createRequire(import.meta.url)(join(resources, 'bin/scroll-capture.node')) as NativeScroll
    this.current = { language: options.store.getSettings().language, phase: 'starting', selection, width: 0, height: 0, frames: 0,
      status: 'ready', imageUrl: null, busy: true, error: null, escapeEnabled: false }
  }

  get windows(): BrowserWindow[] { return [this.outline, this.controls].filter((view): view is BrowserWindow => view !== null && !view.isDestroyed()) }
  owns(view: BrowserWindow): boolean { return this.windows.includes(view) }
  state(view: BrowserWindow): ScrollCaptureState { this.assertWindow(view); return this.current }
  ready(view: BrowserWindow): void { this.assertWindow(view); this.readiness.get(view.id)?.resolve() }

  private assertWindow(view: BrowserWindow, controls = false): void {
    if (this.closed || !this.owns(view) || (controls && this.controls !== view)) throw new Error('长截图会话已结束，请重新截图。')
  }
  private publish(): void { for (const view of this.windows) view.webContents.send('scroll:changed') }

  private createWindow(bounds: CaptureSelection, outline: boolean): BrowserWindow {
    const view = new BrowserWindow({ ...bounds, show: false, frame: false, transparent: true, roundedCorners: false,
      resizable: false, movable: !outline, minimizable: false, maximizable: false, fullscreenable: false,
      enableLargerThanScreen: outline,
      skipTaskbar: true, alwaysOnTop: true, hasShadow: false, type: 'panel', acceptFirstMouse: true,
      title: translate(this.current.language, '长截图'),
      webPreferences: { preload: join(import.meta.dirname, '../preload/index.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false }
    })
    this.options.prepareWindow(view.getNativeWindowHandle())
    // 范围框覆盖完整屏幕，避免 macOS 按菜单栏和 Dock 的工作区裁小窗口。
    if (outline) view.setBounds(bounds)
    view.setAlwaysOnTop(true, 'screen-saver')
    view.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    if (outline) view.setIgnoreMouseEvents(true)
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    view.webContents.on('will-navigate', event => event.preventDefault())
    view.on('closed', () => { if (!this.closed && this.controls === view) this.close() })
    let resolve!: () => void
    const ready = new Promise<void>(done => { resolve = done })
    this.readiness.set(view.id, { ready, resolve: () => resolve() })
    return view
  }

  // 新截图层全部排除；系统流继续保留原应用画面，原生事件层只拦截选区中的结束点击。
  async start(display: Display, pixels: { width: number; height: number }, previous: BrowserWindow[]): Promise<void> {
    const selection = this.current.selection, area = display.workArea
    const width = Math.min(440, area.width - 16), height = 108
    const right = display.bounds.x + selection.x + selection.width
    const below = display.bounds.y + selection.y + selection.height + 10
    const above = display.bounds.y + selection.y - height - 10
    const y = below + height <= area.y + area.height ? below : above
    const showControls = y >= area.y + 8
    try {
      this.outline = this.createWindow(display.bounds, true)
      this.controls = this.createWindow({ x: Math.round(Math.max(area.x + 8, Math.min(right - width, area.x + area.width - width - 8))), y: Math.round(Math.max(area.y + 8, y)), width, height }, false)
      this.worker = new Worker(join(import.meta.dirname, 'scroll-worker.js'))
      const worker = this.worker
      worker.on('message', (message: WorkerResult & { id: number; error?: string }) => {
        const request = this.requests.get(message.id)
        if (request === undefined) return
        clearTimeout(request.timer); this.requests.delete(message.id)
        if (message.error !== undefined) request.reject(new Error(message.error))
        else request.resolve(message)
      })
      worker.on('error', error => { this.rejectRequests(error); this.fail(error) })
      worker.on('exit', () => {
        if (this.worker !== worker) return
        this.worker = null
        if (!this.closed) { const error = new Error('长截图拼接失败，请重新截图。'); this.rejectRequests(error); this.fail(error) }
      })
      await Promise.all([this.options.loadPage(this.outline, 'scroll-outline'), this.options.loadPage(this.controls, 'scroll')])
      await this.waitReady()
      if (this.closed) throw new Error('长截图已取消。')
      const excludedWindowIds = [...previous, ...this.windows].map(view => {
        const match = /^window:(\d+):/.exec(view.getMediaSourceId())
        if (match === null) throw new Error('无法开始长截图，请重新尝试。')
        return Number(match[1])
      })
      await this.native.start({ displayId: display.id, ...selection, pixelWidth: pixels.width, pixelHeight: pixels.height, excludedWindowIds })
      if (this.closed) throw new Error('长截图已取消。')
      const deadline = Date.now() + 5000
      let first: NativeScrollFrame | null = null
      while (first === null && !this.closed && Date.now() < deadline) {
        first = this.native.frame(0)
        if (first === null) await new Promise(resolve => setTimeout(resolve, 50))
      }
      if (first === null || this.closed) throw new Error('尚未读取到长截图画面，请重试。')
      await this.processFrame(first)
      if (this.closed) throw new Error('长截图已取消。')
      this.native.startInput({ ...selection, x: display.bounds.x + selection.x, y: display.bounds.y + selection.y })
      this.scrollDistance = Math.max(6, Math.min(80, Math.floor(selection.height / 8)))
      this.nextScrollAt = Date.now() + 300
      this.current.phase = 'capturing'; this.current.busy = false
      if (!globalShortcut.isRegistered('Escape')) this.current.escapeEnabled = globalShortcut.register('Escape', () => this.close())
      this.publish()
      this.outline.showInactive()
      if (showControls) this.controls.showInactive()
      this.timer = setInterval(() => {
        const controls = this.controls
        if (controls === null || this.tick !== null || this.closed || this.current.busy) return
        let complete = false
        this.tick = this.advance().then(result => { complete = result })
          .catch(error => { this.fail(error); complete = true })
          .finally(() => { this.tick = null })
        void this.tick.then(() => {
          if (complete && !this.closed) void this.finish(controls).catch(() => {})
        })
      }, 100)
      this.timer.unref()
    } catch (error) { this.close(); throw error }
  }

  private async waitReady(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([Promise.all([...this.readiness.values()].map(value => value.ready)), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('无法开始长截图，请重新尝试。')), 8000)
      })])
    } finally { if (timer !== undefined) clearTimeout(timer) }
  }

  private request(action: 'frame' | 'finish', frame?: NativeScrollFrame): Promise<WorkerResult> {
    if (this.closed || this.worker === null) return Promise.reject(new Error('长截图会话已结束，请重新截图。'))
    const worker = this.worker, id = ++this.requestId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.requests.delete(id); reject(new Error('长截图拼接超时，请重新截图。')) }, 15_000)
      this.requests.set(id, { resolve, reject, timer })
      if (frame === undefined) worker.postMessage({ id, action })
      else {
        const pixels = new Uint8Array(frame.pixels)
        worker.postMessage({ id, action, width: frame.width, height: frame.height, pixels }, [pixels.buffer])
      }
    })
  }

  private async processFrame(frame: NativeScrollFrame): Promise<void> {
    const result = await this.request('frame', frame)
    if (this.closed) return
    this.sequence = frame.sequence
    Object.assign(this.current, result.progress)
    this.publish()
  }
  private async readFrame(): Promise<void> {
    if (this.sourceStopped) return
    const frame = this.native.frame(this.sequence)
    if (frame !== null) await this.processFrame(frame)
  }
  // 每次只滚动一小段，等待页面稳定并读完帧后再继续。
  private async advance(): Promise<boolean> {
    if (this.native.inputState() === 2) return true
    if (Date.now() < this.settleUntil) return false
    await this.readFrame()
    if (this.closed || this.current.busy) return false
    if (this.current.status === 'limit' || this.native.inputState() === 2) return true
    if (this.native.inputState() === 1 || Date.now() < this.nextScrollAt) return false
    if (this.current.status === 'unmatched' || this.current.status === 'reverse') {
      // 页面仍在重绘时只重取帧，避免向上回退触发滚动吸附和来回跳动。
      if (this.alignmentDeadline === 0) this.alignmentDeadline = Date.now() + 1200
      if (Date.now() < this.alignmentDeadline) return false
      this.current.error = '长截图画面无法继续拼接，已保留已采集部分。'
      return true
    }
    if (this.alignmentDeadline !== 0) {
      this.alignmentDeadline = 0
      this.scrollDistance = Math.max(4, Math.floor(this.scrollDistance / 2))
    }
    const advanced = this.heightAtScroll < this.current.height
    this.stalledSteps = advanced ? 0 : this.stalledSteps + 1
    if (this.stalledSteps >= 3) return true
    this.scroll(this.scrollDistance)
    return false
  }

  private scroll(distance: number): void {
    this.heightAtScroll = this.current.height
    this.native.scrollBy(distance)
    const now = Date.now()
    this.settleUntil = now + 400
    this.nextScrollAt = now + 600
  }

  private fail(error: unknown): void {
    if (this.closed) return
    this.stopSource()
    this.current.error = error instanceof Error ? error.message : String(error)
    this.current.busy = false
    this.publish()
  }
  private stopSource(): void {
    if (this.timer !== null) { clearInterval(this.timer); this.timer = null }
    if (!this.sourceStopped) { this.native.stop(); this.sourceStopped = true }
    if (this.current.escapeEnabled) { globalShortcut.unregister('Escape'); this.current.escapeEnabled = false }
  }
  private rejectRequests(error: Error): void {
    for (const request of this.requests.values()) { clearTimeout(request.timer); request.reject(error) }
    this.requests.clear()
  }

  // 完成后停止读屏，在同一控制窗口展开预览，已有拼接结果不会因读取中断而丢失。
  async finish(view: BrowserWindow): Promise<void> {
    this.assertWindow(view, true)
    if (this.current.phase !== 'capturing' || this.current.busy) return
    this.current.busy = true; this.publish()
    if (this.timer !== null) { clearInterval(this.timer); this.timer = null }
    try {
      if (this.tick !== null) await this.tick
      const settle = this.settleUntil - Date.now()
      if (settle > 0) await new Promise(resolve => setTimeout(resolve, settle))
      try { await this.readFrame() } catch (error) { this.current.error = error instanceof Error ? error.message : String(error) }
      this.stopSource()
      const result = await this.request('finish')
      if (this.closed || result.pixels === undefined) throw new Error('长截图会话已结束，请重新截图。')
      this.image = nativeImage.createFromBitmap(Buffer.from(result.pixels.buffer, result.pixels.byteOffset, result.pixels.byteLength), { width: result.progress.width, height: result.progress.height })
      if (this.image.isEmpty()) throw new Error('长截图拼接失败，请重新截图。')
      const worker = this.worker; this.worker = null; void worker?.terminate()
      this.current.imageUrl = `shitie://scroll/${this.id}.bmp`
      this.current.phase = 'preview'; this.current.busy = false
      if (this.outline !== null && !this.outline.isDestroyed()) { this.outline.hide(); this.outline.destroy() }
      this.outline = null
      const { screen } = await import('electron')
      const area = screen.getDisplayMatching(view.getBounds()).workArea
      const width = Math.min(900, area.width - 40), height = Math.min(760, area.height - 40)
      view.setBounds({ x: Math.round(area.x + (area.width - width) / 2), y: Math.round(area.y + (area.height - height) / 2), width, height })
      this.publish()
      if (!view.isVisible()) view.showInactive()
      this.options.focusWindow(view.getNativeWindowHandle())
    } catch (error) { this.fail(error); throw error }
  }

  imageData(id: string): Buffer<ArrayBuffer> | null { return !this.closed && this.id === id && this.image !== null ? encodeCaptureBitmap(this.image) : null }

  // 只有明确复制才进入历史；取消保存或写入失败保留预览和裁剪范围。
  async output(view: BrowserWindow, output: unknown, crop: unknown): Promise<boolean> {
    this.assertWindow(view, true)
    if (this.current.phase !== 'preview' || this.image === null || this.current.busy || (output !== 'save' && output !== 'copy')) throw new Error('长截图输出无效。')
    const rect = validateScrollCrop(crop, this.current.width, this.current.height)
    this.current.busy = true; this.current.error = null; this.publish()
    try {
      const image = this.image.crop(rect)
      const bytes = image.toPNG()
      if (output === 'save') {
        const result = await dialog.showSaveDialog(view, { title: translate(this.current.language, '保存长截图'),
          defaultPath: join(this.options.store.getSettings().screenshotDirectory, `Shitie-Long-${Date.now()}.png`),
          filters: [{ name: 'PNG', extensions: ['png'] }], properties: ['createDirectory', 'showOverwriteConfirmation'] })
        if (result.canceled || result.filePath === undefined) return false
        await writeFile(result.filePath, bytes)
      } else await this.options.monitor.outputScreenshot(bytes, rect.width, rect.height, true, this.options.store.getSettings().screenshotToHistory)
      this.close()
      return true
    } catch (error) { this.current.error = error instanceof Error ? error.message : String(error); throw error }
    finally { this.current.busy = false; if (!this.closed) this.publish() }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.stopSource()
    this.rejectRequests(new Error('长截图已取消。'))
    const worker = this.worker; this.worker = null; void worker?.terminate()
    for (const view of this.windows) { view.setOpacity(0); view.hide(); view.destroy() }
    this.outline = null; this.controls = null; this.image = null
    for (const entry of this.readiness.values()) entry.resolve()
    this.readiness.clear()
    this.options.onClose()
  }
}
