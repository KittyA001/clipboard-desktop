import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeImage, net, protocol, screen, shell, systemPreferences, Tray } from 'electron'
import { isAbsolute, join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import type { AppSettings, AppState, LoginItemState } from '../../shared/types'
import { translate, translateError, type MessageKey } from '../../shared/i18n'
import { ClipboardMonitor } from './clipboard'
import { HistoryStore } from './store'
import { PasteBridge, type PasteTarget } from './paste'
import { CaptureController } from './capture'
import { PermissionWindowReturn } from './permission-window-return'
import { TranslationController } from './translation'
import { readProcessedImage } from './image-processing'

// 所有窗口共享一个后台实例和一份本地数据库。
let window: BrowserWindow | null = null
let popup: BrowserWindow | null = null
let tray: Tray | null = null
let pasteBridge: PasteBridge
// 应用内输入框直接粘贴，外部应用继续通过原生桥接恢复焦点。
type PopupPasteTarget = { kind: 'manager'; view: BrowserWindow } | { kind: 'external'; application: PasteTarget }
let pasteTarget: PopupPasteTarget | null = null
let showingPopup = false
let pasting = false
let store: HistoryStore
let monitor: ClipboardMonitor
let capture: CaptureController
let permissionWindowReturn: PermissionWindowReturn
let translation: TranslationController
let recording: import('./recording').RecordingController
let openingRecording = false
let quitting = false
let registeredShortcut: string | null = null
type RecordingShortcut = 'recordingStartShortcut' | 'recordingStopShortcut'
const recordingShortcuts: Partial<Record<RecordingShortcut, string>> = {}
let interfaceReady = false
// 防止启动和应用激活同时触发重复授权弹框。
let promptingAccessibility = false
// 原生引导打开时，关闭操作只取消引导，不连带隐藏其父窗口。
let accessibilityPromptAbort: AbortController | null = null
// 每次运行只自动引导一次，截图返回主窗口时不重复打断用户。
let accessibilityPromptShown = false
const isDevelopment = !app.isPackaged

// 原生菜单和对话框与已保存的界面语言一致。
function t(message: MessageKey): string {
  return translate(store === undefined ? 'zh-CN' : store.getSettings().language, message)
}

function errorMessage(error: unknown): string {
  return translateError(store === undefined ? 'zh-CN' : store.getSettings().language, error instanceof Error ? error.message : String(error))
}

protocol.registerSchemesAsPrivileged([
  { scheme: 'shitie', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }
])

// 隔离开发数据与正式应用数据，避免开发测试修改日常历史。
app.setPath('userData', join(app.getPath('appData'), isDevelopment ? 'shitie-clipboard-dev' : '拾贴'))
if (process.env.SHITIE_DATA_DIR) app.setPath('userData', process.env.SHITIE_DATA_DIR)
app.setName('拾贴')

const hasLock = app.requestSingleInstanceLock()
if (!hasLock) app.quit()
else {
  // 重复打开应用只复用后台实例，管理界面由菜单栏显式打开。
  void app.whenReady().then(initialize).catch((error: unknown) => {
    dialog.showErrorBox(t('拾贴启动失败'), errorMessage(error))
    quitting = true
    app.quit()
  })
}

function getState(): AppState {
  return {
    entries: store.list(), settings: store.getSettings(), paused: monitor.paused,
    monitorError: monitor.error === null ? null : errorMessage(monitor.error), platform: process.platform, accessibilityGranted: pasteBridge.isTrusted(),
    loginItem: getLoginItemState(), screenCaptureGranted: capture.screenCaptureGranted()
  }
}

// 只允许正式 macOS 应用注册登录项，避免开发环境注册 Electron。
function getLoginItemState(): LoginItemState {
  if (process.platform !== 'darwin' || isDevelopment) {
    return { supported: false, openAtLogin: false, requiresApproval: false }
  }
  const settings = app.getLoginItemSettings()
  return {
    supported: true,
    openAtLogin: settings.openAtLogin,
    requiresApproval: settings.status === 'requires-approval'
  }
}

// 正式版首次运行默认注册登录项，后续尊重应用内和系统设置中的关闭操作。
function initializeLoginItem(): void {
  if (process.platform !== 'darwin' || isDevelopment || store.isLoginItemInitialized()) return
  const current = getLoginItemState()
  store.markLoginItemInitialized()
  if (current.openAtLogin || current.requiresApproval) return
  try {
    app.setLoginItemSettings({ openAtLogin: true })
  } catch (error) {
    // 系统拒绝时继续启动，偏好设置保留真实状态并允许手动重试。
    console.error('默认开机启动设置失败：', error)
  }
}

// 修改后读回系统状态，系统尚未批准时不显示为已开启。
function setOpenAtLogin(enabled: unknown): void {
  if (typeof enabled !== 'boolean') throw new Error('开机启动状态无效。')
  if (!getLoginItemState().supported) throw new Error('请在打包后的拾贴应用中设置开机启动。')
  try {
    app.setLoginItemSettings({ openAtLogin: enabled })
  } finally {
    notifyChange()
  }
  const current = getLoginItemState()
  if (current.openAtLogin !== enabled && !(enabled && current.requiresApproval)) {
    throw new Error('开机启动设置未生效，请在系统设置的“通用 → 登录项与扩展”中检查拾贴。')
  }
}

function notifyChange(): void {
  for (const view of [window, popup]) {
    if (view !== null && !view.isDestroyed()) view.webContents.send('history:changed')
  }
  updateTrayMenu()
  capture?.notifyChange()
}

// 快捷键修改先尝试注册新值，失败时继续保留原快捷键。
function registerShortcut(shortcut: string): void {
  if (shortcut === registeredShortcut) return
  let registered = false
  try {
    registered = globalShortcut.register(shortcut, () => { void togglePopup().catch(showPopupError) })
  } catch {
    throw new Error('快捷键格式不正确，请使用录制按钮重新设置。')
  }
  if (!registered) throw new Error('这个快捷键已被系统或其他应用占用，请换一个组合。')
  if (registeredShortcut !== null) globalShortcut.unregister(registeredShortcut)
  registeredShortcut = shortcut
}

function showWindow(checkAccessibility = true): void {
  if (quitting || !interfaceReady || window === null || window.isDestroyed()) return
  translation?.hide()
  if (!window.isVisible()) {
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    const [width, height] = window.getSize()
    window.setPosition(
      Math.round(display.workArea.x + (display.workArea.width - width) / 2),
      Math.round(display.workArea.y + (display.workArea.height - height) / 2)
    )
  }
  app.focus({ steal: true })
  window.show()
  window.focus()
  if (store.isFirstLaunchPending()) store.markFirstLaunchCompleted()
  window.webContents.send('window:shown')
  if (checkAccessibility) void promptAccessibility().catch((error: unknown) => console.error('显示授权引导失败：', error))
}

// 关闭管理界面后继续保留菜单栏和后台记录。
function hideManager(): void {
  if (accessibilityPromptAbort !== null) { accessibilityPromptAbort.abort(); return }
  permissionWindowReturn?.cancel()
  window?.hide()
  app.dock?.hide()
}

// 打开管理界面时提前说明权限用途，用户可授权或稍后继续使用。
async function promptAccessibility(): Promise<void> {
  if (process.platform !== 'darwin' || promptingAccessibility || accessibilityPromptShown || pasteBridge.isTrusted() || window === null) return
  promptingAccessibility = true
  accessibilityPromptShown = true
  const controller = new AbortController()
  accessibilityPromptAbort = controller
  try {
    const { response } = await dialog.showMessageBox(window, {
      type: 'info', title: t('开启辅助功能'), message: t('允许拾贴直接粘贴'),
      detail: t('拾贴需要辅助功能权限，才能将你选择的历史记录直接粘贴到原应用。截图及截图翻译使用独立的屏幕录制权限。\n\n点击“去授权”后，在“系统设置 → 隐私与安全性 → 辅助功能”中开启“拾贴”。如果列表中没有拾贴，点击“+”添加当前项目文件夹中的“拾贴.app”。\n\n如果开关已打开但仍提示未授权，请移除列表中的旧条目，重新添加当前使用的“拾贴.app”，然后退出并重新打开拾贴。\n\n选择“稍后”仍可记录和复制历史，也不会影响已授权的截图功能。'),
      buttons: [t('去授权'), t('稍后')], defaultId: 0, cancelId: 1, noLink: true, signal: controller.signal
    })
    if (response === 0 && !quitting) await openAccessibilitySettings()
  } finally {
    accessibilityPromptAbort = null
    promptingAccessibility = false
  }
}

// 启动引导、设置页和浮窗共用同一系统授权入口。
async function openAccessibilitySettings(): Promise<void> {
  hidePopup()
  const cancelReturn = permissionWindowReturn.track(window)
  try {
    systemPreferences.isTrustedAccessibilityClient(true)
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility')
  } catch (error) { cancelReturn(); throw error }
}

// 快捷键只显示小面板，先记录原应用，再让面板接收键盘输入。
async function togglePopup(): Promise<void> {
  if (pasting || showingPopup || popup === null || capture?.active) return
  if (popup.isVisible()) { hidePopup(true); return }
  translation?.hide()
  showingPopup = true
  try {
    if (window?.isFocused()) pasteTarget = { kind: 'manager', view: window }
    else {
      const application = await pasteBridge.getTarget()
      pasteTarget = application.pid === process.pid ? null : { kind: 'external', application }
    }
    positionPopup()
    if (window?.isVisible() !== true) hideManager()
    popup.show()
    popup.focus()
    popup.webContents.send('window:shown')
  } finally {
    showingPopup = false
  }
}

function positionPopup(): void {
  if (popup === null) return
  const point = (pasteTarget?.kind === 'external' ? pasteTarget.application.anchor : undefined) ?? screen.getCursorScreenPoint()
  const { workArea } = screen.getDisplayNearestPoint(point)
  const [width, height] = popup.getSize()
  const x = Math.min(Math.max(workArea.x + 8, point.x + 8), workArea.x + workArea.width - width - 8)
  let y = point.y + 10
  if (y + height > workArea.y + workArea.height - 8) y = point.y - height - 10
  popup.setPosition(Math.round(x), Math.round(Math.max(workArea.y + 8, y)))
}

function hidePopup(restore = false): void {
  const target = pasteTarget
  popup?.hide()
  pasteTarget = null
  if (restore && target !== null) {
    if (target.kind === 'manager') {
      if (!target.view.isDestroyed() && target.view.isVisible()) target.view.focus()
    } else void pasteBridge.restore(target.application).catch(console.error)
  }
}

function showPopupError(error: unknown): void {
  console.error('打开粘贴浮窗失败：', error)
  dialog.showErrorBox(t('无法打开粘贴浮窗'), errorMessage(error))
}

// 临时注销快捷键，防止原生粘贴事件再次触发浮窗。
async function pasteEntry(id: string): Promise<void> {
  if (pasting) return
  const target = pasteTarget
  if (target === null) throw new Error('请回到要粘贴的输入框，按快捷键重新打开浮窗。')
  if (target.kind === 'external' && !pasteBridge.isTrusted()) {
    notifyChange()
    throw new Error('请先点击“开启直接粘贴”，在系统设置的辅助功能中允许拾贴。')
  }
  if (target.kind === 'manager' && (target.view.isDestroyed() || !target.view.isVisible())) throw new Error('请回到要粘贴的输入框，按快捷键重新打开浮窗。')
  const shortcut = target.kind === 'external' ? registeredShortcut : null
  pasting = true
  try {
    await monitor.copy(id)
    popup?.hide()
    if (shortcut !== null) { globalShortcut.unregister(shortcut); registeredShortcut = null }
    if (target.kind === 'manager') {
      target.view.focus()
      target.view.webContents.paste()
    } else await pasteBridge.paste(target.application)
    pasteTarget = null
  } catch (error) {
    pasteTarget = target
    popup?.show()
    popup?.focus()
    throw error
  } finally {
    pasting = false
    if (shortcut !== null && !quitting) registerShortcut(shortcut)
    updateTrayMenu()
  }
}

// 录屏窗口按需加载，与剪贴板和截图编辑窗口隔离。
async function openRecording(start = false): Promise<void> {
  if (openingRecording || quitting) return
  openingRecording = true
  try {
    if (recording === undefined) {
      const { RecordingController } = await import('./recording')
      recording = new RecordingController({
        preload: join(import.meta.dirname, '../preload/index.cjs'),
        page: join(import.meta.dirname, '../renderer/index.html'),
        language: () => store.getSettings().language,
        granted: () => capture.screenCaptureGranted(),
        permissions: () => capture.openPermissions(),
        getDirectory: () => store.getRecordingDirectory(),
        setDirectory: directory => store.setRecordingDirectory(directory),
        onChange: updateTrayMenu
      })
    }
    await recording.open(start)
  } catch (error) { dialog.showErrorBox(t('屏幕录制'), errorMessage(error)) }
  finally { openingRecording = false }
}

// 录屏入口和停止分别注册，停止快捷键只作用于录制窗口。
function registerRecordingShortcut(key: RecordingShortcut, value: string): void {
  if (recordingShortcuts[key] === value) return
  let registered = false
  try {
    registered = globalShortcut.register(value, key === 'recordingStartShortcut'
      ? () => { void openRecording(true) }
      : () => recording?.stop())
  } catch { throw new Error('快捷键格式不正确，请使用录制按钮重新设置。') }
  if (!registered) throw new Error('这个快捷键已被系统或其他应用占用，请换一个组合。')
  unregisterRecordingShortcut(key)
  recordingShortcuts[key] = value
}

function unregisterRecordingShortcut(key: RecordingShortcut): void {
  const previous = recordingShortcuts[key]
  if (previous !== undefined) globalShortcut.unregister(previous)
  delete recordingShortcuts[key]
}

// 比较实际修饰键组合，兼容历史保存的修饰键顺序和平台别名。
function shortcutIdentity(value: string): string {
  const keys = value.replace('CommandOrControl', process.platform === 'darwin' ? 'Command' : 'Control').split('+')
  const key = keys.pop()
  return [...new Set(keys)].sort().concat(key!).join('+')
}

function updateTrayMenu(): void {
  if (tray === null || monitor === undefined) return
  tray.setToolTip(t(monitor.paused ? '拾贴 · 已暂停记录' : '拾贴 · 正在记录剪贴板'))
  tray.setContextMenu(Menu.buildFromTemplate([
    recording?.active
      ? { label: t('停止录屏'), click: () => recording.stop() }
      : { label: t('录屏…'), click: () => { void openRecording() } },
    { label: t('截图…'), click: () => { void capture.start().catch(showPopupError) } },
    { label: t('粘贴历史…'), click: () => { void togglePopup().catch(showPopupError) } },
    { label: t('管理历史…'), click: () => showWindow() },
    { label: t('恢复已关闭贴图'), enabled: capture.hasClosedPins, click: () => capture.restoreClosedPins() },
    { type: 'separator' },
    { label: t('暂停记录'), type: 'checkbox', checked: monitor.paused, click: (item) => monitor.setPaused(item.checked) },
    { label: t('偏好设置…'), click: () => {
      showWindow()
      window?.webContents.send('settings:open')
    } },
    { type: 'separator' },
    { label: t('退出拾贴'), accelerator: 'CommandOrControl+Q', click: () => app.quit() }
  ]))
}

// 保存语言时重建原生菜单，菜单角色与快捷键保持原有行为。
function updateApplicationMenu(): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: t('拾贴'), submenu: [
      { label: t('关于拾贴'), role: 'about' }, { type: 'separator' },
      { label: t('偏好设置…'), accelerator: 'CommandOrControl+,', click: () => {
        showWindow(); window?.webContents.send('settings:open')
      } },
      { type: 'separator' }, { label: t('隐藏拾贴'), role: 'hide' }, { label: t('隐藏其他'), role: 'hideOthers' }, { label: t('全部显示'), role: 'unhide' },
      { type: 'separator' }, { label: t('退出拾贴'), role: 'quit' }
    ] },
    { label: t('编辑'), submenu: [
      { label: t('撤销'), role: 'undo' }, { label: t('重做'), role: 'redo' }, { type: 'separator' },
      { label: t('剪切'), role: 'cut' }, { label: t('复制'), role: 'copy' }, { label: t('粘贴'), role: 'paste' },
      { type: 'separator' }, { label: t('全选'), role: 'selectAll' }
    ] },
    { label: t('窗口'), submenu: [
      { id: 'take-screenshot', label: t('截图…'), click: () => { void capture.start().catch(showPopupError) } },
      { id: 'paste-history', label: t('粘贴历史…'), click: () => { void togglePopup().catch(showPopupError) } },
      { label: t('恢复已关闭贴图'), enabled: capture.hasClosedPins, click: () => capture.restoreClosedPins() },
      { type: 'separator' }, { label: t('最小化'), role: 'minimize' }, { label: t('关闭窗口'), role: 'close' }
    ] }
  ]))
}

