import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { setImmediate } from 'node:timers/promises'
import * as url from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import ts from 'typescript'
import * as i18n from '../shared/i18n'
import { DEFAULT_SETTINGS } from '../electron/main/store'
import { PermissionWindowReturn } from '../electron/main/permission-window-return'
import type { AppSettings, ImageExportRequest } from '../shared/types'

// 执行真实主进程入口，所有系统能力使用内存模拟，不启动 Electron 或访问用户数据。
const filename = url.fileURLToPath(new URL('../electron/main/index.ts', import.meta.url))
const source = readFileSync(filename, 'utf8').replaceAll('import.meta.dirname', JSON.stringify(path.dirname(filename)))
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText

// 每次创建代表一次新进程，只模拟首次安装状态和系统能力。
async function launch(options: { trusted: boolean; firstLaunch?: boolean; login?: boolean; response?: number; stopping?: Promise<void>; holdDialog?: boolean }) {
  const state = { trusted: options.trusted, dialogs: [] as { message: string; buttons: string[] }[], opened: [] as string[], requests: 0,
    quitRequests: 0, preventedQuit: false, stopped: false, closed: false, disposed: false, trayDestroyed: false, shown: 0,
    firstLaunchPending: options.firstLaunch === true, firstLaunchWrites: 0, dockShown: 0, policies: [] as string[], dialogAborted: false,
    restored: 0, raised: 0, systemSettingsVisible: false, managerOnActiveSpace: true, stateChanges: 0,
    appFocusRequests: 0, managerFocusRequests: 0, focusOrder: [] as string[], managerHides: 0, popupShown: 0,
    internalPastes: 0, externalPastes: 0, targetRequests: 0, externalRestores: 0, copied: [] as string[], captureHidden: false,
    translationStarted: false, translationStopped: false, translationSuspended: false, translationHides: 0, translationScreenshotShortcut: '',
    recordingOpens: [] as boolean[], recordingStops: 0, imageSaveCanceled: true, imageWriteFails: false, imageSaveRequests: 0,
    imageWrites: [] as { path: string; bytes: Buffer }[], imageCopies: [] as { bytes: Buffer; width: number; height: number; copy: boolean; record: boolean }[] }
  let trayMenu: { label?: string; click?: () => void }[] = []
  const windows: MockWindow[] = []
  let focusedWindow: MockWindow | null = null
  let finishCapture = () => {}
  const shortcuts = new Map<string, () => void>()
  let settings = { ...DEFAULT_SETTINGS, screenshotDirectory: '/mock/screenshots' }
  let settingsChanged: (() => void) | null = null
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>()
  let initialized!: () => void
  let failed!: (error: Error) => void
  const ready = new Promise<void>((resolve, reject) => { initialized = resolve; failed = reject })
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    dock: { show() { state.dockShown++ }, hide() {} },
    setActivationPolicy(value: string) { state.policies.push(value) },
    getPath: () => '/mock', getAppPath: () => '/mock', setPath() {}, setName() {}, focus() { state.appFocusRequests++; state.focusOrder.push('activate') },
    quit(): void { state.quitRequests++; app.emit('before-quit', { preventDefault() { state.preventedQuit = true } }) },
    requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve(),
    getLoginItemSettings: () => ({ wasOpenedAtLogin: options.login === true, openAtLogin: false, status: 'not-registered' })
  })
  class MockWindow extends EventEmitter {
    constructor() { super(); windows.push(this) }
    manager = windows.length === 0
    visible = false
    webContents = Object.assign(new EventEmitter(), {
      send(channel: string) { if (channel === 'history:changed') state.stateChanges++ }, setWindowOpenHandler() {},
      paste: () => { assert.equal(focusedWindow, this, '先恢复原输入窗口的焦点再粘贴'); assert.equal(this.manager, true); state.internalPastes++ }
    })
    isDestroyed() { return false }
    isVisible() { return this.visible }
    isFocused() { return focusedWindow === this }
    getSize() { return [1080, 750] }
    show() { this.visible = true; if (this.manager) { state.shown++; state.focusOrder.push('show') } else state.popupShown++ }
    showInactive() { this.visible = true; state.restored++ }
    moveTop() { state.raised++ }
    getNativeWindowHandle() { return Buffer.alloc(8) }
    hide() { this.visible = false; if (this.manager) state.managerHides++; if (focusedWindow === this) focusedWindow = null }
    focus() { focusedWindow = this; if (this.manager) { state.managerFocusRequests++; state.focusOrder.push('focus') } }
    setPosition() {}
    setTitle() {}
    setVisibleOnAllWorkspaces() {}
    async loadFile() {}
  }
  const store = {
    getSettings: () => settings, updateSettings: (value: AppSettings) => { settings = value }, isLoginItemInitialized: () => true, list: () => [],
    isFirstLaunchPending: () => state.firstLaunchPending,
    markFirstLaunchCompleted() { state.firstLaunchPending = false; state.firstLaunchWrites++ }, close() { state.closed = true }
  }
  const modules: Record<string, unknown> = {
    electron: {
      app, BrowserWindow: MockWindow,
      dialog: {
        showMessageBox: async (_parent: unknown, value: { message: string; buttons: string[]; signal: AbortSignal }) => {
          state.dialogs.push(value)
          if (options.holdDialog) return new Promise<{ response: number }>(resolve => {
            value.signal.addEventListener('abort', () => { state.dialogAborted = true; resolve({ response: 1 }) }, { once: true })
          })
          return { response: options.response ?? 1 }
        },
        showErrorBox: (_title: string, error: string) => failed(new Error(error)),
        showSaveDialog: async () => { state.imageSaveRequests++; return { canceled: state.imageSaveCanceled, filePath: '/generated/测试照片.png' } }
      },
      globalShortcut: {
        register: (shortcut: string, callback: () => void) => { if (shortcuts.has(shortcut) || shortcut === 'Alt+Shift+X') return false; shortcuts.set(shortcut, callback); return true },
        unregister: (shortcut: string) => { shortcuts.delete(shortcut) }, unregisterAll: () => { shortcuts.clear() }
      },
      ipcMain: { handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => handlers.set(channel, handler) }, Menu: { buildFromTemplate: (value: unknown) => value, setApplicationMenu() {} },
      nativeImage: { createFromPath: () => ({ setTemplateImage() {} }) },
      protocol: { registerSchemesAsPrivileged() {}, handle() {} },
      screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) },
      shell: { openExternal: async (value: string) => { state.opened.push(value) } },
      systemPreferences: { isTrustedAccessibilityClient: () => { state.requests++; return state.trusted } },
      Tray: class { setToolTip() {} setContextMenu(value: typeof trayMenu) { trayMenu = value } destroy() { state.trayDestroyed = true } }
    },
    'node:path': path, 'node:url': url,
    'node:fs/promises': { writeFile: async (path: string, bytes: Buffer) => { if (state.imageWriteFails) throw new Error('Generated write failure'); state.imageWrites.push({ path, bytes }) } },
    '../../shared/i18n': i18n,
    './image-processing': { readProcessedImage: (request: ImageExportRequest) => ({ bytes: Buffer.from(request.data), format: request.format, name: '测试照片-processed.png', width: 320, height: 200 }) },
    './store': { HistoryStore: { open: async () => store } },
    './clipboard': { ClipboardMonitor: class {
      start() { initialized() } async stop() { state.stopped = true; await options.stopping }
      async copy(id: string) { state.copied.push(id) }
      async outputScreenshot(bytes: Buffer, width: number, height: number, copy: boolean, record: boolean) { state.imageCopies.push({ bytes, width, height, copy, record }) }
    } },
    './paste': { PasteBridge: class {
      isTrusted() { return state.trusted }
      async getTarget() { state.targetRequests++; return { pid: 12345, anchor: { x: 100, y: 100 } } }
      async paste() { state.externalPastes++ }
      async restore() { state.externalRestores++ }
      systemSettingsWindowState() { return { visible: state.systemSettingsVisible, managerOnActiveSpace: state.managerOnActiveSpace } }
      observeSystemSettingsWindow(_handle: Buffer, callback: () => void) { settingsChanged = callback; return () => { settingsChanged = null } }
      keepBelowSystemSettings() { state.raised++ }
    } },
    './translation': { TranslationController: class {
      start() { state.translationStarted = true; return true }
      hide() { state.translationHides++ }
      suspend(value: boolean) { state.translationSuspended = value }
      setLanguage() {}
      setScreenshotShortcut(value: string) { state.translationScreenshotShortcut = value }
      dispose() { state.translationStopped = true }
    } },
    './recording': { RecordingController: class {
      active = false
      async open(start: boolean) { state.recordingOpens.push(start); this.active = true }
      stop() { state.recordingStops++; this.active = false }
    } },
    './capture': { CaptureController: class {
      constructor(private readonly options: { beforePermissions: () => () => void; beforeCapture: (restore: boolean) => { hidden: boolean; restore: () => void } }) {}
      windows = []; active = false
      registerShortcut(shortcut: string) { shortcuts.set(shortcut, () => { void this.start() }) }
      warmup() {} notifyChange() {} isCapture() { return false } isPin() { return false } isScroll() { return false }
      async openPermissions() { this.options.beforePermissions(); state.opened.push('screen-capture') }
      async start() {
        this.active = true
        const previous = this.options.beforeCapture(false)
        state.captureHidden = previous.hidden
        finishCapture = () => { this.active = false; previous.restore() }
      }
      dispose() { state.disposed = true }
    } },
    './permission-window-return': { PermissionWindowReturn }
  }
  runInNewContext(compiled, {
    require: (name: string) => { assert.ok(name in modules, `未模拟的模块：${name}`); return modules[name] },
    exports: {}, process: { platform: 'darwin', pid: 54321, env: {}, resourcesPath: '/mock/resources' }, console, AbortController
  }, { filename })
  await ready
  await setImmediate()
  return {
    state, managerVisible: () => windows[0].visible, quit: () => app.quit(), reopen: async () => { app.emit('second-instance'); await setImmediate() },
    settings: () => settings,
    updateSettings: (values: Partial<AppSettings>) => handlers.get('settings:update')!({ sender: windows[0].webContents, senderFrame: undefined }, { ...settings, ...values }),
    popupVisible: () => windows[1].visible, managerFocused: () => focusedWindow === windows[0],
    focusExternal: () => { focusedWindow = null }, finishCapture: () => finishCapture(),
    pressShortcut: async (shortcut: string) => { assert.ok(shortcuts.has(shortcut)); shortcuts.get(shortcut)!(); await setImmediate() },
    pasteFromPopup: async (id: string) => handlers.get('history:paste')!({ sender: windows[1].webContents, senderFrame: undefined }, id),
    dismissPopup: async () => handlers.get('window:hide')!({ sender: windows[1].webContents, senderFrame: undefined }),
    systemHidesManager: () => { windows[0].visible = false },
    minimizeManager: () => { windows[0].emit('minimize') },
    openPermissions: async () => handlers.get('permissions:accessibility')!({ sender: windows[0].webContents, senderFrame: undefined }),
    openScreenPermissions: async () => handlers.get('capture:permissions')!({ sender: windows[0].webContents, senderFrame: undefined }),
    startCapture: async () => handlers.get('capture:start')!({ sender: windows[0].webContents, senderFrame: undefined }),
    settingsChanged: () => settingsChanged?.(),
    activate: async () => { app.emit('activate', {}, false); await setImmediate() },
    openManager: async () => { trayMenu.find(item => item.label === '管理历史…')!.click!(); await setImmediate() },
    closeManager: () => { windows[0].emit('close', { preventDefault() {} }) },
    imageAction: (channel: 'image:save' | 'image:copy', request: ImageExportRequest, fromPopup = false) => handlers.get(channel)!({ sender: windows[fromPopup ? 1 : 0].webContents, senderFrame: undefined }, request)
  }
}

