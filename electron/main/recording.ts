import { app, BrowserWindow, desktopCapturer, dialog, ipcMain, Notification, screen, systemPreferences } from 'electron'
import { access, open, rename, stat, unlink, type FileHandle } from 'node:fs/promises'
import { constants } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { translate, type MessageKey } from '../../shared/i18n'
import type { AppLanguage, CaptureSelection } from '../../shared/types'

interface RecordingFile {
  handle: FileHandle
  temporary: string
  destination: string
  bytes: number
}

// 独立窗口管理屏幕来源和输出文件，渲染进程只能追加视频数据。
export class RecordingController {
  private view: BrowserWindow | null = null
  private picker: BrowserWindow | null = null
  private waitingForLayout = false
  private displayId = 0
  private file: RecordingFile | null = null
  private requesting = false
  private microphoneFile: RecordingFile | null = null
  private writing = false
  private stopping = false

  constructor(private readonly options: {
    preload: string
    page: string
    language: () => AppLanguage
    granted: () => boolean
    permissions: () => Promise<void>
    getDirectory: () => string | null
    setDirectory: (directory: string) => void
    onChange: () => void
  }) {
    this.handle('state', async () => ({
      language: options.language(),
      displays: screen.getAllDisplays().map(display => ({ id: display.id, label: display.label, ...display.size })),
      displayId: this.displayId,
      directory: await this.availableDirectory()
    }))
    this.handle('resize', (view, contentHeight) => {
      if (typeof contentHeight !== 'number' || !Number.isFinite(contentHeight) || contentHeight <= 0) return
      // 按内容调整窗口，达到所在屏幕的可用高度才交由页面滚动。
      const bounds = view.getBounds()
      const chrome = bounds.height - view.getContentBounds().height
      const area = screen.getDisplayMatching(bounds).workArea
      const height = Math.min(area.height, Math.ceil(contentHeight) + chrome)
      const y = Math.max(area.y, Math.min(bounds.y, area.y + area.height - height))
      if (height !== bounds.height || y !== bounds.y) view.setBounds({ ...bounds, y, height }, false)
      if (this.waitingForLayout) {
        this.waitingForLayout = false
        view.show()
      }
    })
    this.handle('select', (_, id) => {
      if (this.active || !screen.getAllDisplays().some(display => display.id === id)) throw new Error('所选屏幕不可用。')
      this.displayId = id as number
    })
    this.handle('permissions', () => options.permissions())
    this.handle('pick-region', view => this.pickRegion(view))
    ipcMain.handle('recording:region-language', event => {
      if (event.sender === this.picker?.webContents && event.senderFrame === event.sender.mainFrame) return options.language()
      throw new Error('不允许的应用请求。')
    })
    this.handle('destination', async view => {
      if (this.active) return null
      const result = await dialog.showOpenDialog(view, {
        defaultPath: await this.availableDirectory() ?? app.getPath('videos'),
        properties: ['openDirectory', 'createDirectory']
      })
      const [directory] = result.filePaths
      if (result.canceled || directory === undefined || view !== this.view || view.isDestroyed()) return null
      options.setDirectory(directory)
      return directory
    })
    this.handle('microphone', async () => {
      const file = this.file
      if (file === null || this.stopping) return false
      const granted = process.platform !== 'darwin' || await systemPreferences.askForMediaAccess('microphone')
      if (!granted || this.file !== file) return false
      this.microphoneFile = file
      return true
    })
    this.handle('chunk', async (_, data) => {
      const file = this.file
      if (file === null || this.writing || this.stopping || !(data instanceof Uint8Array) || data.byteLength === 0 || data.byteLength > 64 * 1024 * 1024) {
        throw new Error('录屏数据无效。')
      }
      this.writing = true
      try {
        await file.handle.writeFile(data)
        file.bytes += data.byteLength
      } finally { this.writing = false }
    })
    this.handle('finish', async () => {
      const file = this.file
      if (file === null || this.writing || this.stopping) throw new Error('录屏尚未准备完成。')
      this.stopping = true
      try {
        await file.handle.close()
        if (file.bytes === 0) {
          await unlink(file.temporary)
          throw new Error('录屏没有生成视频数据。')
        }
        await rename(file.temporary, file.destination)
        this.notifyFinished()
        return file.destination
      } catch (error) {
        if (file.bytes > 0) throw new Error(`保存失败，临时录像保留在 ${file.temporary}`, { cause: error })
        throw error
      } finally {
        this.file = null
        this.microphoneFile = null
        this.stopping = false
        this.view?.show()
        this.options.onChange()
      }
    })
    this.handle('abort', async () => {
      const partial = await this.abort()
      this.view?.show()
      return partial
    })
  }

