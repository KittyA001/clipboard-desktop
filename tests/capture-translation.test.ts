import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import * as captureSum from '../shared/capture-sum'
import * as captureTranslation from '../shared/capture-translation'
import type { CaptureOcrText } from '../shared/types'

// 测试只处理内存中的生成文字和图片，窗口、翻译及剪贴板均不访问真实系统。
const reading = (text: string, x = 0, y = 0): CaptureOcrText => ({ text, line: text, confidence: 1, bounds: { x, y, width: .2, height: .1 } })
function fixture(recognize: () => Promise<CaptureOcrText[]>, available = true, allowCopy = false) {
  const source = readFileSync(new URL('../electron/main/capture.ts', import.meta.url), 'utf8')
    .replaceAll('import.meta.url', '"file:///unused/capture.js"').replaceAll('import.meta.dirname', '"/unused"').replace(/\brequire\b/g, 'nativeRequire')
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const copies: { text: string; record: boolean }[] = []
  const events: string[] = [], crops: unknown[] = [], translations: { text: string; bounds: unknown }[] = []
  const window = { id: 1, isDestroyed: () => false, isVisible: () => true, getBounds: () => ({ x: -1200, y: -200 }),
    setOpacity: (value: number) => { assert.equal(value, 0); events.push('transparent') }, hide: () => events.push('hide'), destroy() {} }
  const capture = { window, resolveReady() {}, session: { width: 2000, height: 1000, displayWidth: 1000, displayHeight: 500 }, image: {
    crop(rect: unknown) { crops.push(rect); return { toPNG: () => Buffer.from('frozen-original') } }
  } }
  interface Controller {
    views: Map<number, typeof capture>; claimedId: number | null
    extractText(view: typeof window, rect: unknown): Promise<string>
    copyExtractedText(view: typeof window, value: unknown): Promise<void>
    recognizeText(view: typeof window, rect: unknown): Promise<string>
    translateText(view: typeof window, token: unknown, bounds: unknown): number
    layoutTranslation(view: typeof window, token: unknown, bounds: unknown): number
    closeTranslation(view: typeof window): void
    cancel(): void
  }
  const exports: { CaptureController?: new (options: unknown) => Controller } = {}
  const modules: Record<string, unknown> = {
    electron: { app: { isPackaged: false, getAppPath: () => '/unused' } }, 'node:crypto': { randomUUID },
    'node:module': { createRequire: () => (path: string) => path.endsWith('capture-ocr.node') ? { recognizeText: (bytes: Buffer) => { assert.equal(bytes.toString(), 'frozen-original'); return recognize() } } : {} },
    'node:fs/promises': {}, 'node:path': { join }, 'node:timers/promises': {}, '../../shared/i18n': {}, '../../shared/pin': {}, './capture-image': {}, './scroll-capture': {}, '../../shared/capture-sum': captureSum, '../../shared/capture-translation': captureTranslation, '../../shared/capture-table': {}, './capture-table-export': {}
  }
  runInNewContext(compiled, { exports, process: { platform: 'darwin' }, console, setTimeout, clearTimeout,
    require(name: string) { assert.ok(name in modules, `未模拟的模块：${name}`); return modules[name] }
  })
  const controller = new exports.CaptureController!({ translationAvailable: () => available,
    translateText: (view: typeof window, text: string, bounds: unknown) => { assert.equal(view, window); events.push('translate'); translations.push({ text, bounds }); return 180 },
    layoutTranslation: () => 160, hideTranslation: () => events.push('close-translation'),
    monitor: { async outputText(text: string, record: boolean) { assert.ok(allowCopy, '识别和翻译不能自动复制或写入历史'); copies.push({ text, record }) } }
  })
  controller.views.set(1, capture); controller.claimedId = 1
  return { controller, window, capture, events, crops, translations, copies }
}
const panelBounds = { x: 200, y: 100, width: 538, height: 200 }
const selection = { x: 10.25, y: 20.5, width: 90, height: 60 }

test('截图文字按行整理中英文，空白和超长内容不能提交翻译', () => {
  assert.equal(captureTranslation.captureTranslationText([reading('第二行', 0, .3), reading('right', .4), reading('Left'), reading('  ')]), 'Left\nright\n第二行')
  assert.throws(() => captureTranslation.captureTranslationText([]), /未识别到文字/)
  assert.throws(() => captureTranslation.captureTranslationText([reading('🙂'.repeat(10_001))]), /文字过多/)
})

test('截图翻译只裁剪原图，一次性凭据确认后在截图内显示译文并保留会话，不写历史', async () => {
  const { controller, window, events, crops, translations } = fixture(async () => [reading('Hello world'), reading('测试文字', 0, .3)])
  const token = await controller.recognizeText(window, selection)
  assert.deepEqual(crops, [{ x: 21, y: 41, width: 180, height: 120 }])
  assert.deepEqual(events, [], '识别完成前保持截图，不提前显示译文')
  assert.throws(() => controller.translateText(window, 'wrong-token', panelBounds), /失效/)
  controller.translateText(window, token, panelBounds)
  assert.deepEqual(events, ['translate'])
  assert.equal(controller.views.size, 1)
  assert.equal(controller.claimedId, 1)
  assert.equal(translations[0].text, 'Hello world\n测试文字')
  assert.deepEqual({ ...translations[0].bounds as object }, panelBounds)
  assert.throws(() => controller.translateText(window, token, panelBounds), /失效/)
  assert.equal(controller.layoutTranslation(window, token, panelBounds), 160)
  controller.closeTranslation(window)
  assert.equal(controller.layoutTranslation(window, token, panelBounds), 0)
  assert.equal(controller.views.size, 1)
  assert.deepEqual(events, ['translate', 'close-translation'])
})