test('录屏快捷键拒绝重复或占用，保留旧值，并在保存后按新组合开始和停止', async () => {
  const app = await launch({ trusted: true })
  await assert.rejects(app.updateSettings({ recordingStopShortcut: 'Shift+Alt+R' }), /不能相同/)
  await assert.rejects(app.updateSettings({ recordingStartShortcut: 'Alt+Shift+X' }), /占用/)
  assert.equal(app.settings().recordingStartShortcut, DEFAULT_SETTINGS.recordingStartShortcut)
  await app.pressShortcut(DEFAULT_SETTINGS.recordingStartShortcut)
  await app.pressShortcut(DEFAULT_SETTINGS.recordingStopShortcut)
  await app.updateSettings({ recordingStartShortcut: 'Control+Shift+R', recordingStopShortcut: 'Control+Shift+S' })
  await app.pressShortcut('Control+Shift+R')
  await app.pressShortcut('Control+Shift+S')
  assert.deepEqual(app.state.recordingOpens, [true, true])
  assert.equal(app.state.recordingStops, 2)
})

test('图片另存为仅写用户确认路径，取消和失败均保留管理界面；只有复制才入历史', async () => {
  const app = await launch({ trusted: true })
  await app.openManager()
  const image: ImageExportRequest = { data: new Uint8Array([1, 2, 3]), format: 'png', name: '测试照片.png' }
  assert.equal(await app.imageAction('image:save', image), false)
  assert.equal(app.state.imageWrites.length, 0)
  assert.equal(app.state.imageCopies.length, 0)
  app.state.imageSaveCanceled = false
  assert.equal(await app.imageAction('image:save', image), true)
  assert.equal(app.state.imageWrites[0].path, '/generated/测试照片.png')
  assert.deepEqual(app.state.imageWrites[0].bytes, Buffer.from(image.data))
  assert.deepEqual(app.state.imageCopies, [], '导入、预览和另存为不写剪贴板或历史')
  app.state.imageWriteFails = true
  await assert.rejects(app.imageAction('image:save', image), /Generated write failure/)
  assert.equal(app.managerVisible(), true)
  await app.imageAction('image:copy', image)
  assert.deepEqual(app.state.imageCopies, [{ bytes: Buffer.from(image.data), width: 320, height: 200, copy: true, record: true }])
  assert.equal(app.managerVisible(), true, '复制处理结果不隐藏正在使用的工具')
  await assert.rejects(app.imageAction('image:copy', { ...image, format: 'jpeg' }), /图片处理结果无效/)
  const saveRequests = app.state.imageSaveRequests
  await assert.rejects(app.imageAction('image:save', image, true), /不允许的应用请求/)
  await assert.rejects(app.imageAction('image:copy', image, true), /不允许的应用请求/)
  assert.equal(app.state.imageSaveRequests, saveRequests, '历史浮窗不能调用图片导出系统窗口')
  app.quit()
})

