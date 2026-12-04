import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import ExcelJS from 'exceljs'
import * as table from '../shared/capture-table'
import { createCaptureWorkbook } from '../electron/main/capture-table-export'
import * as captureSum from '../shared/capture-sum'
import { translate } from '../shared/i18n'
import type { CaptureOcrText, CaptureTable, CaptureTableOcr } from '../shared/types'

// 所有识别结果、图片、系统窗口和写入均使用内存数据。
const word = (text: string, x: number, y: number, width = .1): CaptureOcrText => ({ text, line: text, confidence: 1, bounds: { x, y, width, height: .04 } })
const data = (readings: CaptureOcrText[], columns: number[] = [], rows: number[] = []): CaptureTableOcr => ({ readings, columns, rows, width: 1000, height: 500 })
const grid = data([word('商品', .1, .05), word('金额', .6, .05), word('USB', .1, .25), word('Cable', .22, .25), word('换行', .1, .32), word('12.50', .6, .25), word('00123', .1, .65)], [0, .5, 1], [0, .2, .5, .6, 1])

test('网格表格保留空白行、空白单元格、中文及同一单元格内的多词和换行', () => {
  assert.deepEqual(table.captureTable(grid), { gridDetected: true, cells: [['商品', '金额'], ['USB Cable\n换行', '12.50'], ['', ''], ['00123', '']] })
})

test('无边框表格按位置推断行列，缺少中间单元格时不向左挤压', () => {
  const result = table.captureTable(data([word('Name', .05, .05), word('Price', .45, .05), word('Count', .8, .05), word('USB', .05, .25, .06), word('Cable', .12, .25), word('10', .8, .25)]))
  assert.deepEqual(result, { gridDetected: false, cells: [['Name', 'Price', 'Count'], ['USB Cable', '', '10']] })
  assert.throws(() => table.captureTable(data([])), /未识别到表格/)
})

test('裁掉表格外边框时保留边缘文字，不能遗漏首末行列', () => {
  const result = table.captureTable(data([word('左上', .05, .02), word('中间', .4, .4), word('右下', .8, .8)], [.3, .7], [.3, .7]))
  assert.deepEqual(result.cells, [['左上', '', ''], ['', '中间', ''], ['', '', '右下']])
})

test('表格 IPC 校验拒绝非矩形、空白、非文本、控制字符及超量内容', () => {
  for (const value of [null, [], [[]], [['']], [['A'], ['B', 'C']], [[1]], [['a\0b']], [['x'.repeat(4001)]], Array.from({ length: 501 }, () => ['A']), [Array(101).fill('A')]]) assert.throws(() => table.validateTableCells(value), /表格内容无效/)
  assert.throws(() => table.validateTableCells(Array.from({ length: 201 }, () => Array(100).fill('A'))), /过大/)
  const cells = [[' 字符 ', '']]
  assert.deepEqual(table.validateTableCells(cells), cells)
  assert.notEqual(table.validateTableCells(cells), cells)
  assert.equal(table.tableClipboardText([['A\tB', '两行\n文字', '"quoted"'], ['=HYPERLINK("https://example.com")', '-10.5', '+SUM(A1)']]), '"A\tB"\t"两行\n文字"\t"""quoted"""\n"\'=HYPERLINK(""https://example.com"")"\t-10.5\t\'+SUM(A1)')
})

test('真实 xlsx 可重新读取，数字可计算、编号和长整数不丢精度，公式原文不被执行', async () => {
  const input = [['商品', '金额', '编号', '长整数', '原文'], ['USB Cable\n中文', '12.50', '00123', '12345678901234567', '=SUM(A1:A2)'], ['', '-10.25', '100', '0.1234567890123456', '@text']]
  const bytes = await createCaptureWorkbook(input)
  assert.equal(bytes.subarray(0, 2).toString(), 'PK')
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(new Uint8Array(bytes).buffer)
  const sheet = workbook.worksheets[0]
  assert.equal(sheet.rowCount, 3)
  assert.equal(sheet.columnCount, 5)
  assert.equal(sheet.getCell('A2').value, input[1][0])
  assert.equal(sheet.getCell('B2').value, 12.5)
  assert.equal(sheet.getCell('B2').numFmt, '0.00')
  assert.equal(sheet.getCell('B3').value, -10.25)
  assert.equal(sheet.getCell('C2').value, '00123')
  assert.equal(sheet.getCell('D2').value, '12345678901234567')
  assert.equal(sheet.getCell('D3').value, '0.1234567890123456')
  assert.equal(sheet.getCell('E2').value, '=SUM(A1:A2)')
  assert.equal(sheet.getCell('E2').type, ExcelJS.ValueType.String)
  assert.equal(sheet.getCell('A2').alignment.wrapText, true)
})

