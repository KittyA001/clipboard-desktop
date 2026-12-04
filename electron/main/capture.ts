import { app, BrowserWindow, desktopCapturer, dialog, globalShortcut, Menu, nativeImage, screen, shell, systemPreferences, type Display, type MenuItemConstructorOptions, type NativeImage, type Rectangle, type SaveDialogOptions } from 'electron'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import type { CaptureOcrText, CaptureSelection, CaptureSession, CaptureSumEntry, CaptureTable, CaptureTableOcr, CaptureWindow, PinnedImageDrag, PinnedImageState, PinnedImageZoomState } from '../../shared/types'
import { captureNumberEntries, captureSumPixelRect } from '../../shared/capture-sum'
import { captureTranslationText } from '../../shared/capture-translation'
import { translate, translateError, type MessageKey } from '../../shared/i18n'
import type { ClipboardMonitor } from './clipboard'
import type { HistoryStore } from './store'
import { PIN_RESIZE_HANDLES, PIN_SHADOW_PADDING, resizePinBounds, type PinResizeHandle } from '../../shared/pin'
import { encodeCaptureBitmap } from './capture-image'
import { captureTable, tableClipboardText, validateTableCells } from '../../shared/capture-table'
import { createCaptureWorkbook } from './capture-table-export'
import { ScrollCaptureController } from './scroll-capture'

// 等待图片解码和页面绘制完成，防止显示空白的截图层或贴图窗口。
interface ViewReadiness { ready: Promise<boolean>; resolveReady: (loaded: boolean) => void }
function createReadiness(): ViewReadiness {
  let resolveReady!: (loaded: boolean) => void
  const ready = new Promise<boolean>(resolve => { resolveReady = resolve })
  return { ready, resolveReady }
}
// 每个屏幕使用独立框选窗口，避免 macOS 多桌面裁掉跨屏窗口。
interface CaptureView extends ViewReadiness { window: BrowserWindow; session: CaptureSession; image: NativeImage }
// 待命编辑器只加载页面，收到用户截图请求后才提供屏幕图像。
interface StandbyCapture extends ViewReadiness {
  window: BrowserWindow
  loaded: Promise<void>
  session: Promise<CaptureSession | null>
  resolveSession: (session: CaptureSession | null) => void
}
// 拖动保存起始位置，跨屏移动时不累加窗口内坐标，避免跳动。
interface PinView extends ViewReadiness {
  window: BrowserWindow
  image: NativeImage
  // 图片不随缩放改变，只编码一次，避免历史广播触发重复编码。
  imageUrl: string
  originalSize: { width: number; height: number }
  zoom: number
  // 连续缩放共用精确中心，避免窗口坐标取整后累积漂移。
  zoomCenter: { x: number; y: number } | null
  zoomPreview: { area: Rectangle; bounds: Rectangle } | null
  opacity: number
  shadow: boolean
  saving: boolean
  ignoringMouse: boolean
  drag: { x: number; y: number; bounds: Rectangle; handle?: PinResizeHandle } | null
}
interface CaptureOptions {
  store: HistoryStore
  monitor: ClipboardMonitor
  loadPage: (view: BrowserWindow, hash: string) => Promise<void>
  beforePermissions: () => () => void
  beforeCapture: (restoreManager: boolean) => { hidden: boolean; restore: () => void }
  onChange: () => void
  translateText?: (view: BrowserWindow, text: string, bounds: Rectangle) => number
  layoutTranslation?: (view: BrowserWindow, bounds: Rectangle) => number
  hideTranslation?: () => void
  translationAvailable?: () => boolean
}

// 原生窗口坐标与 Electron 显示器边界共用 macOS 左上角坐标系。
const require = createRequire(import.meta.url)
interface NativeCapture {
  getWindows: () => CaptureWindow[]
  requestScreenCaptureAccess: () => Promise<boolean>
  prepareCaptureWindow: (handle: Buffer) => void
  focusCaptureWindow: (handle: Buffer) => void
}

// 截图只在用户触发时读取屏幕，编辑和贴图均在本机完成。
export class CaptureController {
  private readonly views = new Map<number, CaptureView>()
  private readonly pins = new Map<number, PinView>()
  private readonly standby = new Map<number, StandbyCapture>()
  // 关闭后短暂保留已透明隐藏的窗口，让系统合成完成后再释放渲染资源。
  private readonly closing = new Map<number, { window: BrowserWindow; timer: ReturnType<typeof globalThis.setTimeout> }>()
  // 合并贴图状态通知，避免在隐藏窗口的同一轮重建系统菜单。
  private pinChangeTimer: ReturnType<typeof globalThis.setTimeout> | null = null
  private warmupEnabled = false
  private warmupTimer: ReturnType<typeof globalThis.setTimeout> | null = null
  private disposed = false
  private preparing = false
  private exporting = false
  private claimedId: number | null = null
  // 仅正在编辑文字的截图窗口临时切换输入焦点与层级。
  private textInputId: number | null = null
  private shortcut: string | null = null
  private restoreWindows: (() => void) | null = null
  private readonly native: NativeCapture | null
  private requestingPermission = false
  // OCR 模块按需加载，每个截图窗口最多执行一个识别任务。
  private ocr: { recognizeNumbers: (image: Buffer) => Promise<CaptureOcrText[]>; recognizeText: (image: Buffer) => Promise<CaptureOcrText[]>; recognizeTable: (image: Buffer) => Promise<CaptureTableOcr> } | null = null
  private readonly sumRequests = new Set<number>()
  private readonly tableRequests = new Set<number>()
  // 文字只在当前截图中短暂缓存，渲染层不能传入任意翻译文本或屏幕坐标。
  private readonly textRequests = new Set<number>()
  private readonly translationResults = new Map<number, { token: string; text: string; shown: boolean }>()
  private longCapture: ScrollCaptureController | null = null

  constructor(private readonly options: CaptureOptions) {
    const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
    this.native = process.platform === 'darwin' ? require(join(resources, 'bin/capture-bridge.node')) as NativeCapture : null
  }

  private t(message: MessageKey): string { return translate(this.options.store.getSettings().language, message) }

  get active(): boolean { return this.preparing || this.views.size > 0 || this.longCapture !== null }
  get hasPins(): boolean { return [...this.pins.values()].some(pin => pin.window.isVisible()) }
  get hasClosedPins(): boolean { return [...this.pins.values()].some(pin => !pin.window.isVisible()) }
  get windows(): BrowserWindow[] { return [...this.views.values(), ...this.pins.values(), ...this.standby.values()].map(value => value.window).concat(this.longCapture === null ? [] : this.longCapture.windows) }
  get scrollCapture(): ScrollCaptureController | null { return this.longCapture }

  isCapture(view: BrowserWindow): boolean { return this.views.has(view.id) || [...this.standby.values()].some(value => value.window === view) }
  isPin(view: BrowserWindow): boolean { return this.pins.has(view.id) }
  isScroll(view: BrowserWindow): boolean { return this.longCapture !== null && this.longCapture.owns(view) }