test('已有安装启动和重复激活均保持后台，从菜单打开后才进行权限引导', async () => {
  const app = await launch({ trusted: false })
  assert.equal(app.state.shown, 0)
  assert.equal(app.state.dialogs.length, 0)
  await app.reopen()
  await app.reopen()
  await app.activate()
  assert.equal(app.state.shown, 0)
  assert.equal(app.state.dialogs.length, 0)
  await app.openManager()
  await app.openManager()
  assert.equal(app.state.dialogs.length, 1)
  assert.equal(app.state.dialogs[0].message, '允许拾贴直接粘贴')
  assert.equal(app.state.dockShown, 0, '打开管理界面也不显示 Dock 图标')
  assert.deepEqual(app.state.policies, ['accessory'])
  assert.equal(app.state.requests, 0, '选择稍后不申请系统权限')
  assert.deepEqual(app.state.opened, [])
  const restarted = await launch({ trusted: false })
  assert.equal(restarted.state.shown, 0)
  await restarted.openManager()
  assert.equal(restarted.state.dialogs.length, 1, '下次从菜单打开时仍可重新引导')
})

test('首次安装自动打开一次，关闭后仍常驻后台，菜单可重新打开', async () => {
  const app = await launch({ trusted: false, firstLaunch: true })
  assert.equal(app.state.shown, 1)
  assert.equal(app.state.firstLaunchPending, false)
  assert.equal(app.state.firstLaunchWrites, 1)
  assert.equal(app.state.dialogs.length, 1)
  app.closeManager()
  await app.reopen()
  await app.activate()
  assert.equal(app.state.shown, 1)
  assert.equal(app.state.quitRequests, 0)
  await app.openManager()
  assert.equal(app.state.shown, 2)
  assert.equal(app.state.firstLaunchWrites, 1)
  assert.equal(app.state.dialogs.length, 1)
  assert.equal(app.state.dockShown, 0)
})

