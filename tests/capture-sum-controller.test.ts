import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import * as captureSum from '../shared/capture-sum'
import * as captureTranslation from '../shared/capture-translation'
import type { CaptureOcrText, CaptureSumEntry } from '../shared/types'

// 执行真实控制器，原图、原生识别、窗口和剪贴板输出都使用内存数据。
function fixture(recognize: () => Promise<CaptureOcrText[]>) {
  const source = readFileSync(new URL('../electron/main/capture.ts', import.meta.url), 'utf8')
    .replaceAll('import.meta.url', '"file:///unused/capture.js"').replaceAll('import.meta.dirname', '"/unused"').replace(/\brequire\b/g, 'nativeRequire')
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const crops: unknown[] = [], copies: unknown[] = []
  const window = { id: 1, isDestroyed: () => false }
  const capture = { window, session: { width: 2000, height: 1000, displayWidth: 1000, displayHeight: 500 }, image: {
    crop(rect: unknown) { crops.push(rect); return { toPNG: () => Buffer.from('frozen-original') } }
  } }
  interface Controller {
    views: Map<number, typeof capture>
    claimedId: number | null
    recognizeNumbers(view: typeof window, rect: unknown): Promise<CaptureSumEntry[]>
    copyTotal(view: typeof window, value: unknown): Promise<void>
  }
  const exports: { CaptureController?: new (options: unknown) => Controller } = {}
  const modules: Record<string, unknown> = {
    electron: { app: { isPackaged: false, getAppPath: () => '/unused' } }, 'node:crypto': {},
    'node:module': { createRequire: () => (path: string) => path.endsWith('capture-ocr.node') ? { recognizeNumbers: (bytes: Buffer) => { assert.equal(bytes.toString(), 'frozen-original'); return recognize() } } : {} },
    'node:fs/promises': {}, 'node:path': { join }, 'node:timers/promises': {}, '../../shared/i18n': {}, '../../shared/pin': {}, './capture-image': {}, './scroll-capture': {}, '../../shared/capture-sum': captureSum, '../../shared/capture-translation': captureTranslation, '../../shared/capture-table': {}, './capture-table-export': {}
  }
  runInNewContext(compiled, { exports, process: { platform: 'darwin' }, console, setTimeout, clearTimeout,
    require(name: string) { assert.ok(name in modules, `未模拟的模块：${name}`); return modules[name] }
  })
  const controller = new exports.CaptureController!({ monitor: { outputText: async (value: string, record: boolean) => { copies.push([value, record]) } } })
  controller.views.set(1, capture); controller.claimedId = 1
  return { controller, window, capture, crops, copies }
}

const recognized: CaptureOcrText[] = [{ text: '0.2', line: '0.2', confidence: 1, bounds: { x: 0.25, y: 0.1, width: 0.2, height: 0.3 } }]
const selection = { x: 10.25, y: 20.5, width: 90, height: 60 }

test('合计只裁剪主进程原图，识别框映射回逻辑坐标，识别本身不复制或入库', async () => {
  const { controller, window, crops, copies } = fixture(async () => recognized)
  const entries = await controller.recognizeNumbers(window, selection)
  assert.deepEqual(crops, [{ x: 21, y: 41, width: 180, height: 120 }])
  assert.equal(entries[0].value, '0.2')
  assert.deepEqual({ ...entries[0].bounds }, { x: 33, y: 26.5, width: 18, height: 18 })
  assert.deepEqual(copies, [])
  await controller.copyTotal(window, '0.2')
  assert.deepEqual(copies, [['0.2', true]])
  assert.equal(controller.views.size, 1, '复制合计不能结束截图')
})

test('非法选区、未认领会话和任意文本不能调用 OCR 或复制接口', async () => {
  let reads = 0
  const { controller, window, crops, copies } = fixture(async () => { reads++; return recognized })
  await assert.rejects(controller.recognizeNumbers(window, { ...selection, x: -1 }), /选区/)
  for (const value of ['NaN', '1+2', '<script>', '', {}, 1]) await assert.rejects(controller.copyTotal(window, value), /结果无效/)
  controller.claimedId = null
  await assert.rejects(controller.recognizeNumbers(window, selection), /会话已结束/)
  await assert.rejects(controller.copyTotal(window, '10.2'), /结果无效/)
  assert.equal(reads, 0); assert.deepEqual(crops, []); assert.deepEqual(copies, [])
})

test('同一窗口只执行一个 OCR，结束会话后迟到结果被丢弃', async () => {
  let finish!: (result: CaptureOcrText[]) => void
  const { controller, window, copies } = fixture(() => new Promise(resolve => { finish = resolve }))
  const pending = controller.recognizeNumbers(window, selection)
  await assert.rejects(controller.recognizeNumbers(window, selection), /正在识别/)
  controller.views.clear()
  finish(recognized)
  await assert.rejects(pending, /会话已结束/)
  assert.deepEqual(copies, [])
})