  get active(): boolean { return this.file !== null || this.requesting }

  // 通知失败时仍返回保存结果，窗口内继续显示完成提示。
  private notifyFinished(): void {
    try {
      if (!Notification.isSupported()) return
      new Notification({ title: this.t('录屏结束'), body: this.t('录屏已保存') }).show()
    } catch (error) {
      console.error('显示录屏结束通知失败：', error)
    }
  }

  // 文件夹被移动、删除或失去写入权限时，允许重新选择。
  private async availableDirectory(): Promise<string | null> {
    const directory = this.options.getDirectory()
    if (directory === null) return null
    try {
      await access(directory, constants.W_OK | constants.X_OK)
      return (await stat(directory)).isDirectory() ? directory : null
    } catch { return null }
  }

  private t(message: MessageKey): string { return translate(this.options.language(), message) }

  private handle(channel: string, action: (view: BrowserWindow, ...args: unknown[]) => unknown): void {
    ipcMain.handle(`recording:${channel}`, (event, ...args: unknown[]) => {
      const view = this.view
      if (view === null || view.webContents !== event.sender || event.senderFrame !== event.sender.mainFrame) throw new Error('不允许的应用请求。')
      return action(view, ...args)
    })
  }

  // 在选定屏幕上框选，选区以相对于整块屏幕的比例返回。
  private async pickRegion(parent: BrowserWindow): Promise<CaptureSelection | null> {
    if (this.active || this.picker !== null) return null
    const display = screen.getAllDisplays().find(item => item.id === this.displayId)
    if (display === undefined) throw new Error('所选屏幕不可用。')
    const picker = new BrowserWindow({
      ...display.bounds, frame: false, transparent: true, show: false, resizable: false, movable: false,
      fullscreenable: false, hasShadow: false, skipTaskbar: true, acceptFirstMouse: true,
      enableLargerThanScreen: true, type: 'panel',
      webPreferences: { preload: this.options.preload, nodeIntegration: false, contextIsolation: true, sandbox: true }
    })
    this.picker = picker
    picker.setAlwaysOnTop(true, 'screen-saver')
    picker.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    picker.setBounds(display.bounds)
    picker.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    picker.webContents.on('will-navigate', event => event.preventDefault())
    return new Promise((resolve, reject) => {
      let selection: CaptureSelection | null = null
      ipcMain.handle('recording:region-result', (event, value: CaptureSelection | null) => {
        if (event.sender !== picker.webContents || event.senderFrame !== event.sender.mainFrame) throw new Error('不允许的应用请求。')
        if (value !== null) {
          const { x, y, width, height } = value
          if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 ||
              width <= 0 || height <= 0 || x + width > 1 || y + height > 1) return
        }
        selection = value
        picker.close()
      })
      picker.once('closed', () => {
        ipcMain.removeHandler('recording:region-result')
        this.picker = null
        if (!parent.isDestroyed()) parent.show()
        resolve(selection)
      })
      picker.webContents.on('render-process-gone', () => { if (!picker.isDestroyed()) picker.destroy() })
      parent.hide()
      const loading = this.load(picker, 'recording-region')
      void loading.then(() => {
        if (!picker.isDestroyed()) { picker.show(); picker.focus() }
      }).catch(error => {
        reject(error)
        if (!picker.isDestroyed()) picker.destroy()
      })
    })
  }

  private load(view: BrowserWindow, hash: string): Promise<void> {
    const url = process.env.ELECTRON_RENDERER_URL
    return url ? view.loadURL(`${url}#${hash}`) : view.loadFile(this.options.page, { hash })
  }

  async open(start = false): Promise<void> {
    if (this.active) return
    if (this.picker !== null) { this.picker.focus(); return }
    if (this.view !== null) {
      if (this.waitingForLayout) return
      this.view.show()
      this.view.focus()
      // 全局快捷键提供录制所需的用户手势，沿用页面的选区和目录校验。
      if (start) await this.view.webContents.executeJavaScript("window.dispatchEvent(new Event('shitie:recording-start'))", true)
      return
    }
    this.displayId = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id
    const view = new BrowserWindow({
      width: 480, title: this.t('屏幕录制'), show: false, resizable: false,
      webPreferences: {
        partition: 'shitie-recording', preload: this.options.preload,
        nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false
      }
    })
    this.view = view
    this.waitingForLayout = true
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    view.webContents.on('will-navigate', event => event.preventDefault())
    // 录屏窗口只允许主页面申请屏幕和本次录制显式启用的麦克风。
    const session = view.webContents.session
    const microphoneAllowed = () => this.file !== null && this.file === this.microphoneFile && !this.stopping
    session.setPermissionCheckHandler((sender, permission, _, details) =>
      view === this.view && !view.isDestroyed() && sender === view.webContents && details.isMainFrame &&
      (permission === 'display-capture' || (permission === 'media' && details.mediaType === 'audio' && microphoneAllowed())))
    session.setPermissionRequestHandler((sender, permission, callback, details) => {
      const types = 'mediaTypes' in details ? details.mediaTypes : undefined
      callback(view === this.view && !view.isDestroyed() && sender === view.webContents && details.isMainFrame &&
        (permission === 'display-capture' || (permission === 'media' && types?.length === 1 && types[0] === 'audio' && microphoneAllowed())))
    })
    session.setDisplayMediaRequestHandler((request, callback) => {
      const directory = this.options.getDirectory()
      if (view !== this.view || view.isDestroyed() || request.frame !== view.webContents.mainFrame || !request.userGesture || !request.videoRequested ||
          directory === null || this.active || !this.options.granted()) { callback(null); return }
      // 每次生成新文件名，保留同一目录中的既有录像。
      const id = randomUUID()
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const destination = join(directory, `拾贴录屏-${stamp}-${id.slice(0, 8)}.mp4`)
      this.requesting = true
      view.hide()
      this.options.onChange()
      void (async () => {
        try {
          const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
          const source = sources.find(item => item.display_id === String(this.displayId))
          if (view.isDestroyed()) return
          if (source === undefined) { callback(null); return }
          const temporary = `${destination}.partial.mp4`
          const handle = await open(temporary, 'wx', 0o600)
          if (view.isDestroyed()) {
            await handle.close()
            await unlink(temporary)
            return
          }
          this.file = { handle, temporary, destination, bytes: 0 }
          callback(request.audioRequested ? { video: source, audio: 'loopback' } : { video: source })
        } catch (error) {
          console.error('准备录屏失败：', error)
          await this.abort()
          if (!view.isDestroyed()) callback(null)
        } finally {
          this.requesting = false
          this.options.onChange()
        }
      })()
    })
    view.on('close', event => {
      if (this.active) { event.preventDefault(); view.hide() }
    })
    view.on('closed', () => {
      this.view = null
      this.picker?.close()
      void this.abort().catch(console.error)
    })
    view.webContents.on('render-process-gone', () => { if (!view.isDestroyed()) view.destroy() })
    try {
      await this.load(view, 'recording')
    } catch (error) {
      if (!view.isDestroyed()) view.destroy()
      throw error
    }
  }

  stop(): void { this.view?.webContents.send('recording:stop') }

  private async abort(): Promise<string | null> {
    const file = this.file
    this.file = null
    this.microphoneFile = null
    if (file === null) return null
    try {
      await file.handle.close()
      if (file.bytes === 0) { await unlink(file.temporary); return null }
      return file.temporary
    } finally { this.options.onChange() }
  }
}