// 运行真实控制器，保存面板与文件写入模拟为可观察的内存调用。
function fixture(recognize: () => Promise<CaptureTableOcr> = async () => grid) {
  const source = readFileSync(new URL('../electron/main/capture.ts', import.meta.url), 'utf8')
    .replaceAll('import.meta.url', '"file:///unused/capture.js"').replaceAll('import.meta.dirname', '"/unused"').replace(/\brequire\b/g, 'nativeRequire')
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const copies: unknown[] = [], crops: unknown[] = [], writes: unknown[] = []
  const state = { canceled: false, failWrite: false, dialogs: 0 }
  const window = { id: 1, isDestroyed: () => false }
  const capture = { window, session: { width: 2000, height: 1000, displayWidth: 1000, displayHeight: 500 }, image: {
    crop(rect: unknown) { crops.push(rect); return { toPNG: () => Buffer.from('frozen-original') } }
  } }
  interface Controller {
    views: Map<number, typeof capture>; claimedId: number | null; exporting: boolean
    recognizeTable(view: typeof window, selection: unknown): Promise<CaptureTable>
    copyTable(view: typeof window, value: unknown): Promise<void>
    saveTable(view: typeof window, value: unknown): Promise<boolean>
  }
  const exports: { CaptureController?: new (options: unknown) => Controller } = {}
  const modules: Record<string, unknown> = {
    electron: { app: { isPackaged: false, getAppPath: () => '/unused' }, dialog: { async showSaveDialog(parent: unknown) { assert.equal(parent, window); state.dialogs++; return { canceled: state.canceled, filePath: '/chosen/table.xlsx' } } } },
    'node:crypto': {}, 'node:module': { createRequire: () => (path: string) => path.endsWith('capture-ocr.node') ? { recognizeTable: (bytes: Buffer) => { assert.equal(bytes.toString(), 'frozen-original'); return recognize() } } : {} },
    'node:fs/promises': { async writeFile(path: string, bytes: Buffer) { if (state.failWrite) throw new Error('write failed'); writes.push([path, bytes.subarray(0, 2).toString()]) } },
    'node:path': { join }, 'node:timers/promises': {}, '../../shared/i18n': { translate }, '../../shared/pin': {}, './capture-image': {}, './scroll-capture': {},
    '../../shared/capture-sum': captureSum, '../../shared/capture-translation': {}, '../../shared/capture-table': table, './capture-table-export': { createCaptureWorkbook }
  }
  runInNewContext(compiled, { exports, Buffer, process: { platform: 'darwin' }, console, setTimeout, clearTimeout,
    require(name: string) { assert.ok(name in modules, `未模拟的模块：${name}`); return modules[name] }
  })
  const controller = new exports.CaptureController!({ store: { getSettings: () => ({ language: 'zh-CN', screenshotDirectory: '/chosen' }) }, monitor: { async outputText(text: string, record: boolean) { copies.push([text, record]) } } })
  controller.views.set(1, capture); controller.claimedId = 1
  return { controller, window, copies, crops, writes, state }
}
const selection = { x: 10.25, y: 20.5, width: 90, height: 60 }

test('表格识别只裁剪冻结原图，主动复制才入库，保存成功/取消/失败均保留截图', async () => {
  const { controller, window, crops, copies, writes, state } = fixture()
  const result = await controller.recognizeTable(window, selection)
  assert.deepEqual(crops, [{ x: 21, y: 41, width: 180, height: 120 }])
  assert.deepEqual(copies, [])
  await controller.copyTable(window, [['校正文字', '00123']])
  assert.deepEqual(copies, [['校正文字\t00123', true]])
  state.canceled = true
  assert.equal(await controller.saveTable(window, result.cells), false)
  assert.deepEqual(writes, [])
  state.canceled = false; state.failWrite = true
  await assert.rejects(controller.saveTable(window, result.cells), /write failed/)
  assert.equal(controller.exporting, false)
  state.failWrite = false
  assert.equal(await controller.saveTable(window, result.cells), true)
  assert.deepEqual(writes, [['/chosen/table.xlsx', 'PK']])
  assert.equal(controller.views.size, 1)
  assert.equal(copies.length, 1, '保存不复制或入库')
})

test('非法会话/选区/表格不能识别或弹保存框，关闭后的迟到结果被丢弃', async () => {
  const current = fixture()
  await assert.rejects(current.controller.recognizeTable(current.window, { ...selection, x: -1 }), /选区无效/)
  await assert.rejects(current.controller.saveTable(current.window, [[1]]), /表格内容无效/)
  assert.equal(current.state.dialogs, 0)
  current.controller.claimedId = null
  await assert.rejects(current.controller.copyTable(current.window, [['A']]), /会话已结束/)
  await assert.rejects(current.controller.saveTable(current.window, [['A']]), /会话已结束/)
  let finish!: (value: CaptureTableOcr) => void
  const pending = fixture(() => new Promise(resolve => { finish = resolve }))
  const request = pending.controller.recognizeTable(pending.window, selection)
  await assert.rejects(pending.controller.recognizeTable(pending.window, selection), /正在识别表格/)
  pending.controller.views.clear(); finish(grid)
  await assert.rejects(request, /会话已结束/)
  assert.deepEqual(pending.copies, [])
})