  // 就绪回报仅影响当前调用窗口，失败时不展示尚未绘制完成的内容。
  markReady(view: BrowserWindow, loaded: unknown): void {
    const value = this.views.get(view.id) ?? this.pins.get(view.id) ?? [...this.standby.values()].find(value => value.window === view)
    if (value === undefined || typeof loaded !== 'boolean') throw new Error('不允许的应用请求。')
    value.resolveReady(loaded)
  }

  private async waitUntilReady(values: ViewReadiness[]): Promise<void> {
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined
    try {
      const loaded = await Promise.race([
        Promise.all(values.map(value => value.ready)),
        new Promise<boolean[]>((_, reject) => { timer = globalThis.setTimeout(() => reject(new Error('截图尚未加载完成。')), 10_000) })
      ])
      if (loaded.some(value => !value)) throw new Error('截图尚未加载完成。')
    } finally { if (timer !== undefined) globalThis.clearTimeout(timer) }
  }

  screenCaptureGranted(): boolean {
    return process.platform !== 'darwin' || systemPreferences.getMediaAccessStatus('screen') === 'granted'
  }

  async openPermissions(): Promise<void> {
    if (this.requestingPermission) return
    this.requestingPermission = true
    let cancelReturn: (() => void) | undefined
    try {
      // 设置页与首次截图引导共用返回流程，授权期间不隐藏原管理窗口。
      cancelReturn = this.options.beforePermissions()
      // 先定位系统页面，避免等待原生权限请求时停留在上次打开的辅助功能页。
      await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
      // macOS 在授权重置后也可能返回 denied；通过原生请求登记当前签名，不提前读取屏幕。
      if (!this.screenCaptureGranted() && this.native !== null) await this.native.requestScreenCaptureAccess()
    } catch (error) {
      cancelReturn?.()
      throw error
    } finally {
      this.requestingPermission = false
      this.options.onChange()
    }
  }

  registerShortcut(value: string): void {
    if (this.shortcut === value) return
    let registered = false
    try { registered = globalShortcut.register(value, () => { void this.start(false).catch(error => this.showError(error)) }) }
    catch { throw new Error('快捷键格式不正确，请使用录制按钮重新设置。') }
    if (!registered) throw new Error('这个快捷键已被系统或其他应用占用，请换一个组合。')
    this.unregisterShortcut()
    this.shortcut = value
  }

  unregisterShortcut(): void {
    if (this.shortcut !== null) globalShortcut.unregister(this.shortcut)
    this.shortcut = null
  }

  private showError(error: unknown): void {
    dialog.showErrorBox(this.t('截图失败'), translateError(this.options.store.getSettings().language, error instanceof Error ? error.message : String(error)))
  }

  // 启动和每次截图结束后准备隐藏编辑器，不读取屏幕、不显示或聚焦窗口。
  warmup(): void {
    if (this.disposed) return
    this.warmupEnabled = true
    if (this.warmupTimer !== null) globalThis.clearTimeout(this.warmupTimer)
    this.warmupTimer = globalThis.setTimeout(() => {
      this.warmupTimer = null
      if (this.active || this.exporting || this.disposed) return
      const displays = screen.getAllDisplays()
      for (const [id, standby] of this.standby) if (!displays.some(display => display.id === id)) standby.window.destroy()
      for (const display of displays) {
        try { this.prepareStandby(display) }
        catch (error) { console.error('截图编辑器预加载失败：', error) }
      }
    // 下一轮事件循环就补充待命窗口，连续截图不再额外等待 150 毫秒。
    }, 0)
    this.warmupTimer.unref()
  }