test('截图翻译失败、不可用、取消或旧任务迟到均不显示译文，重复识别令旧凭据失效', async () => {
  const empty = fixture(async () => [])
  await assert.rejects(empty.controller.recognizeText(empty.window, selection), /未识别到文字/)
  assert.equal(empty.controller.views.size, 1)
  assert.deepEqual(empty.events, [])
  const unsupported = fixture(async () => { assert.fail('不可用时不能执行识别') }, false)
  await assert.rejects(unsupported.controller.recognizeText(unsupported.window, selection), /macOS 15/)
  assert.deepEqual(unsupported.crops, [])
  const current = fixture(async () => [reading('Generated text')])
  const previous = await current.controller.recognizeText(current.window, selection)
  const token = await current.controller.recognizeText(current.window, selection)
  assert.throws(() => current.controller.translateText(current.window, previous, panelBounds), /失效/)
  current.controller.cancel()
  assert.throws(() => current.controller.translateText(current.window, token, panelBounds), /会话已结束/)
  assert.deepEqual(current.translations, [])
  let finish!: (result: CaptureOcrText[]) => void
  const pending = fixture(() => new Promise(resolve => { finish = resolve }))
  const request = pending.controller.recognizeText(pending.window, selection)
  await assert.rejects(pending.controller.recognizeText(pending.window, selection), /正在识别/)
  pending.controller.cancel(); finish([reading('Late text')])
  await assert.rejects(request, /会话已结束/)
  assert.deepEqual(pending.translations, [])
})


test('截图翻译面板不能越过当前截图边界，非法定位不消耗凭据或结束会话', async () => {
  const { controller, window, events } = fixture(async () => [reading('Generated text')])
  const token = await controller.recognizeText(window, selection)
  for (const bounds of [null, {}, { ...panelBounds, x: -1 }, { ...panelBounds, y: 400 }, { ...panelBounds, width: NaN }]) {
    assert.throws(() => controller.translateText(window, token, bounds), /内容无效/)
  }
  assert.equal(controller.views.size, 1)
  assert.deepEqual(events, [])
  assert.equal(controller.translateText(window, token, panelBounds), 180)
  controller.cancel()
  assert.equal(events[1], 'close-translation')
})


test('提取文字复用冻结原图且无需翻译服务，保留中英文换行，仅主动复制校正后的内容入库', async () => {
  const { controller, window, crops, copies, events } = fixture(async () => [reading('Hello world'), reading('测试文字', 0, .3)], false, true)
  assert.equal(await controller.extractText(window, selection), 'Hello world\n测试文字')
  assert.deepEqual(crops, [{ x: 21, y: 41, width: 180, height: 120 }])
  assert.deepEqual(copies, [])
  assert.deepEqual(events, [])
  const corrected = ' 校正后的文字\nEdited line '
  await controller.copyExtractedText(window, corrected)
  assert.deepEqual(copies, [{ text: corrected, record: true }])
  assert.equal(controller.views.size, 1)
  assert.equal(controller.claimedId, 1)
  assert.deepEqual(events, [], '提取与复制都不收起截图')
})

test('文字提取限制选区和并发，拒绝非法复制内容及结束会话，迟到识别不回填', async () => {
  const invalid = fixture(async () => { assert.fail('非法选区不能读取图片') }, false, true)
  await assert.rejects(invalid.controller.extractText(invalid.window, { ...selection, x: -1 }), /选区无效/)
  for (const value of [null, 12, '', ' \n ', 'bad\0text', '字'.repeat(20001)]) {
    await assert.rejects(invalid.controller.copyExtractedText(invalid.window, value), /提取的文字无效/)
  }
  invalid.controller.claimedId = 2
  await assert.rejects(invalid.controller.extractText(invalid.window, selection), /会话已结束/)
  await assert.rejects(invalid.controller.copyExtractedText(invalid.window, 'Text'), /提取的文字无效/)
  assert.deepEqual(invalid.copies, [])
  const empty = fixture(async () => [], false)
  await assert.rejects(empty.controller.extractText(empty.window, selection), /未识别到文字/)
  let finish!: (result: CaptureOcrText[]) => void
  const pending = fixture(() => new Promise(resolve => { finish = resolve }), false, true)
  const request = pending.controller.extractText(pending.window, selection)
  await assert.rejects(pending.controller.extractText(pending.window, selection), /正在识别/)
  pending.controller.cancel()
  finish([reading('Late text')])
  await assert.rejects(request, /会话已结束/)
  await assert.rejects(pending.controller.copyExtractedText(pending.window, 'Text'), /会话已结束/)
  assert.deepEqual(pending.copies, [])
})
