import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { clipboard, ClipboardItem, nativeImage } from 'electron'
import { HistoryStore } from './store'
import { snapshotKind } from './clipboard-formats'
import { loadNativeClipboard, type NativeClipboard } from './native-clipboard'

// 剪贴板读取串行执行，防止复制较大图片时重叠入库。
export class ClipboardMonitor {
  paused = false
  error: string | null = null
  private watcher: ChildProcessWithoutNullStreams | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private queue: Promise<void> = Promise.resolve()
  private stopped = false
  private lastHash: string | null = null
  private lastChangeCount: number | null = null
  private readonly native: NativeClipboard | null

  constructor(
    private readonly store: HistoryStore,
    private readonly onChange: () => void,
    private readonly watcherPath: string,
    modulePath: string
  ) {
    this.native = process.platform === 'darwin' ? loadNativeClipboard(modulePath) : null
  }

  start(): void {
    if (process.platform === 'darwin' && existsSync(this.watcherPath)) {
      this.watcher = spawn(this.watcherPath, [], { stdio: 'pipe' })
      this.watcher.stdout.on('data', () => this.scheduleCapture())
      this.watcher.stderr.on('data', (data: Buffer) => console.error('剪贴板监听：', data.toString()))
      this.watcher.once('error', () => this.startPolling())
      this.watcher.once('exit', () => {
        if (!this.stopped) this.startPolling()
      })
    } else {
      this.startPolling()
    }
  }

  setPaused(paused: boolean): void {
    this.paused = paused
    if (!paused) this.scheduleCapture()
    this.onChange()
  }

  // 只记录实际复制的截图，保存和贴图不入库，关闭入库时也不会被监听器重复捕获。
  outputScreenshot(bytes: Buffer, width: number, height: number, copy: boolean, record: boolean): Promise<void> {
    return this.enqueue(async () => {
      if (copy) {
        if (this.native !== null) {
          this.lastChangeCount = this.native.write([{ representations: [{ type: 'public.png', data: bytes }] }])
        } else {
          await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(bytes)], { type: 'image/png' }) })])
          this.lastHash = this.fingerprint('image', bytes)
        }
      }
      if (copy && record) this.store.addImage(bytes, width, height)
      this.onChange()
    })
  }

  // 取色结果以文本写入，和截图一样按用户选择决定是否加入历史。
  outputColor(value: string, record: boolean): Promise<void> {
    return this.outputText(value, record)
  }

  // 合计等主动复制的文本共用队列与指纹，避免监听器重复记录。
  outputText(value: string, record: boolean): Promise<void> {
    return this.enqueue(async () => {
      if (this.native !== null) this.lastChangeCount = this.native.write([{ representations: [{ type: 'public.utf8-plain-text', data: Buffer.from(value) }] }])
      else {
        await clipboard.writeText(value)
        this.lastHash = this.fingerprint('text', Buffer.from(value))
      }
      if (record) this.store.addText(value)
      this.onChange()
    })
  }

  // 写回系统剪贴板前先更新指纹，避免回车复制导致重复记录。
  copy(id: string): Promise<void> {
    const restore = async (): Promise<void> => {
      const entry = this.store.get(id)
      const payload = this.store.payload(id)
      if (entry.kind === 'file' && this.native !== null) {
        this.lastChangeCount = this.native.writeFiles(this.store.filePaths(id))
      } else if (payload !== null && this.native !== null) {
        this.lastChangeCount = this.native.write(payload)
      } else if (entry.kind === 'text') {
        await clipboard.writeText(entry.text)
      } else if (entry.kind === 'image') {
        const bytes = readFileSync(this.store.imagePath(id))
        await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(bytes)], { type: 'image/png' }) })])
      } else {
        throw new Error('当前系统无法还原这条记录的原始格式。')
      }
      if (this.native !== null) this.lastChangeCount = this.native.changeCount()
      else this.lastHash = this.fingerprint(entry.kind, entry.kind === 'text' ? Buffer.from(entry.text) : readFileSync(this.store.imagePath(id)))
      this.store.touch(id)
      this.onChange()
    }
    // macOS 原生还原同步完成，不等待后台文件副本和指纹计算，避免浮窗一直忙碌。
    return this.native === null ? this.enqueue(restore) : restore()
  }

  // 删除和清空排在正在读取的任务后，避免清空后旧内容再次入库。
  deleteEntry(id: string): Promise<void> {
    return this.enqueue(async () => {
      this.store.delete(id)
      this.onChange()
    })
  }

  clearHistory(): Promise<void> {
    return this.enqueue(async () => {
      this.store.clear()
      this.onChange()
    })
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer !== null) clearInterval(this.timer)
    this.watcher?.kill()
    await this.queue
  }

  private startPolling(): void {
    if (this.timer !== null || this.stopped) return
    this.scheduleCapture()
    this.timer = setInterval(() => this.scheduleCapture(), 1200)
  }

  private scheduleCapture(): void {
    if (this.paused || this.stopped) return
    void this.enqueue(async () => {
      if (this.paused || this.stopped) return
      try {
        if (this.native !== null) {
          const count = this.native.changeCount()
          if (count === this.lastChangeCount) { this.clearError(); return }
          const snapshot = this.native.read()
          if (snapshot.concealed) { this.lastChangeCount = snapshot.changeCount; this.clearError(); return }
          const previousChangeCount = this.lastChangeCount
          const kind = snapshotKind(snapshot)
          if (kind !== null) await this.store.addSnapshot(snapshot, kind)
          // 等待文件保存期间可能已经恢复过历史，不能用旧快照覆盖新的剪贴板指纹。
          if (this.lastChangeCount === previousChangeCount) this.lastChangeCount = snapshot.changeCount
          this.clearError()
          this.onChange()
          return
        }
        // 尊重密码管理器对隐藏内容的标记。
        if (await clipboard.has('electron application/osclipboard;format="org.nspasteboard.Concealed"')) return
        const items = await clipboard.read()
        for (const item of items) {
          if (item.types.includes('image/png')) {
            const blob = await item.getType('image/png')
            const bytes = Buffer.from(await blob.arrayBuffer())
            const image = nativeImage.createFromBuffer(bytes)
            if (image.isEmpty()) continue
            const png = image.toPNG()
            const hash = this.fingerprint('image', png)
            if (hash === this.lastHash) { this.clearError(); return }
            const { width, height } = image.getSize()
            this.store.addImage(png, width, height)
            this.lastHash = hash
            this.clearError()
            this.onChange()
            return
          }
        }
        const text = await clipboard.readText()
        if (text.length === 0) { this.lastHash = null; this.clearError(); return }
        const hash = this.fingerprint('text', Buffer.from(text))
        if (hash === this.lastHash) { this.clearError(); return }
        this.store.addText(text)
        this.lastHash = hash
        this.clearError()
        this.onChange()
      } catch (error) {
        const message = error instanceof Error ? error.message : '读取系统剪贴板失败。'
        if (this.error !== message) { this.error = message; this.onChange() }
      }
    })
  }

  private clearError(): void {
    if (this.error === null) return
    this.error = null
    this.onChange()
  }

  private fingerprint(kind: string, bytes: Buffer): string {
    return `${kind}:${createHash('sha256').update(bytes).digest('hex')}`
  }

  private enqueue(action: () => Promise<void>): Promise<void> {
    const result = this.queue.then(action)
    this.queue = result.catch((error: unknown) => console.error('剪贴板操作失败：', error))
    return result
  }
}
