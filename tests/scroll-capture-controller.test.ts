import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { EventEmitter } from 'node:events'
import ts from 'typescript'
import { ScrollStitcher } from '../shared/scroll-capture'
import * as scrollTools from '../shared/scroll-capture'
import { translate } from '../shared/i18n'
import type { ScrollCaptureState } from '../shared/types'

// 内存窗口、生成像素和后台线程协议替身，禁止真实读屏或系统剪贴板操作。
function fixture() {
  const source = readFileSync(new URL('../electron/main/scroll-capture.ts', import.meta.url), 'utf8')
    .replaceAll('import.meta.url', '"file:///unused/scroll-capture.js"').replaceAll('import.meta.dirname', '"/unused"').replace(/\brequire\b/g, 'nativeRequire')
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const width = 120, height = 200
  const pixels = new Uint8Array(width * 600 * 4)
  let seed = 74191
  for (let index = 0; index < pixels.length; index++) { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; pixels[index] = (seed >>> 0) % 256 }
  const current = { top: 0, sequence: 1, stopped: 0, starts: [] as unknown[], copies: [] as unknown[], writes: [] as unknown[], dialogs: 0, cancelled: true, failWrite: false, closed: 0, terminated: 0 }
  let now = 0
  const steps: number[] = []
  const native = {
    async start(value: unknown) { current.starts.push(value) },
    startInput(bounds: unknown) { assert.deepEqual({ ...bounds as object }, { x: -1160, y: 50, width, height }) },
    inputState() { return 0 },
    scrollBy(distance: number) { steps.push(distance) },
    frame(after: number) { return current.sequence <= after ? null : { width, height, sequence: current.sequence, pixels: Buffer.from(pixels.slice(current.top * width * 4, (current.top + height) * width * 4)) } },
    stop() { current.stopped++ }
  }
  const keys = new Map<string, () => void>()
  const windows: TestWindow[] = []
  class TestWindow extends EventEmitter {
    id = windows.length + 1
    visible = false
    destroyed = false
    ignored = false
    bounds: { x: number; y: number; width: number; height: number }
    webContents = { setWindowOpenHandler() {}, on() {}, send() {} }
    constructor(options: { x: number; y: number; width: number; height: number; show: boolean }) { super(); assert.equal(options.show, false); this.bounds = options; windows.push(this) }
    isDestroyed() { return this.destroyed }
    isVisible() { return this.visible }
    getNativeWindowHandle() { return Buffer.alloc(8) }
    getMediaSourceId() { return `window:${100 + this.id}:0` }
    getBounds() { return this.bounds }
    setBounds(bounds: typeof this.bounds) { this.bounds = bounds }
    setAlwaysOnTop() {} setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents(value: boolean) { this.ignored = value }
    showInactive() { this.visible = true }
    setOpacity() {} hide() { this.visible = false }
    destroy() { this.destroyed = true; this.emit('closed') }
  }
  class MockWorker extends EventEmitter {
    stitcher: ScrollStitcher | null = null
    postMessage(request: { id: number; action: string; width: number; height: number; pixels: Uint8Array }) {
      queueMicrotask(() => {
        if (request.action === 'frame') {
          if (this.stitcher === null) this.stitcher = new ScrollStitcher(request.width, request.height)
          this.emit('message', { id: request.id, progress: this.stitcher.add(request.pixels) })
        } else this.emit('message', { id: request.id, progress: this.stitcher!.progress, pixels: this.stitcher!.finish() })
      })
    }
    async terminate() { current.terminated++; return 0 }
  }
  const image = { isEmpty: () => false, crop(rect: unknown) { return { toPNG: () => { current.writes.push(['encoded', rect]); return Buffer.from('PNG') } } } }
  const modules: Record<string, unknown> = {
    electron: { app: { isPackaged: false, getAppPath: () => '/unused' }, BrowserWindow: TestWindow, dialog: { async showSaveDialog() { current.dialogs++; return { canceled: current.cancelled, filePath: '/chosen/long.png' } } },
      globalShortcut: { isRegistered: (key: string) => keys.has(key), register: (key: string, callback: () => void) => { keys.set(key, callback); return true }, unregister: (key: string) => keys.delete(key) },
      nativeImage: { createFromBitmap: (buffer: Buffer, size: { width: number; height: number }) => { assert.equal(buffer.length, size.width * size.height * 4); return image } },
      screen: { getDisplayMatching: () => ({ workArea: { x: -1200, y: 0, width: 1200, height: 900 } }) }
    },
    'node:crypto': { randomUUID: () => '12345678-1234-1234-1234-123456789abc' }, 'node:module': { createRequire: () => () => native }, 'node:fs/promises': { async writeFile(path: string, bytes: Buffer) { if (current.failWrite) throw new Error('write failed'); current.writes.push([path, bytes.toString()]) } },
    'node:path': { join }, 'node:worker_threads': { Worker: MockWorker }, '../../shared/i18n': { translate }, '../../shared/scroll-capture': scrollTools, './capture-image': { encodeCaptureBitmap: () => Buffer.from('BMP') }
  }
  interface Controller {
    windows: TestWindow[]
    start(display: unknown, pixels: unknown, previous: unknown[]): Promise<void>
    state(view: TestWindow): ScrollCaptureState
    ready(view: TestWindow): void
    readFrame(): Promise<void>
    advance(): Promise<boolean>
    finish(view: TestWindow): Promise<void>
    imageData(id: string): Buffer | null
    output(view: TestWindow, output: unknown, crop: unknown): Promise<boolean>
    close(): void
  }
  const exports: { ScrollCaptureController?: new (options: unknown, selection: unknown) => Controller } = {}
  runInNewContext(compiled, { exports, Buffer, Uint8Array, setTimeout, clearTimeout, setInterval, clearInterval, Date: { now: () => now }, console, process: { resourcesPath: '/unused' },
    require(name: string) { assert.ok(name in modules, name); return modules[name] }
  })
  const controller = new exports.ScrollCaptureController!({ store: { getSettings: () => ({ language: 'zh-CN', screenshotDirectory: '/chosen', screenshotToHistory: true }) },
    monitor: { async outputScreenshot(...values: unknown[]) { current.copies.push(values) } },
    async loadPage(view: TestWindow) { controller.ready(view) }, prepareWindow() {}, focusWindow() {}, onClose() { current.closed++ }
  }, { x: 40, y: 50, width, height })
  const start = () => controller.start({ id: 9, bounds: { x: -1200, y: 0, width: 1200, height: 900 }, workArea: { x: -1200, y: 0, width: 1200, height: 900 } }, { width, height }, [{ getMediaSourceId: () => 'window:88:0' }])
  const advance = () => { now += 700; return controller.advance() }
  return { controller, current, start, windows, keys, width, height, advance, steps }
}