async function initialize(): Promise<void> {
  // 固定为菜单栏应用，显式打开窗口时也不显示 Dock 图标。
  if (process.platform === 'darwin') app.setActivationPolicy('accessory')
  const launchedAtLogin = process.platform === 'darwin' && !isDevelopment && app.getLoginItemSettings().wasOpenedAtLogin
  store = await HistoryStore.open(app.getPath('userData'), join(app.getPath('pictures'), '拾贴截图'))
  const showOnFirstLaunch = !launchedAtLogin && store.isFirstLaunchPending()
  initializeLoginItem()
  const resources = isDevelopment ? join(app.getAppPath(), 'resources') : process.resourcesPath
  monitor = new ClipboardMonitor(store, notifyChange, join(resources, 'bin', 'clipboard-watcher'), join(resources, 'bin', 'clipboard-bridge.node'))
  pasteBridge = new PasteBridge(join(resources, 'bin', 'paste-bridge.node'))
  translation = new TranslationController(join(resources, 'bin', 'translation-bridge.node'))
  permissionWindowReturn = new PermissionWindowReturn({
    readState: view => pasteBridge.systemSettingsWindowState(view.getNativeWindowHandle()),
    observe: (view, onChange) => pasteBridge.observeSystemSettingsWindow(view.getNativeWindowHandle(), onChange),
    keepBelowSettings: view => pasteBridge.keepBelowSystemSettings(view.getNativeWindowHandle()),
    // 实际截图在 beforeCapture 中取消观察；等待截图授权时仍可返回原窗口。
    canReturn: () => !quitting,
    // 恢复原窗口与键盘焦点，不重新打开页面或重置偏好设置草稿。
    bringToFront: view => { app.focus({ steal: true }); view.focus() }
  })
  capture = new CaptureController({
    store, monitor,
    translationAvailable: () => translation.available(),
    translateText: (view, text, bounds) => translation.showText(view, text, bounds),
    layoutTranslation: (view, bounds) => translation.layout(view, bounds),
    hideTranslation: () => translation.hide(),
    beforePermissions: () => permissionWindowReturn.track(window),
    loadPage: async (view, hash) => {
      if (process.env.ELECTRON_RENDERER_URL) await view.loadURL(`${process.env.ELECTRON_RENDERER_URL}#${hash}`)
      else await view.loadFile(join(import.meta.dirname, '../renderer/index.html'), { hash })
    },
    beforeCapture: () => {
      permissionWindowReturn.cancel()
      const hidden = popup?.isVisible() === true
      // 主界面保持原位可见，截图层直接覆盖；只收起临时粘贴浮窗。
      hidePopup()
      return { hidden, restore: () => {} }
    },
    onChange: () => { notifyChange(); updateApplicationMenu() }
  })
  app.dock?.hide()

  // 历史图片按记录 ID 读取，截图原图只在活动会话内提供，均不接受任意本地路径。
  protocol.handle('shitie', async (request) => {
    try {
      const url = new URL(request.url)
      if (request.method !== 'GET') return new Response(null, { status: 404 })
      // 截图原图通过会话地址直接读取无损像素，避免启动时压缩并经 IPC 传递大字符串。
      if (url.hostname === 'capture') {
        const path = /^\/([a-f0-9-]{36})\/(\d+)\.bmp$/.exec(url.pathname)
        const bytes = path === null ? null : capture.imageData(path[1], Number(path[2]))
        return bytes === null ? new Response(null, { status: 404 }) : new Response(bytes, {
          headers: { 'Content-Type': 'image/bmp', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' }
        })
      }
      if (url.hostname === 'scroll') {
        const path = /^\/([a-f0-9-]{36})\.bmp$/.exec(url.pathname)
        const bytes = path === null || capture.scrollCapture === null ? null : capture.scrollCapture.imageData(path[1])
        return bytes === null ? new Response(null, { status: 404 }) : new Response(bytes, {
          headers: { 'Content-Type': 'image/bmp', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' }
        })
      }
      if (url.hostname !== 'image') return new Response(null, { status: 404 })
      const id = url.pathname.slice(1)
      if (!/^[a-f0-9-]{36}$/.test(id)) return new Response(null, { status: 404 })
      const response = await net.fetch(pathToFileURL(store.imagePath(id)).toString())
      const headers = new Headers(response.headers)
      headers.set('Access-Control-Allow-Origin', '*')
      return new Response(response.body, { status: response.status, headers })
    } catch {
      return new Response(null, { status: 404 })
    }
  })

  window = new BrowserWindow({
    width: 1080, height: 750, minWidth: 900, minHeight: 620,
    title: t('拾贴 · 剪贴板历史'), backgroundColor: '#f8f9fb',
    titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 22, y: 14 },
    show: false, skipTaskbar: true,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      nodeIntegration: false, contextIsolation: true, sandbox: true
    }
  })
  popup = new BrowserWindow({
    width: 370, height: 430, resizable: false, minimizable: false, maximizable: false,
    frame: false, roundedCorners: true, alwaysOnTop: true, skipTaskbar: true,
    acceptFirstMouse: true,
    type: 'panel', show: false, backgroundColor: '#fbfcfd', title: t('拾贴 · 快速粘贴'),
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      nodeIntegration: false, contextIsolation: true, sandbox: true
    }
  })
  popup.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  popup.on('blur', () => { if (!pasting) hidePopup() })
  popup.on('close', (event) => {
    if (!quitting) { event.preventDefault(); hidePopup() }
  })
  for (const view of [window, popup]) {
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    view.webContents.on('will-navigate', (event) => event.preventDefault())
  }
  window.on('close', (event) => {
    if (!quitting) { event.preventDefault(); hideManager() }
  })
  window.on('minimize', () => permissionWindowReturn.cancel())
  // 从系统设置返回时刷新权限状态，无需重启应用。
  window.on('focus', () => window?.webContents.send('history:changed'))

  // 主进程校验参数，系统功能仅向自己的隔离页面开放。
  const handle = (channel: string, action: (sender: BrowserWindow, ...args: unknown[]) => unknown): void => {
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      const sender = [window, popup, ...capture.windows].find((view) => view?.webContents === event.sender)
      if (!sender || event.senderFrame !== event.sender.mainFrame) {
        throw new Error('不允许的应用请求。')
      }
      try {
        // 截图和贴图窗口只能调用自己的专用接口。
        if (capture.isCapture(sender) && !['capture:session', 'capture:ready', 'capture:claim', 'capture:text-input', 'capture:finish', 'capture:cancel', 'capture:color', 'capture:sum-recognize', 'capture:sum-copy', 'capture:text-recognize', 'capture:text-extract', 'capture:text-copy', 'capture:text-translate', 'capture:text-layout', 'capture:text-close', 'capture:table-recognize', 'capture:table-copy', 'capture:table-save', 'capture:scroll-start'].includes(channel)) throw new Error('不允许的应用请求。')
        if (capture.isPin(sender) && !['pin:state', 'pin:ready', 'pin:update', 'pin:zoom', 'pin:drag', 'pin:close'].includes(channel)) throw new Error('不允许的应用请求。')
        if (capture.isScroll(sender) && !['scroll:state', 'scroll:ready', 'scroll:finish', 'scroll:output', 'scroll:cancel'].includes(channel)) throw new Error('不允许的应用请求。')
        return await action(sender, ...args)
      } catch (error) {
        throw new Error(errorMessage(error))
      }
    })
  }
  const requireId = (value: unknown): string => {
    if (typeof value !== 'string' || !/^[a-f0-9-]{36}$/.test(value)) throw new Error('记录编号无效。')
    return value
  }
  handle('history:state', getState)
  handle('history:copy', async (_, id) => {
    await monitor.copy(requireId(id))
    hideManager()
  })
  handle('history:pin', (_, id) => { store.togglePin(requireId(id)); notifyChange() })
  handle('history:delete', (_, id) => monitor.deleteEntry(requireId(id)))
  handle('history:clear', () => monitor.clearHistory())
  handle('settings:update', (_, value) => {
    if (value === null || typeof value !== 'object') throw new Error('设置数据无效。')
    const settings = value as AppSettings
    const shortcuts = [
      { key: 'shortcut', bind: registerShortcut, release: () => {
        if (registeredShortcut !== null) globalShortcut.unregister(registeredShortcut)
        registeredShortcut = null
      } },
      { key: 'screenshotShortcut', bind: (value: string) => capture.registerShortcut(value), release: () => capture.unregisterShortcut() },
      { key: 'recordingStartShortcut', bind: (value: string) => registerRecordingShortcut('recordingStartShortcut', value), release: () => unregisterRecordingShortcut('recordingStartShortcut') },
      { key: 'recordingStopShortcut', bind: (value: string) => registerRecordingShortcut('recordingStopShortcut', value), release: () => unregisterRecordingShortcut('recordingStopShortcut') }
    ] as const
    const values = shortcuts.map(({ key }) => settings[key])
    if (values.some(value => typeof value !== 'string' || value.length > 100 || !/^(?:(?:Command|Control|Alt|Shift|CommandOrControl)\+)+[A-Z0-9]$/.test(value))) {
      throw new Error('快捷键需要包含修饰键和一个字母或数字。')
    }
    if (new Set(values.map(shortcutIdentity)).size !== values.length) throw new Error('粘贴、截图和录屏快捷键不能相同。')
    if (typeof settings.screenshotDirectory !== 'string' || !isAbsolute(settings.screenshotDirectory)) throw new Error('截图目录需要是绝对路径。')
    const previous = store.getSettings()
    const changed = shortcuts.filter(({ key }) => settings[key] !== previous[key])
    if (pasting && changed.some(({ key }) => key === 'shortcut')) throw new Error('正在粘贴，请稍后再试。')
    // 先释放变更的组合，允许交换两个快捷键。注册或保存失败则恢复旧组合。
    for (const shortcut of changed) shortcut.release()
    try {
      for (const { key, bind } of changed) bind(settings[key])
      store.updateSettings({ shortcut: settings.shortcut, historyLimit: settings.historyLimit, language: settings.language,
        screenshotShortcut: settings.screenshotShortcut, screenshotDirectory: settings.screenshotDirectory, screenshotToHistory: settings.screenshotToHistory,
        recordingStartShortcut: settings.recordingStartShortcut, recordingStopShortcut: settings.recordingStopShortcut })
    } catch (error) {
      for (const shortcut of changed) shortcut.release()
      for (const { key, bind } of changed) {
        try { bind(previous[key]) } catch (restoreError) { console.error('恢复快捷键失败：', restoreError) }
      }
      throw error
    }
    updateApplicationMenu()
    translation.setLanguage(store.getSettings().language)
    window?.setTitle(t('拾贴 · 剪贴板历史'))
    popup?.setTitle(t('拾贴 · 快速粘贴'))
    notifyChange()
  })
  handle('settings:open-at-login', (_, value) => setOpenAtLogin(value))
  handle('settings:login-items', () => shell.openExternal('x-apple.systempreferences:com.apple.LoginItems-Settings.extension'))
  handle('monitor:pause', (_, value) => {
    if (typeof value !== 'boolean') throw new Error('暂停状态无效。')
    monitor.setPaused(value)
  })
  handle('history:paste', (sender, id) => {
    if (sender !== popup) throw new Error('请从快速粘贴面板选择记录。')
    return pasteEntry(requireId(id))
  })
  handle('window:hide', (sender) => {
    if (sender === popup) hidePopup(true)
    else hideManager()
  })
  handle('window:manager', () => { hidePopup(); showWindow() })
  handle('permissions:accessibility', openAccessibilitySettings)
  handle('settings:open-data', async () => {
    const error = await shell.openPath(store.directory)
    if (error.length > 0) throw new Error(error)
  })
  // 图片工具只在管理界面处理用户主动导入或选中的图片，保存不写入历史。
  handle('image:save', async (sender, request) => {
    if (sender !== window) throw new Error('不允许的应用请求。')
    const image = readProcessedImage(request)
    const result = await dialog.showSaveDialog(sender, {
      title: t('保存处理后的图片'), defaultPath: join(store.getSettings().screenshotDirectory, image.name),
      filters: [{ name: image.format === 'jpeg' ? 'JPEG' : 'PNG', extensions: image.format === 'jpeg' ? ['jpg', 'jpeg'] : ['png'] }],
      properties: ['createDirectory', 'showOverwriteConfirmation']
    })
    if (result.canceled || result.filePath === undefined) return false
    await writeFile(result.filePath, image.bytes)
    return true
  })
  handle('image:copy', async (sender, request) => {
    if (sender !== window) throw new Error('不允许的应用请求。')
    const image = readProcessedImage(request)
    if (image.format !== 'png') throw new Error('图片处理结果无效。')
    await monitor.outputScreenshot(image.bytes, image.width, image.height, true, true)
  })
  handle('capture:start', () => capture.start())
  handle('capture:permissions', () => capture.openPermissions())
  handle('capture:directory', sender => capture.chooseDirectory(sender))
  handle('capture:session', sender => capture.getSession(sender))
  handle('capture:ready', (sender, loaded) => capture.markReady(sender, loaded))
  handle('capture:claim', sender => capture.claim(sender))
  handle('capture:text-input', (sender, active) => capture.setTextInput(sender, active))
  handle('capture:sum-recognize', (sender, selection) => capture.recognizeNumbers(sender, selection))
  handle('capture:sum-copy', (sender, value) => capture.copyTotal(sender, value))
  handle('capture:text-recognize', (sender, selection) => capture.recognizeText(sender, selection))
  handle('capture:text-extract', (sender, selection) => capture.extractText(sender, selection))
  handle('capture:text-copy', (sender, value) => capture.copyExtractedText(sender, value))
  handle('capture:table-recognize', (sender, selection) => capture.recognizeTable(sender, selection))
  handle('capture:table-copy', (sender, cells) => capture.copyTable(sender, cells))
  handle('capture:table-save', (sender, cells) => capture.saveTable(sender, cells))
  handle('capture:scroll-start', (sender, selection) => capture.startScroll(sender, selection))
  // 每次操作仍由长截图控制器核对调用窗口，其他窗口不能读取或输出长图。
  handle('scroll:state', sender => { if (capture.scrollCapture === null) throw new Error('长截图会话已结束，请重新截图。'); return capture.scrollCapture.state(sender) })
  handle('scroll:ready', sender => { if (capture.scrollCapture === null) throw new Error('长截图会话已结束，请重新截图。'); capture.scrollCapture.ready(sender) })
  handle('scroll:finish', sender => { if (capture.scrollCapture === null) throw new Error('长截图会话已结束，请重新截图。'); return capture.scrollCapture.finish(sender) })
  handle('scroll:output', (sender, output, crop) => { if (capture.scrollCapture === null) throw new Error('长截图会话已结束，请重新截图。'); return capture.scrollCapture.output(sender, output, crop) })
  handle('scroll:cancel', sender => { if (capture.scrollCapture === null) throw new Error('长截图会话已结束，请重新截图。'); capture.scrollCapture.state(sender); capture.scrollCapture.close() })
  handle('capture:text-translate', (sender, token, bounds) => capture.translateText(sender, token, bounds))
  handle('capture:text-layout', (sender, token, bounds) => capture.layoutTranslation(sender, token, bounds))
  handle('capture:text-close', sender => capture.closeTranslation(sender))
  handle('capture:finish', (sender, value, output, selection) => capture.finish(sender, value, output, selection))
  handle('capture:color', (sender, value) => capture.copyColor(sender, value))
  handle('capture:cancel', sender => { capture.session(sender); capture.cancel() })
  handle('capture:pin-entry', (_, id) => capture.pinEntry(requireId(id)))
  handle('pin:state', sender => capture.pinnedState(sender))
  handle('pin:ready', (sender, loaded) => capture.markReady(sender, loaded))
  handle('pin:update', (sender, values) => capture.updatePin(sender, values, false))
  handle('pin:zoom', (sender, values) => capture.zoomPin(sender, values))
  handle('pin:drag', (sender, values) => capture.dragPin(sender, values))
  handle('pin:close', sender => capture.closePin(sender))

  const trayImage = nativeImage.createFromPath(join(app.getAppPath(), 'resources/trayTemplate.png'))
  trayImage.setTemplateImage(true)
  tray = new Tray(trayImage)
  updateTrayMenu()

  updateApplicationMenu()

  if (process.env.ELECTRON_RENDERER_URL) {
    await window.loadURL(process.env.ELECTRON_RENDERER_URL)
    await popup.loadURL(`${process.env.ELECTRON_RENDERER_URL}#popup`)
  } else {
    const page = join(import.meta.dirname, '../renderer/index.html')
    await window.loadFile(page)
    await popup.loadFile(page, { hash: 'popup' })
  }
  // 仅新安装的首次手动启动展示主界面，其他启动保持后台常驻。
  interfaceReady = true
  if (showOnFirstLaunch) showWindow()
  try {
    registerShortcut(store.getSettings().shortcut)
  } catch (error) {
    if (!showOnFirstLaunch) {
      console.error('快捷键暂时无法注册：', error)
    } else {
      await dialog.showMessageBox(window, {
        type: 'warning', message: t('快捷键暂时无法注册'),
        detail: `${errorMessage(error)}\n${t('你仍然可以从菜单栏打开拾贴，并在设置中修改快捷键。')}`
      })
    }
  }
  updateTrayMenu()
  try { capture.registerShortcut(store.getSettings().screenshotShortcut) }
  catch (error) { console.error('截图快捷键暂时无法注册：', error) }
  for (const key of ['recordingStartShortcut', 'recordingStopShortcut'] as const) {
    try { registerRecordingShortcut(key, store.getSettings()[key]) }
    catch (error) { console.error('录屏快捷键暂时无法注册：', error) }
  }
  monitor.start()
  capture.warmup()
  if (!translation.start(store.getSettings().language)) console.info('系统截图翻译需要 macOS 15 或以上版本。')
}

// 系统激活、重复启动和截图焦点切换均不自动恢复管理界面。
app.on('window-all-closed', () => { /* 关闭面板后保留菜单栏和后台记录。 */ })
// 保留系统原始退出请求，让权限页的“退出并重新打开”能继续执行。
app.on('before-quit', event => {
  if (quitting) return
  if (recording?.active) { event.preventDefault(); recording.stop(); return }
  quitting = true
  permissionWindowReturn?.cancel()
  globalShortcut.unregisterAll()
  translation?.dispose()
  capture?.dispose()
  tray?.destroy()
  // 已入库数据在每次修改时同步落盘；停止监听后释放数据库，不阻塞系统退出。
  void (async () => {
    try {
      if (monitor !== undefined) await monitor.stop()
      store?.close()
    } catch (error) {
      console.error('退出时清理后台任务失败：', error)
    }
  })()
})