test('已有权限时跳过引导，撤销权限后从菜单打开会提示', async () => {
  const app = await launch({ trusted: true })
  await app.openManager()
  assert.equal(app.state.dialogs.length, 0)
  app.state.trusted = false
  await app.openManager()
  assert.equal(app.state.dialogs.length, 1)
})

test('点击去授权请求辅助功能并定位系统设置', async () => {
  const app = await launch({ trusted: false, firstLaunch: true, response: 0 })
  assert.equal(app.state.requests, 1)
  assert.equal(app.managerVisible(), true, '跳转系统权限页时保留主界面')
  assert.deepEqual(app.state.opened, ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'])
})

test('关闭辅助功能引导只取消弹框，不隐藏主界面，后续仍可正常关闭窗口', async () => {
  const app = await launch({ trusted: false, firstLaunch: true, holdDialog: true })
  assert.equal(app.managerVisible(), true)
  app.closeManager()
  await setImmediate()
  assert.equal(app.state.dialogAborted, true)
  assert.equal(app.managerVisible(), true, '权限引导的关闭操作不连带隐藏父窗口')
  assert.equal(app.state.quitRequests, 0)
  assert.equal(app.state.requests, 0, '关闭引导不申请权限')
  assert.deepEqual(app.state.opened, [])
  app.closeManager()
  assert.equal(app.managerVisible(), false, '引导结束后用户仍可正常关闭主界面')
})

test('辅助功能引导选择稍后或 Escape 取消时保留主界面', async () => {
  const app = await launch({ trusted: false, firstLaunch: true, response: 1 })
  assert.equal(app.managerVisible(), true)
  assert.equal(app.state.requests, 0)
  assert.equal(app.state.quitRequests, 0)
})

test('从偏好设置进入系统辅助功能页，关闭系统设置后返回原主界面', async context => {
  context.mock.timers.enable({ apis: ['setInterval', 'Date'] })
  const app = await launch({ trusted: true })
  await app.openManager()
  await app.openPermissions()
  app.state.systemSettingsVisible = true
  context.mock.timers.tick(250)
  assert.equal(app.managerVisible(), true)
  assert.equal(app.state.restored, 0)
  const appFocusRequests = app.state.appFocusRequests
  const managerFocusRequests = app.state.managerFocusRequests
  app.state.systemSettingsVisible = false
  context.mock.timers.tick(250)
  assert.equal(app.managerVisible(), true)
  assert.equal(app.state.appFocusRequests, appFocusRequests + 1, '系统设置关闭后激活拾贴')
  assert.equal(app.state.managerFocusRequests, managerFocusRequests + 1, '让原主窗口取得键盘焦点')
  assert.deepEqual(app.state.focusOrder.slice(-2), ['activate', 'focus'])
  assert.equal(app.state.dialogs.length, 0, '返回不重新显示授权引导')
  assert.equal(app.state.shown, 1, '保留可见窗口，不重复 show、隐藏或重新定位页面')
  const focusCount = app.state.appFocusRequests
  context.mock.timers.tick(1000)
  assert.equal(app.state.appFocusRequests, focusCount, '一次权限操作只恢复一次焦点')
  assert.equal(app.state.dockShown, 0)
  app.quit()
})

test('录屏权限页与辅助功能页共用原生即时返回，截图等待授权期间仍然有效', async context => {
  context.mock.timers.enable({ apis: ['setInterval'] })
  const app = await launch({ trusted: true })
  await app.openManager()
  await app.openScreenPermissions()
  assert.deepEqual(app.state.opened, ['screen-capture'])
  app.state.systemSettingsVisible = true
  app.settingsChanged()
  const focusCount = app.state.appFocusRequests
  app.state.systemSettingsVisible = false
  app.settingsChanged()
  assert.equal(app.state.appFocusRequests, focusCount + 1)
  assert.equal(app.state.shown, 1, '截图授权返回不先隐藏再显示主界面')
  assert.equal(app.managerVisible(), true)
  assert.equal(app.state.dockShown, 0)
  app.quit()
})

test('系统权限页打开期间主动关闭主界面后不重新弹出，后台入口不唤起主界面', async context => {
  context.mock.timers.enable({ apis: ['setInterval'] })
  const app = await launch({ trusted: true })
  await app.openPermissions()
  app.state.systemSettingsVisible = true
  context.mock.timers.tick(250)
  app.state.systemSettingsVisible = false
  context.mock.timers.tick(250)
  assert.equal(app.managerVisible(), false)
  assert.equal(app.state.restored, 0)
  await app.openManager()
  await app.openPermissions()
  app.state.systemSettingsVisible = true
  context.mock.timers.tick(250)
  app.closeManager()
  app.state.systemSettingsVisible = false
  context.mock.timers.tick(250)
  assert.equal(app.managerVisible(), false)
  assert.equal(app.state.restored, 0)
  app.quit()
})

test('截图真正开始后保留主界面，并取消权限返回以免打断框选', async context => {
  context.mock.timers.enable({ apis: ['setInterval'] })
  const app = await launch({ trusted: true })
  await app.openManager()
  await app.openScreenPermissions()
  app.state.systemSettingsVisible = true
  app.settingsChanged()
  await app.startCapture()
  const focusCount = app.state.appFocusRequests
  app.state.systemSettingsVisible = false
  app.settingsChanged()
  context.mock.timers.tick(500)
  assert.equal(app.managerVisible(), true)
  assert.equal(app.state.managerHides, 0, '截图不先隐藏主界面')
  assert.equal(app.state.appFocusRequests, focusCount)
  app.quit()
})

test('从快捷键和界面开始截图均保留主界面，结束时不重复显示或聚焦', async () => {
  const app = await launch({ trusted: true })
  await app.openManager()
  const focusCount = app.state.managerFocusRequests
  const translationHides = app.state.translationHides
  for (const start of [() => app.pressShortcut('Alt+A'), () => app.startCapture()]) {
    await start()
    assert.equal(app.state.translationHides, translationHides, '进入截图不主动收起翻译面板')
    assert.equal(app.managerVisible(), true)
    assert.equal(app.state.captureHidden, false, '只有可见主界面时不额外等待隐藏窗口合成')
    assert.equal(app.state.managerHides, 0)
    app.finishCapture()
    assert.equal(app.managerVisible(), true)
    assert.equal(app.state.shown, 1)
    assert.equal(app.state.restored, 0)
    assert.equal(app.state.managerFocusRequests, focusCount)
  }
  await app.pressShortcut('Alt+V')
  await app.pressShortcut('Alt+A')
  assert.equal(app.popupVisible(), false, '截图只收起临时粘贴浮窗')
  assert.equal(app.managerVisible(), true)
  assert.equal(app.state.managerHides, 0)
  assert.equal(app.state.captureHidden, true)
  app.finishCapture()
  assert.equal(app.popupVisible(), false, '截图结束不重新显示临时浮窗')
  app.closeManager()
  await app.pressShortcut('Alt+A')
  app.finishCapture()
  assert.equal(app.managerVisible(), false, '原本在后台时，截图结束也不唤起主界面')
  app.quit()
})

test('主界面聚焦时 Option+V 打开历史浮窗，选择后粘贴回原输入框', async () => {
  const app = await launch({ trusted: true })
  await app.openManager()
  await app.pressShortcut('Alt+V')
  assert.equal(app.popupVisible(), true)
  assert.equal(app.managerVisible(), true)
  assert.equal(app.state.internalPastes, 0, '快捷键只打开浮窗，不直接粘贴当前剪贴板')
  assert.equal(app.state.targetRequests, 0, '应用内输入框不查询外部应用目标')
  const id = '41da4164-280c-40aa-ac2b-bc2b1f33b83e'
  await app.pasteFromPopup(id)
  assert.deepEqual(app.state.copied, [id])
  assert.equal(app.popupVisible(), false)
  assert.equal(app.managerFocused(), true)
  assert.equal(app.state.internalPastes, 1)
  assert.equal(app.state.externalPastes, 0)
  assert.equal(app.state.managerHides, 0)
  app.quit()
})

test('应用内取消粘贴恢复输入焦点，无辅助功能权限时也可粘贴', async () => {
  const app = await launch({ trusted: false })
  await app.openManager()
  await app.pressShortcut('Alt+V')
  await app.pressShortcut('Alt+V')
  assert.equal(app.popupVisible(), false)
  assert.equal(app.managerFocused(), true)
  assert.equal(app.state.internalPastes, 0)
  await app.pressShortcut('Alt+V')
  await app.dismissPopup()
  assert.equal(app.managerFocused(), true, 'Escape 关闭浮窗返回原输入框')
  await app.pressShortcut('Alt+V')
  await app.pasteFromPopup('41da4164-280c-40aa-ac2b-bc2b1f33b83e')
  assert.equal(app.state.internalPastes, 1)
  assert.equal(app.state.requests, 0)
  app.quit()
})

test('主界面可见但外部应用聚焦时，浮窗仍向外部目标粘贴', async () => {
  const app = await launch({ trusted: true })
  await app.openManager()
  app.focusExternal()
  await app.pressShortcut('Alt+V')
  assert.equal(app.popupVisible(), true)
  assert.equal(app.managerVisible(), true)
  assert.equal(app.state.targetRequests, 1)
  await app.pasteFromPopup('41da4164-280c-40aa-ac2b-bc2b1f33b83e')
  assert.equal(app.state.externalPastes, 1)
  assert.equal(app.state.internalPastes, 0)
  app.focusExternal()
  await app.pressShortcut('Alt+V')
  await app.dismissPopup()
  assert.equal(app.state.externalRestores, 1)
  app.quit()
})

test('应用内粘贴不会绕过外部应用所需的辅助功能权限', async () => {
  const app = await launch({ trusted: false })
  app.focusExternal()
  await app.pressShortcut('Alt+V')
  await assert.rejects(app.pasteFromPopup('41da4164-280c-40aa-ac2b-bc2b1f33b83e'), /辅助功能/)
  assert.equal(app.popupVisible(), true)
  assert.equal(app.state.internalPastes, 0)
  assert.equal(app.state.externalPastes, 0)
  assert.deepEqual(app.state.copied, [])
  app.quit()
})

test('登录后台启动不打断，手动打开管理界面后显示未授权引导', async () => {
  const app = await launch({ trusted: false, firstLaunch: true, login: true })
  assert.equal(app.state.shown, 0)
  assert.equal(app.state.firstLaunchPending, true, '登录启动不消耗首次展示机会')
  assert.equal(app.state.dialogs.length, 0)
  await app.openManager()
  assert.equal(app.state.dialogs.length, 1)
  assert.equal(app.state.firstLaunchPending, false)
  assert.equal(app.state.dockShown, 0)
})

test('系统退出不被取消，不二次发起退出，监听停止后释放数据库', async () => {
  const app = await launch({ trusted: true })
  app.quit()
  await setImmediate()
  assert.equal(app.state.preventedQuit, false, '不取消系统的退出并重新打开请求')
  assert.equal(app.state.quitRequests, 1, '不异步发起第二次退出')
  assert.equal(app.state.stopped, true)
  assert.equal(app.state.closed, true)
  assert.equal(app.state.disposed, true)
  assert.equal(app.state.trayDestroyed, true)
  assert.equal(app.state.translationStarted, true)
  assert.equal(app.state.translationStopped, true, '退出时停止选区监听并关闭翻译面板')
})

test('后台任务未完成也不阻塞系统退出，退出期间重复打开不唤起窗口', async () => {
  let finish!: () => void
  const stopping = new Promise<void>(resolve => { finish = resolve })
  const app = await launch({ trusted: true, stopping })
  const shown = app.state.shown
  app.quit()
  assert.equal(app.state.preventedQuit, false)
  assert.equal(app.state.stopped, true)
  assert.equal(app.state.closed, false, '等待当前任务完成后再释放数据库')
  await app.reopen()
  await app.openManager()
  assert.equal(app.state.shown, shown, '退出过程中不再显示管理窗口')
  finish()
  await setImmediate()
  assert.equal(app.state.closed, true)
  assert.equal(app.state.quitRequests, 1)
  const restarted = await launch({ trusted: true })
  assert.equal(restarted.state.shown, 0, '重启后继续保持后台')
  await restarted.openManager()
  assert.equal(restarted.state.shown, 1, '菜单栏仍可正常打开管理界面')
})