test('长截图穿透范围框，完成后停止采集和 Esc，预览保留原始像素并限制访问窗口', async () => {
  const f = fixture()
  await f.start()
  const [outline, controls] = f.windows
  assert.equal(outline.ignored, true)
  assert.equal(controls.ignored, false)
  assert.equal(outline.visible && controls.visible, true)
  assert.equal(f.current.copies.length, 0)
  assert.ok(f.keys.has('Escape'))
  f.current.top = 70; f.current.sequence++
  await f.controller.readFrame()
  assert.equal(f.controller.state(controls).height, 270)
  await assert.rejects(f.controller.finish(outline), /会话已结束/)
  await f.controller.finish(controls)
  assert.equal(f.controller.state(controls).phase, 'preview')
  assert.equal(f.current.stopped, 1)
  assert.equal(f.keys.size, 0)
  assert.equal(outline.destroyed, true)
  assert.equal(f.controller.imageData('wrong'), null)
  assert.equal(f.controller.imageData('12345678-1234-1234-1234-123456789abc')?.toString(), 'BMP')
  await assert.rejects(f.controller.output(controls, 'copy', { x: 0, y: 0, width: 500, height: 2 }), /裁剪范围无效/)
  await f.controller.output(controls, 'copy', { x: 0, y: 5, width: f.width, height: 250 })
  assert.equal(f.current.copies.length, 1)
  assert.equal(f.current.closed, 1)
  assert.equal(f.current.stopped, 1)
  assert.ok(controls.destroyed)
  assert.equal(f.controller.imageData('12345678-1234-1234-1234-123456789abc'), null)
})

test('保存取消与失败保留裁剪预览，成功保存后关闭且不写入历史', async () => {
  const f = fixture(); await f.start()
  const controls = f.windows[1]
  await f.controller.finish(controls)
  const crop = { x: 0, y: 0, width: f.width, height: f.height }
  assert.equal(await f.controller.output(controls, 'save', crop), false)
  assert.equal(controls.destroyed, false)
  f.current.cancelled = false; f.current.failWrite = true
  await assert.rejects(f.controller.output(controls, 'save', crop), /write failed/)
  assert.equal(f.controller.state(controls).busy, false)
  f.current.failWrite = false
  assert.equal(await f.controller.output(controls, 'save', crop), true)
  assert.ok(controls.destroyed)
  assert.equal(f.current.copies.length, 0)
})

test('采集时 Esc 立即停止源、销毁两个窗口并清理线程，不输出或遗留快捷键', async () => {
  const f = fixture(); await f.start()
  f.keys.get('Escape')!()
  assert.equal(f.current.stopped, 1)
  assert.equal(f.current.closed, 1)
  assert.equal(f.current.terminated, 1)
  assert.ok(f.windows.every(view => view.destroyed))
  assert.equal(f.keys.size, 0)
  assert.equal(f.current.copies.length, 0)
  f.controller.close()
  assert.equal(f.current.closed, 1)
})


test('画面暂时无法匹配时原地等待，重新对齐后只向下继续', async () => {
  const f = fixture()
  await f.start()
  const controls = f.windows[1]
  try {
    assert.equal(await f.advance(), false)
    assert.deepEqual(f.steps, [25])
    f.current.top = 250; f.current.sequence++
    assert.equal(await f.advance(), false)
    assert.equal(f.controller.state(controls).status, 'unmatched')
    assert.deepEqual(f.steps, [25])
    f.current.top = 50; f.current.sequence++
    assert.equal(await f.advance(), false)
    const state = f.controller.state(controls)
    assert.equal(state.status, 'appended')
    assert.equal(state.height, f.height + 50)
    assert.equal(state.error, null)
    assert.deepEqual(f.steps, [25, 12])
  } finally { f.controller.close() }
})

test('重试始终无法对齐时停止滚动，保留最后确认的图像', async () => {
  const f = fixture()
  await f.start()
  const controls = f.windows[1]
  try {
    await f.advance()
    f.current.top = 250; f.current.sequence++
    for (let index = 0; index < 2; index++) assert.equal(await f.advance(), false)
    assert.equal(await f.advance(), true)
    assert.equal(f.controller.state(controls).height, f.height)
    assert.match(f.controller.state(controls).error!, /无法继续拼接/)
    assert.deepEqual(f.steps, [25])
  } finally { f.controller.close() }
})