  private prepareStandby(display: Display): StandbyCapture {
    const existing = this.standby.get(display.id)
    if (existing !== undefined) return existing
    const view = new BrowserWindow({
      ...display.bounds, frame: false, roundedCorners: false, acceptFirstMouse: true, show: false, resizable: false, movable: false,
      minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true,
      alwaysOnTop: true, hasShadow: false, enableLargerThanScreen: true, type: 'panel',
      backgroundColor: '#151515', title: this.t('截图'),
      webPreferences: { preload: join(import.meta.dirname, '../preload/index.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false }
    })
    // 置于系统弹出菜单下方，避免整屏截图层遮住拼音候选框。
    view.setAlwaysOnTop(true, 'pop-up-menu', -1)
    view.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    view.setBounds(display.bounds)
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    view.webContents.on('will-navigate', event => event.preventDefault())
    // 编辑器自行处理画布撤销，避免系统“编辑”菜单截走快捷键。
    view.webContents.on('before-input-event', (_, input) => view.webContents.setIgnoreMenuShortcuts(input.meta || input.control))
    let resolveSession!: StandbyCapture['resolveSession']
    const standby: StandbyCapture = { ...createReadiness(), window: view, loaded: Promise.resolve(),
      session: new Promise(resolve => { resolveSession = resolve }), resolveSession: session => resolveSession(session) }
    this.standby.set(display.id, standby)
    view.once('closed', () => {
      standby.resolveSession(null)
      standby.resolveReady(false)
      if (this.standby.get(display.id) === standby) this.standby.delete(display.id)
      this.views.delete(view.id)
      this.translationResults.delete(view.id)
      if (this.claimedId === view.id) { this.options.hideTranslation?.(); this.claimedId = null; this.cancel() }
    })
    try {
      this.native?.prepareCaptureWindow(view.getNativeWindowHandle())
      standby.loaded = this.options.loadPage(view, 'capture').catch(error => { if (!view.isDestroyed()) view.destroy(); throw error })
      // 预加载失败在下一次触发时重建，不在用户桌面弹出错误框。
      void standby.loaded.catch(error => { console.error('截图编辑器加载失败：', error) })
      return standby
    } catch (error) { view.destroy(); throw error }
  }

  // 仅 IPC 等待待命编辑器的首个会话，其他截图动作仍校验活动会话。
  async getSession(view: BrowserWindow): Promise<CaptureSession> {
    const active = this.views.get(view.id)
    if (active !== undefined) return active.session
    const standby = [...this.standby.values()].find(value => value.window === view)
    if (standby === undefined) throw new Error('截图会话已结束，请重新截图。')
    const session = await standby.session
    if (session === null) throw new Error('截图会话已结束，请重新截图。')
    return session
  }

  async start(restoreManager = true): Promise<void> {
    if (this.active || this.exporting) return
    this.preparing = true
    try {
      // 授权前保留原窗口，取消或关闭权限弹框不进入截图窗口的隐藏流程。
      if (!this.screenCaptureGranted()) {
        const { response } = await dialog.showMessageBox({
          type: 'info', title: this.t('开启截图权限'), message: this.t('允许拾贴读取屏幕画面'),
          detail: this.t('请在“系统设置 → 隐私与安全性 → 录屏与系统录音”中允许“拾贴”。\n\n如果开关已打开仍提示未授权，可能是旧版本的授权与当前应用签名不匹配。请移除旧条目，重新添加当前使用的“拾贴.app”，然后退出并重新打开拾贴。'),
          buttons: [this.t('去授权'), this.t('取消')], defaultId: 0, cancelId: 1, noLink: true
        })
        if (response !== 0) return
        await this.openPermissions()
        if (!this.screenCaptureGranted()) return
      }
      if (this.disposed) return
      const previous = this.options.beforeCapture(restoreManager)
      this.restoreWindows = previous.restore
      // 后台快捷键无须等待；仅隐藏可见窗口时留出屏幕合成时间。
      if (previous.hidden) await setTimeout(32)
      const displays = screen.getAllDisplays()
      const windows = this.native === null ? [] : this.native.getWindows()
      const cursor = screen.getCursorScreenPoint()
      const width = Math.max(...displays.map(display => Math.round(display.size.width * display.scaleFactor)))
      const height = Math.max(...displays.map(display => Math.round(display.size.height * display.scaleFactor)))
      if (width * height > 100_000_000) throw new Error(this.t('屏幕图像过大，请降低屏幕分辨率后重试。'))
      // 在框选窗口出现之前冻结所有屏幕，避免截入自身界面。
      const [sources] = await Promise.all([
        desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width, height } }),
        Promise.all(displays.map(display => this.prepareStandby(display).loaded))
      ])
      if (this.disposed) return
      if (process.platform === 'darwin' && !this.screenCaptureGranted()) throw new Error(this.t('无法读取屏幕画面，请检查屏幕录制权限后重试。'))
      const sessionId = randomUUID()
      for (const display of displays) {
        const source = sources.find(value => value.display_id === String(display.id))
        if (source === undefined || source.thumbnail.isEmpty()) throw new Error(this.t('无法读取屏幕画面，请检查屏幕录制权限后重试。'))
        const image = source.thumbnail
        const size = image.getSize()
        const standby = this.standby.get(display.id)!
        const view = standby.window
        view.setBounds(display.bounds)
        this.views.set(view.id, { ...standby, window: view, image, session: {
          id: sessionId, language: this.options.store.getSettings().language, imageUrl: `shitie://capture/${sessionId}/${view.id}.bmp`,
          width: size.width, height: size.height, displayWidth: display.bounds.width, displayHeight: display.bounds.height,
          cursor: { x: Math.max(0, Math.min(display.bounds.width - 1, cursor.x - display.bounds.x)), y: Math.max(0, Math.min(display.bounds.height - 1, cursor.y - display.bounds.y)) },
          windows: windows.flatMap(window => {
            const x = Math.max(display.bounds.x, window.x), y = Math.max(display.bounds.y, window.y)
            const right = Math.min(display.bounds.x + display.bounds.width, window.x + window.width)
            const bottom = Math.min(display.bounds.y + display.bounds.height, window.y + window.height)
            return right > x && bottom > y ? [{ id: window.id, x: x - display.bounds.x, y: y - display.bounds.y, width: right - x, height: bottom - y }] : []
          })
        } })
        this.standby.delete(display.id)
        standby.resolveSession(this.views.get(view.id)!.session)
      }
      await this.waitUntilReady([...this.views.values()])
      const activeDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
      const views = [...this.views.values()]
      for (const { window } of views) window.showInactive()
      const activeView = views[displays.findIndex(display => display.id === activeDisplay.id)].window
      // macOS 的普通 focus 会激活应用；原生非激活面板只取得键盘输入。
      if (this.native !== null) this.native.focusCaptureWindow(activeView.getNativeWindowHandle())
      else activeView.focus()
    } catch (error) {
      this.cancel()
      throw error
    } finally {
      this.preparing = false
      if (this.views.size === 0) this.cancel()
    }
  }

  session(view: BrowserWindow): CaptureSession {
    const capture = this.views.get(view.id)
    if (capture === undefined) throw new Error('截图会话已结束，请重新截图。')
    return capture.session
  }

  // 只在活动会话内提供当前屏幕图像，取消截图后立即失效，不写入临时文件。
  imageData(sessionId: string, windowId: number): Buffer<ArrayBuffer> | null {
    const view = this.views.get(windowId)
    if (view === undefined || view.session.id !== sessionId) return null
    return encodeCaptureBitmap(view.image)
  }

  claim(view: BrowserWindow): void {
    this.session(view)
    if (this.claimedId !== null && this.claimedId !== view.id) throw new Error('请在正在编辑的屏幕上操作。')
    this.claimedId = view.id
    for (const [id, value] of this.views) if (id !== view.id) value.window.hide()
  }

  // 非激活面板的按键焦点不足以保证输入法候选框正常显示，文字编辑时激活真实输入窗口。
  setTextInput(view: BrowserWindow, active: unknown): void {
    this.session(view)
    if (typeof active !== 'boolean') throw new Error('不允许的应用请求。')
    if (this.claimedId !== view.id || !view.isVisible()) throw new Error('请在正在编辑的屏幕上操作。')
    if (active === (this.textInputId === view.id)) return
    this.textInputId = active ? view.id : null
    if (active) {
      // 输入法可能使用普通浮窗层，输入期间不再使用高于它的菜单窗口层。
      view.setAlwaysOnTop(true, 'floating')
      app.focus({ steal: true })
      view.focus()
      view.webContents.focus()
    } else view.setAlwaysOnTop(true, 'pop-up-menu', -1)
  }

  cancel(): void {
    const views = [...this.views.values()]
    const visibleWindows = new Set(views.filter(value => !value.window.isDestroyed() && value.window.isVisible()).map(value => value.window.id))
    this.claimedId = null
    this.textInputId = null
    this.views.clear()
    if (views.length > 0) this.options.hideTranslation?.()
    this.translationResults.clear()
    const restore = this.restoreWindows
    this.restoreWindows = null
    // 先在截图层下方恢复原窗口，再移除全部截图层，避免中间露出桌面。
    restore?.()
    for (const value of views) {
      value.resolveReady(false)
      if (!value.window.isDestroyed()) {
        value.window.setOpacity(0)
        value.window.hide()
      }
    }
    // hide 与 destroy 处于同一轮时，系统可能尚未移除画面；界面立即消失，清理延后进行。
    for (const { window } of views) {
      if (window.isDestroyed()) continue
      if (this.disposed || !visibleWindows.has(window.id)) { window.destroy(); continue }
      const timer = globalThis.setTimeout(() => {
        this.closing.delete(window.id)
        if (!window.isDestroyed()) window.destroy()
      }, 120)
      timer.unref()
      this.closing.set(window.id, { window, timer })
    }
    if (this.warmupEnabled) this.warmup()
  }

  // 从主进程持有的冻结原图裁剪，识别结果不包含工具栏、标注或其他屏幕内容。
  async recognizeNumbers(view: BrowserWindow, selection: unknown): Promise<CaptureSumEntry[]> {
    const capture = this.views.get(view.id)
    if (capture === undefined || this.claimedId !== view.id) throw new Error('截图会话已结束，请重新截图。')
    if (this.sumRequests.has(view.id)) throw new Error('正在识别数字，请稍候。')
    const rect = captureSumPixelRect(selection, capture.session, { width: capture.session.displayWidth, height: capture.session.displayHeight })
    this.sumRequests.add(view.id)
    try {
      if (process.platform !== 'darwin') throw new Error('当前系统暂不支持数字识别。')
      if (this.ocr === null) {
        const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
        this.ocr = require(join(resources, 'bin/capture-ocr.node'))
      }
      const readings = await this.ocr!.recognizeNumbers(capture.image.crop(rect).toPNG())
      if (view.isDestroyed() || this.views.get(view.id) !== capture) throw new Error('截图会话已结束，请重新截图。')
      const scaleX = capture.session.width / capture.session.displayWidth, scaleY = capture.session.height / capture.session.displayHeight
      return captureNumberEntries(readings.map(reading => ({ ...reading, bounds: {
        x: (rect.x + reading.bounds.x * rect.width) / scaleX, y: (rect.y + reading.bounds.y * rect.height) / scaleY,
        width: reading.bounds.width * rect.width / scaleX, height: reading.bounds.height * rect.height / scaleY
      } })))
    } finally { this.sumRequests.delete(view.id) }
  }

  // 只有显式复制合计才写入历史，保留当前截图，方便继续核对和编辑。
  async copyTotal(view: BrowserWindow, value: unknown): Promise<void> {
    this.session(view)
    if (this.claimedId !== view.id || typeof value !== 'string' || value.length > 120 || !/^-?\d+(?:\.\d{1,30})?$/.test(value)) throw new Error('合计结果无效。')
    await this.options.monitor.outputText(value, true)
  }

  // 文字提取与翻译共用冻结原图 OCR；提取不依赖系统翻译或语言包。
  async extractText(view: BrowserWindow, selection: unknown): Promise<string> {
    const capture = this.views.get(view.id)
    if (capture === undefined || this.claimedId !== view.id) throw new Error('截图会话已结束，请重新截图。')
    if (this.textRequests.has(view.id)) throw new Error('正在识别文字，请稍候。')
    const rect = captureSumPixelRect(selection, capture.session, { width: capture.session.displayWidth, height: capture.session.displayHeight })
    this.textRequests.add(view.id)
    try {
      if (this.ocr === null) {
        const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
        this.ocr = require(join(resources, 'bin/capture-ocr.node'))
      }
      const text = captureTranslationText(await this.ocr!.recognizeText(capture.image.crop(rect).toPNG()))
      if (view.isDestroyed() || this.views.get(view.id) !== capture) throw new Error('截图会话已结束，请重新截图。')
      return text
    } finally { this.textRequests.delete(view.id) }
  }

  // 译文仍使用一次性凭据，由界面确认选区未变后再展示，不向渲染层泄露原生句柄。
  async recognizeText(view: BrowserWindow, selection: unknown): Promise<string> {
    this.session(view)
    if (this.claimedId !== view.id) throw new Error('截图会话已结束，请重新截图。')
    if (this.options.translationAvailable?.() !== true) throw new Error('截图翻译暂不可用，请确认系统为 macOS 15 或以上，并关闭语言包下载窗口。')
    const text = await this.extractText(view, selection)
    const token = randomUUID()
    this.translationResults.set(view.id, { token, text, shown: false })
    return token
  }

  // 允许用户校正 OCR 后主动复制，保留换行、前后空白和当前截图；识别本身不入库。
  async copyExtractedText(view: BrowserWindow, value: unknown): Promise<void> {
    this.session(view)
    if (this.claimedId !== view.id || typeof value !== 'string' || value.trim().length === 0 || value.length > 20_000 || value.includes('\0')) throw new Error('提取的文字无效，请检查内容后重试。')
    await this.options.monitor.outputText(value, true)
  }

  // 表格只识别当前截图的冻结原图，结束会话后不回填迟到结果。
  async recognizeTable(view: BrowserWindow, selection: unknown): Promise<CaptureTable> {
    const capture = this.views.get(view.id)
    if (capture === undefined || this.claimedId !== view.id) throw new Error('截图会话已结束，请重新截图。')
    if (this.tableRequests.has(view.id)) throw new Error('正在识别表格，请稍候。')
    const rect = captureSumPixelRect(selection, capture.session, { width: capture.session.displayWidth, height: capture.session.displayHeight })
    this.tableRequests.add(view.id)
    try {
      if (this.ocr === null) {
        const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
        this.ocr = require(join(resources, 'bin/capture-ocr.node'))
      }
      const result = await this.ocr!.recognizeTable(capture.image.crop(rect).toPNG())
      if (view.isDestroyed() || this.views.get(view.id) !== capture) throw new Error('截图会话已结束，请重新截图。')
      return captureTable(result)
    } finally { this.tableRequests.delete(view.id) }
  }

  // 显式复制才写入剪贴板和历史，制表符保持 Excel 的行列结构。
  async copyTable(view: BrowserWindow, value: unknown): Promise<void> {
    this.session(view)
    if (this.claimedId !== view.id) throw new Error('截图会话已结束，请重新截图。')
    await this.options.monitor.outputText(tableClipboardText(value), true)
  }

  // 保存只接受单元格数据，路径由系统保存面板选择，不关闭当前截图或写入历史。
  async saveTable(view: BrowserWindow, value: unknown): Promise<boolean> {
    const capture = this.views.get(view.id)
    if (capture === undefined || this.claimedId !== view.id) throw new Error('截图会话已结束，请重新截图。')
    if (this.exporting) throw new Error('正在保存，请稍候。')
    const cells = validateTableCells(value)
    this.exporting = true
    try {
      const result = await dialog.showSaveDialog(view, {
        title: this.t('保存 Excel'), defaultPath: join(this.options.store.getSettings().screenshotDirectory, `Shitie-Table-${Date.now()}.xlsx`),
        filters: [{ name: 'Excel', extensions: ['xlsx'] }], properties: ['createDirectory', 'showOverwriteConfirmation']
      })
      if (result.canceled || result.filePath === undefined) return false
      if (view.isDestroyed() || this.views.get(view.id) !== capture) throw new Error('截图会话已结束，请重新截图。')
      const filePath = /\.xlsx$/i.test(result.filePath) ? result.filePath : `${result.filePath}.xlsx`
      const bytes = await createCaptureWorkbook(cells)
      await writeFile(filePath, bytes)
      return true
    } finally { this.exporting = false }
  }

  // 面板矩形限定在当前截图内容范围，不能让渲染进程指定其他窗口或屏幕位置。
  private translationBounds(view: BrowserWindow, value: unknown): Rectangle {
    const session = this.session(view)
    if (value === null || typeof value !== 'object') throw new Error('截图翻译内容无效。')
    const bounds = value as Rectangle
    if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) || bounds.x < 0 || bounds.y < 0 ||
        bounds.width < 80 || bounds.height < 40 || bounds.x + bounds.width > session.displayWidth + 1 ||
        bounds.y + bounds.height > session.displayHeight + 1) throw new Error('截图翻译内容无效。')
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
  }

  // 译文嵌入当前截图，不取消会话、不隐藏窗口，也不自动复制或入库。
  translateText(view: BrowserWindow, token: unknown, bounds: unknown): number {
    this.session(view)
    const result = this.translationResults.get(view.id)
    if (this.claimedId !== view.id || result === undefined || result.shown || typeof token !== 'string' || result.token !== token) throw new Error('截图翻译已失效，请重新识别。')
    const rectangle = this.translationBounds(view, bounds)
    if (this.options.translationAvailable?.() !== true || this.options.translateText === undefined) throw new Error('截图翻译暂不可用，请确认系统为 macOS 15 或以上，并关闭语言包下载窗口。')
    const height = this.options.translateText(view, result.text, rectangle)
    result.shown = true
    return height
  }

  // 仅在面板打开期间同步尺寸与关闭状态，原生语言选择和系统下载窗口保持原有行为。
  layoutTranslation(view: BrowserWindow, token: unknown, bounds: unknown): number {
    this.session(view)
    const result = this.translationResults.get(view.id)
    if (this.claimedId !== view.id || result === undefined || !result.shown || result.token !== token) return 0
    return this.options.layoutTranslation?.(view, this.translationBounds(view, bounds)) ?? 0
  }

  closeTranslation(view: BrowserWindow): void {
    this.session(view)
    if (this.claimedId !== view.id) return
    this.translationResults.delete(view.id)
    this.options.hideTranslation?.()
  }

  // 从已认领选区切换实时滚动采集，就绪前保留原冻结画面，失败仍可继续普通截图。
  async startScroll(view: BrowserWindow, selection: unknown): Promise<void> {
    const session = this.session(view)
    if (this.claimedId !== view.id || this.longCapture !== null || this.native === null) throw new Error('无法开始长截图，请重新尝试。')
    const rect = captureSumPixelRect(selection, session, { width: session.displayWidth, height: session.displayHeight })
    if (rect.width < 80 || rect.height < 100) throw new Error('长截图选区过小或过大，请重新选择。')
    const selected = selection as CaptureSelection
    const controller = new ScrollCaptureController({ store: this.options.store, monitor: this.options.monitor, loadPage: this.options.loadPage,
      prepareWindow: handle => this.native!.prepareCaptureWindow(handle), focusWindow: handle => this.native!.focusCaptureWindow(handle),
      onClose: () => { if (this.longCapture === controller) this.longCapture = null; if (this.warmupEnabled && !this.disposed) this.warmup() }
    }, { x: selected.x, y: selected.y, width: selected.width, height: selected.height })
    this.longCapture = controller
    try {
      const display = screen.getDisplayMatching(view.getBounds())
      await controller.start(display, rect, [...this.views.values(), ...this.standby.values()].map(value => value.window))
      this.cancel()
    } catch (error) { controller.close(); throw error }
  }

  async finish(view: BrowserWindow, value: unknown, output: unknown, selection: unknown): Promise<boolean> {
    const session = this.session(view)
    if (this.exporting) return false
    if (this.claimedId !== view.id) throw new Error('请在正在编辑的屏幕上操作。')
    if (output !== 'copy' && output !== 'save' && output !== 'pin') throw new Error('截图设置无效。')
    if (typeof value !== 'string' || !value.startsWith('data:image/png;base64,') || value.length > 180_000_000) throw new Error('截图图片无效。')
    if (selection === null || typeof selection !== 'object') throw new Error('截图设置无效。')
    const rect = selection as CaptureSelection
    if (![rect.x, rect.y, rect.width, rect.height].every(value => typeof value === 'number' && Number.isFinite(value)) ||
      rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0 ||
      rect.x + rect.width > session.displayWidth || rect.y + rect.height > session.displayHeight) throw new Error('截图设置无效。')
    const image = nativeImage.createFromDataURL(value)
    const size = image.getSize()
    if (image.isEmpty() || size.width > session.width || size.height > session.height) throw new Error('截图图片无效。')
    // 从截图窗口取得真实屏幕原点，不接受渲染进程传入任意桌面坐标。
    const display = view.getBounds()
    const pinBounds = {
      x: display.x + Math.round(rect.x), y: display.y + Math.round(rect.y),
      width: Math.max(1, Math.round(rect.x + rect.width) - Math.round(rect.x)),
      height: Math.max(1, Math.round(rect.y + rect.height) - Math.round(rect.y))
    }
    this.exporting = true
    try {
      if (output === 'save') {
        const saved = await this.saveImage(image, view)
        if (!saved) return false
      }
      const settings = this.options.store.getSettings()
      // 保存和贴图只输出图片，实际复制时才按历史开关记录。
      await this.options.monitor.outputScreenshot(image.toPNG(), size.width, size.height, output === 'copy', output === 'copy' && settings.screenshotToHistory)
      if (output === 'pin') await this.pinImage(image, pinBounds)
      // 贴图先在截图层下方完成绘制，再移除截图层，避免桌面先闪现一次。
      this.cancel()
      return true
    } finally { this.exporting = false }
  }

  async chooseDirectory(parent: BrowserWindow): Promise<string | null> {
    const result = await dialog.showOpenDialog(parent, {
      title: this.t('选择文件夹'), defaultPath: this.options.store.getSettings().screenshotDirectory,
      properties: ['openDirectory', 'createDirectory']
    })
    return result.canceled ? null : result.filePaths[0]
  }

  // 取色只写入颜色文本，不允许截图窗口访问其他剪贴板能力。
  async copyColor(view: BrowserWindow, value: unknown): Promise<void> {
    this.session(view)
    if (typeof value !== 'string' || !/^(?:#[\da-f]{6}|rgb\((?:\d{1,3}, ){2}\d{1,3}\))$/i.test(value)) throw new Error('颜色值无效。')
    if (value.startsWith('rgb') && value.match(/\d+/g)!.some(channel => Number(channel) > 255)) throw new Error('颜色值无效。')
    await this.options.monitor.outputColor(value, this.options.store.getSettings().screenshotToHistory)
    this.cancel()
  }

  private async saveImage(image: NativeImage, parent?: BrowserWindow): Promise<boolean> {
    const name = `Shitie-${new Date().toISOString().replace(/[:.]/g, '-')}.png`
    const options: SaveDialogOptions = {
      title: this.t('保存图片'), defaultPath: join(this.options.store.getSettings().screenshotDirectory, name),
      filters: [{ name: 'PNG', extensions: ['png'] }, { name: 'JPEG', extensions: ['jpg', 'jpeg'] }],
      properties: ['createDirectory', 'showOverwriteConfirmation']
    }
    // 贴图使用独立保存面板，避免 macOS 附着弹框展开或收起时移动贴图。
    if (parent !== undefined) { app.focus({ steal: true }); parent.focus() }
    const result = await (parent === undefined || this.isPin(parent) ? dialog.showSaveDialog(options) : dialog.showSaveDialog(parent, options))
    if (result.canceled || result.filePath === undefined || result.filePath.length === 0) return false
    const bytes = /^\.jpe?g$/i.test(extname(result.filePath)) ? image.toJPEG(92) : image.toPNG()
    await mkdir(dirname(result.filePath), { recursive: true })
    await writeFile(result.filePath, bytes)
    return true
  }

  async pinEntry(id: string): Promise<void> {
    const entry = this.options.store.get(id)
    if (entry.imageUrl === null) throw new Error('这条记录没有可贴出的图片。')
    await this.pinImage(nativeImage.createFromPath(this.options.store.imagePath(id)))
  }

  private async pinImage(image: NativeImage, sourceBounds?: Rectangle): Promise<void> {
    if (image.isEmpty()) throw new Error('截图图片无效。')
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    // 新截图的 100% 对应截图时的屏幕大小，避免 Retina 的实际像素放大显示。
    const originalSize = sourceBounds === undefined ? image.getSize() : { width: sourceBounds.width, height: sourceBounds.height }
    const zoom = sourceBounds === undefined ? Math.min(1, display.workArea.width * 0.7 / originalSize.width, display.workArea.height * 0.7 / originalSize.height) : 1
    const windowWidth = Math.max(1, Math.round(originalSize.width * zoom))
    const windowHeight = Math.max(1, Math.round(originalSize.height * zoom))
    const contentBounds = {
      width: windowWidth, height: windowHeight,
      x: sourceBounds === undefined ? Math.round(display.workArea.x + (display.workArea.width - windowWidth) / 2) : sourceBounds.x,
      y: sourceBounds === undefined ? Math.round(display.workArea.y + (display.workArea.height - windowHeight) / 2) : sourceBounds.y
    }
    const view = new BrowserWindow({
      ...this.pinWindowBounds(contentBounds),
      frame: false, transparent: true, resizable: false, minimizable: false, maximizable: false,
      fullscreenable: false, alwaysOnTop: true, skipTaskbar: true, type: 'panel', enableLargerThanScreen: true,
      roundedCorners: false, hasShadow: false,
      show: false, acceptFirstMouse: true, title: this.t('贴到桌面'),
      webPreferences: { preload: join(import.meta.dirname, '../preload/index.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false }
    })
    view.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    view.setBounds(this.pinWindowBounds(contentBounds))
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    view.webContents.on('will-navigate', event => event.preventDefault())
    view.webContents.on('context-menu', () => this.showPinMenu(view))
    // 透明阴影区域穿透鼠标，避免扩大后的窗口挡住周围应用。
    view.webContents.on('before-mouse-event', (_, mouse) => {
      const pin = this.pins.get(view.id)
      if (pin === undefined || pin.drag !== null || pin.saving) return
      if (mouse.type === 'mouseMove' || mouse.type === 'mouseEnter' || mouse.type === 'mouseLeave') {
        if (pin.zoomPreview !== null) { this.syncPinMouse(pin); return }
        const bounds = view.getBounds()
        const inside = mouse.type !== 'mouseLeave' && mouse.x >= PIN_SHADOW_PADDING && mouse.y >= PIN_SHADOW_PADDING && mouse.x < bounds.width - PIN_SHADOW_PADDING && mouse.y < bounds.height - PIN_SHADOW_PADDING
        this.setPinMouseIgnored(pin, !inside)
      }
    })
    view.on('close', event => { event.preventDefault(); this.closePin(view) })
    const pin: PinView = { ...createReadiness(), window: view, image, imageUrl: image.toDataURL(), originalSize, zoom, zoomCenter: null, zoomPreview: null, opacity: 1, shadow: true, saving: false, ignoringMouse: false, drag: null }
    this.pins.set(view.id, pin)
    view.once('closed', () => { pin.resolveReady(false); if (this.pins.delete(view.id)) this.schedulePinChange() })
    try {
      // 贴图与截图层一样禁用系统出场动画，避免原位显示时出现轻微缩放。
      this.native?.prepareCaptureWindow(view.getNativeWindowHandle())
      await this.options.loadPage(view, 'pin')
      await this.waitUntilReady([pin])
      view.showInactive()
      this.syncPinMouse(pin)
      this.options.onChange()
    }
    catch (error) { view.destroy(); throw error }
  }

  // 使用系统菜单，不在图像上覆盖悬停控件。
  private showPinMenu(view: BrowserWindow): void {
    const pin = this.pins.get(view.id)
    if (pin === undefined) return
    // 菜单打开时保留已准备好的画布，避免窗口收拢与菜单弹出同时发生。
    pin.drag = null
    const action = (callback: () => void | Promise<unknown>): (() => void) => () => {
      if (!this.isPin(view)) return
      void Promise.resolve().then(callback).catch(error => {
        dialog.showErrorBox(this.t('贴图操作失败'), translateError(this.options.store.getSettings().language, error instanceof Error ? error.message : String(error)))
      })
    }
    const zoomLevels = [0.25, 0.5, 0.75, 1, 1.5, 2]
    const opacityLevels = [1, 0.8, 0.6, 0.4, 0.2]
    const size = pin.image.getSize()
    const template: MenuItemConstructorOptions[] = [
      { label: this.t('复制图像'), click: action(() => this.options.monitor.outputScreenshot(pin.image.toPNG(), size.width, size.height, true, this.options.store.getSettings().screenshotToHistory)) },
      { label: this.t('图像另存为…'), enabled: !pin.saving, click: action(() => this.savePinnedImage(view)) },
      { type: 'separator' },
      { label: this.t('窗口阴影'), type: 'checkbox', checked: pin.shadow, click: item => this.updatePin(view, { shadow: item.checked }) },
      { type: 'separator' },
      { label: this.t('缩放'), submenu: [
        { label: this.t('放大'), click: () => this.updatePin(view, { zoom: Math.min(4, pin.zoom + 0.1) }) },
        { label: this.t('缩小'), click: () => this.updatePin(view, { zoom: Math.max(0.1, pin.zoom - 0.1) }) },
        { label: this.t('原始大小'), click: () => this.updatePin(view, { zoom: 1 }) },
        { type: 'separator' },
        ...zoomLevels.map(zoom => ({ label: `${zoom * 100}%`, type: 'checkbox' as const, checked: Math.abs(pin.zoom - zoom) < 0.001, click: () => this.updatePin(view, { zoom }) }))
      ] },
      { label: this.t('透明度'), submenu: opacityLevels.map(opacity => ({ label: `${opacity * 100}%`, type: 'checkbox' as const, checked: pin.opacity === opacity, click: () => this.updatePin(view, { opacity }) })) },
      { type: 'separator' },
      { label: this.t('恢复已关闭贴图'), enabled: this.hasClosedPins, click: () => this.restoreClosedPins() },
      { label: this.t('关闭'), click: () => this.closePin(view) },
      { label: this.t('销毁'), click: () => this.destroyPin(view) },
      { type: 'separator' },
      { label: `${size.width} × ${size.height}`, enabled: false }
    ]
    Menu.buildFromTemplate(template).popup({ window: view })
  }

  // 保存成功后销毁贴图；取消或写入失败时保留，方便继续操作或重试。
  private async savePinnedImage(view: BrowserWindow): Promise<void> {
    const pin = this.pins.get(view.id)
    if (pin === undefined || pin.saving) return
    pin.saving = true
    pin.drag = null
    this.setPinMouseIgnored(pin, false)
    // 保存期间让独立系统面板置前，贴图保持原位，取消后恢复置顶。
    view.setAlwaysOnTop(false)
    try {
      if (await this.saveImage(pin.image, view) && this.isPin(view)) this.destroyPin(view)
    } finally {
      pin.saving = false
      if (this.isPin(view) && !view.isDestroyed()) { view.setAlwaysOnTop(true); this.syncPinMouse(pin) }
    }
  }

  // 窗口外沿只容纳阴影，内容坐标不随留白改变。
  private pinWindowBounds(bounds: Rectangle): Rectangle {
    return { x: bounds.x - PIN_SHADOW_PADDING, y: bounds.y - PIN_SHADOW_PADDING, width: bounds.width + PIN_SHADOW_PADDING * 2, height: bounds.height + PIN_SHADOW_PADDING * 2 }
  }

  private pinContentBounds(view: BrowserWindow): Rectangle {
    const bounds = view.getBounds()
    return { x: bounds.x + PIN_SHADOW_PADDING, y: bounds.y + PIN_SHADOW_PADDING, width: bounds.width - PIN_SHADOW_PADDING * 2, height: bounds.height - PIN_SHADOW_PADDING * 2 }
  }

  private setPinMouseIgnored(pin: PinView, ignored: boolean): void {
    if (pin.ignoringMouse === ignored) return
    pin.ignoringMouse = ignored
    pin.window.setIgnoreMouseEvents(ignored, { forward: true })
  }

  private syncPinMouse(pin: PinView): void {
    const cursor = screen.getCursorScreenPoint()
    const bounds = pin.zoomPreview === null ? this.pinContentBounds(pin.window) : pin.zoomPreview.bounds
    this.setPinMouseIgnored(pin, cursor.x < bounds.x || cursor.x >= bounds.x + bounds.width || cursor.y < bounds.y || cursor.y >= bounds.y + bounds.height)
  }

  pinnedState(view: BrowserWindow): PinnedImageState {
    const pin = this.pins.get(view.id)
    if (pin === undefined) throw new Error('贴图状态无效。')
    return { imageUrl: pin.imageUrl, language: this.options.store.getSettings().language, zoom: pin.zoom, opacity: pin.opacity, shadow: pin.shadow }
  }

  updatePin(view: BrowserWindow, values: unknown, notifyZoom = true): number {
    const pin = this.pins.get(view.id)
    if (pin === undefined || values === null || typeof values !== 'object') throw new Error('贴图状态无效。')
    if (pin.saving || pin.drag !== null) return pin.zoom
    const { zoom, opacity, shadow } = values as { zoom?: unknown; opacity?: unknown; shadow?: unknown }
    if (zoom !== undefined && (typeof zoom !== 'number' || !Number.isFinite(zoom) || zoom < 0.1 || zoom > 4)) throw new Error('贴图状态无效。')
    if (opacity !== undefined && (typeof opacity !== 'number' || !Number.isFinite(opacity) || opacity < 0.2 || opacity > 1)) throw new Error('贴图状态无效。')
    if (shadow !== undefined && typeof shadow !== 'boolean') throw new Error('贴图状态无效。')
    if (typeof zoom === 'number' && pin.zoomPreview !== null) {
      // 菜单缩放复用当前画布，与滚轮保持相同的位置和命中范围。
      this.zoomPin(view, { phase: 'move', zoom })
    } else if (typeof zoom === 'number') {
      const { width, height } = pin.originalSize
      const bounds = this.pinContentBounds(view)
      if (pin.zoomCenter === null) pin.zoomCenter = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }
      // 贴图可覆盖菜单栏和 Dock 区域，缩放边界与截图使用完整屏幕保持一致。
      const area = screen.getDisplayNearestPoint({ x: Math.round(pin.zoomCenter.x), y: Math.round(pin.zoomCenter.y) }).bounds
      pin.zoom = Math.min(zoom, area.width / width, area.height / height)
      const nextWidth = Math.max(1, Math.round(width * pin.zoom))
      const nextHeight = Math.max(1, Math.round(height * pin.zoom))
      const nextBounds = this.pinWindowBounds({ width: nextWidth, height: nextHeight,
        x: Math.round(Math.max(area.x, Math.min(area.x + area.width - nextWidth, pin.zoomCenter.x - nextWidth / 2))),
        y: Math.round(Math.max(area.y, Math.min(area.y + area.height - nextHeight, pin.zoomCenter.y - nextHeight / 2))) })
      const currentBounds = view.getBounds()
      // 同一像素尺寸不重复调整窗口，并关闭原生尺寸动画，避免与逐帧缩放相互叠加。
      if (nextBounds.x !== currentBounds.x || nextBounds.y !== currentBounds.y || nextBounds.width !== currentBounds.width || nextBounds.height !== currentBounds.height) view.setBounds(nextBounds, false)
    }
    if (typeof opacity === 'number') { pin.opacity = opacity; view.setOpacity(opacity) }
    if (typeof shadow === 'boolean') pin.shadow = shadow
    if (pin.drag === null && !pin.saving) this.syncPinMouse(pin)
    // 滚轮缩放直接返回实际比例，不逐帧广播并重新编码整张图片。
    if (notifyZoom || opacity !== undefined || shadow !== undefined) view.webContents.send('history:changed')
    return pin.zoom
  }

  // 手势期间只调整图片图层与命中范围，原生窗口仅在开始和结束时改变尺寸。
  zoomPin(view: BrowserWindow, values: unknown): PinnedImageZoomState {
    const pin = this.pins.get(view.id)
    if (pin === undefined || values === null || typeof values !== 'object') throw new Error('贴图状态无效。')
    const { phase, zoom } = values as { phase: string; zoom: number }
    if (!['start', 'move', 'end'].includes(phase) || typeof zoom !== 'number' || !Number.isFinite(zoom) || zoom <= 0 || zoom > 4) throw new Error('贴图状态无效。')
    const bounds = pin.zoomPreview === null ? this.pinContentBounds(view) : pin.zoomPreview.bounds
    if (pin.zoomCenter === null) pin.zoomCenter = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }
    const center = pin.zoomCenter
    // 首次准备画布不能按工作区挤动图片，否则显示位置会与鼠标命中范围错开。
    const area = pin.zoomPreview?.area ?? screen.getDisplayNearestPoint({ x: Math.round(center.x), y: Math.round(center.y) }).bounds
    const maxZoom = Math.min(4, area.width / pin.originalSize.width, area.height / pin.originalSize.height)
    if (!pin.saving && pin.drag === null && (view.isVisible() || phase === 'start')) {
      if (phase === 'start' && pin.zoomPreview === null) {
        pin.zoomPreview = { area: { ...area }, bounds }
        view.setBounds(this.pinWindowBounds(area), false)
      } else if (phase === 'move' && pin.zoomPreview !== null) {
        pin.zoom = Math.max(Math.min(0.1, maxZoom), Math.min(maxZoom, zoom))
        const width = pin.originalSize.width * pin.zoom, height = pin.originalSize.height * pin.zoom
        pin.zoomPreview.bounds = { width, height,
          x: Math.max(area.x, Math.min(area.x + area.width - width, center.x - width / 2)),
          y: Math.max(area.y, Math.min(area.y + area.height - height, center.y - height / 2)) }
        this.syncPinMouse(pin)
      } else if (phase === 'end' && pin.zoomPreview !== null) {
        pin.zoomPreview = null
        this.updatePin(view, { zoom: Math.max(0.1, Math.min(4, zoom)) }, false)
      }
    }
    return { zoom: pin.zoom, maxZoom, originalWidth: pin.originalSize.width, originalHeight: pin.originalSize.height,
      center: { ...center }, area: { ...area }, windowBounds: view.getBounds() }
  }

  // IPC 只接受当前贴图的指针位置，不允许指定其他窗口或直接修改尺寸。
  dragPin(view: BrowserWindow, values: unknown): void {
    const pin = this.pins.get(view.id)
    if (pin === undefined || values === null || typeof values !== 'object') throw new Error('贴图状态无效。')
    const { phase, x, y, handle } = values as PinnedImageDrag
    if (!['start', 'move', 'end'].includes(phase) || ![x, y].every(value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1_000_000)) throw new Error('贴图状态无效。')
    if (handle !== undefined && !PIN_RESIZE_HANDLES.includes(handle)) throw new Error('贴图状态无效。')
    if (pin.saving || !view.isVisible()) { pin.drag = null; return }
    if (phase === 'start') {
      if (handle !== undefined && pin.zoomPreview !== null) this.zoomPin(view, { phase: 'end', zoom: pin.zoom })
      if (pin.zoomPreview === null) pin.zoomCenter = null
      pin.drag = { x, y, bounds: handle === undefined ? view.getBounds() : this.pinContentBounds(view), handle }
      this.setPinMouseIgnored(pin, false)
      return
    }
    if (pin.drag === null) return
    const origin = pin.drag
    if (origin.handle === undefined) {
      // 移动时只平移原生窗口，保持画布和图层尺寸，避免系统合成器重放旧尺寸的画面。
      const before = view.getBounds()
      const nextX = Math.round(origin.bounds.x + x - origin.x) || 0
      const nextY = Math.round(origin.bounds.y + y - origin.y) || 0
      if (nextX !== before.x || nextY !== before.y) {
        view.setPosition(nextX, nextY, false)
        const after = view.getBounds()
        const dx = after.x - before.x, dy = after.y - before.y
        if (pin.zoomPreview !== null) {
          pin.zoomPreview.area.x += dx; pin.zoomPreview.area.y += dy
          pin.zoomPreview.bounds.x += dx; pin.zoomPreview.bounds.y += dy
        }
        if (pin.zoomCenter !== null) { pin.zoomCenter.x += dx; pin.zoomCenter.y += dy }
      }
    } else {
      const resized = resizePinBounds(origin.bounds, pin.originalSize, origin.handle, x - origin.x, y - origin.y)
      pin.zoom = resized.zoom
      view.setBounds(this.pinWindowBounds(resized.bounds), false)
      if (phase === 'end') view.webContents.send('history:changed')
    }
    if (phase === 'end') { pin.drag = null; this.syncPinMouse(pin) }
  }

  // 窗口先移出画面，状态广播和菜单重建放到下一轮事件循环。
  private schedulePinChange(): void {
    if (this.disposed || this.pinChangeTimer !== null) return
    this.pinChangeTimer = globalThis.setTimeout(() => {
      this.pinChangeTimer = null
      this.options.onChange()
    }, 0)
    this.pinChangeTimer.unref()
  }

  // 关闭立即透明隐藏，可在菜单栏恢复原位置和透明度。
  closePin(view: BrowserWindow): void {
    const pin = this.pins.get(view.id)
    if (pin === undefined) throw new Error('贴图状态无效。')
    if (pin.zoomPreview !== null) this.zoomPin(view, { phase: 'end', zoom: pin.zoom })
    pin.drag = null
    view.setOpacity(0)
    view.hide()
    this.schedulePinChange()
  }

  // 销毁先隐藏并移除可恢复状态，下一轮再释放窗口和渲染资源。
  destroyPin(view: BrowserWindow): void {
    const pin = this.pins.get(view.id)
    if (pin === undefined) throw new Error('贴图状态无效。')
    pin.drag = null
    pin.resolveReady(false)
    view.setOpacity(0)
    view.hide()
    this.pins.delete(view.id)
    const timer = globalThis.setTimeout(() => {
      this.closing.delete(view.id)
      if (!view.isDestroyed()) view.destroy()
    }, 0)
    timer.unref()
    this.closing.set(view.id, { window: view, timer })
    this.schedulePinChange()
  }

  restoreClosedPins(): void {
    for (const pin of this.pins.values()) {
      if (!pin.window.isVisible()) { pin.window.setOpacity(pin.opacity); pin.window.showInactive(); this.syncPinMouse(pin) }
    }
    this.options.onChange()
  }

  notifyChange(): void { for (const view of this.pins.values()) view.window.webContents.send('history:changed') }

  dispose(): void {
    this.disposed = true
    this.longCapture?.close()
    if (this.warmupTimer !== null) globalThis.clearTimeout(this.warmupTimer)
    if (this.pinChangeTimer !== null) { globalThis.clearTimeout(this.pinChangeTimer); this.pinChangeTimer = null }
    this.cancel()
    for (const { window, timer } of this.closing.values()) {
      globalThis.clearTimeout(timer)
      if (!window.isDestroyed()) window.destroy()
    }
    this.closing.clear()
    for (const standby of this.standby.values()) standby.window.destroy()
    this.standby.clear()
    for (const pin of this.pins.values()) pin.window.destroy()
    this.pins.clear()
  }
}
