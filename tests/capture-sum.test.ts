import assert from 'node:assert/strict'
import { test } from 'node:test'
import { calculateCaptureTotal, captureNumberEntries, captureSumPixelRect, normalizeDecimal } from '../shared/capture-sum'
import type { CaptureOcrText, CaptureSumEntry } from '../shared/types'

// 生成识别数据覆盖实际业务格式，不调用系统剪贴板、录屏或外部应用。
const reading = (text: string, confidence = 1, line = text): CaptureOcrText => ({ text, line, confidence, bounds: { x: 20, y: 30, width: 50, height: 20 } })
const values = (numbers: string[]): CaptureSumEntry[] => numbers.map((value, index) => ({ id: String(index), original: value, value, included: true, review: null, bounds: null }))

test('小数、负数、抵消、大整数及重复数字都精确求和', () => {
  for (const [numbers, expected] of [
    [['10', '0.2', '0', '0'], '10.2'], [['0.1', '0.2'], '0.3'],
    [['-1.2', '0.2'], '-1'], [['-0.1', '0.1'], '0'], [['2', '2', '2'], '6'],
    [['9007199254740993', '0.00000000000000000001'], '9007199254740993.00000000000000000001'],
    [['1,234.50', '(20.25)', '＋０.７５'], '1215']
  ] as [string[], string][]) assert.equal(calculateCaptureTotal(values(numbers)).total, expected)
  assert.deepEqual(calculateCaptureTotal([]), { total: '0', count: 0 })
})

test('无效已选值阻止复制结果，排除后才重新计算；输入不执行表达式', () => {
  const entries = values(['0.1', '1,23'])
  assert.deepEqual(calculateCaptureTotal(entries), { total: null, count: 2 })
  entries[1].included = false
  assert.deepEqual(calculateCaptureTotal(entries), { total: '0.1', count: 1 })
  entries[1].value = '0.2'; entries[1].included = true
  assert.deepEqual(calculateCaptureTotal(entries), { total: '0.3', count: 2 })
  for (const invalid of ['', ' ', 'NaN', 'Infinity', '1e3', '1+2', '1.2.3', '12,34', '1,000,00', 'alert(1)', '9'.repeat(81), '0.' + '1'.repeat(31)]) assert.equal(normalizeDecimal(invalid), null)
  assert.equal(normalizeDecimal('−0.000'), '0')
})

test('只保留完整数字，混杂字符、百分比、货币、单位和日期不显示或参与合计', () => {
  const entries = captureNumberEntries([
    reading('1,234.50'), reading('-20.25'), reading('(12.50)'), reading('25%'), reading('2026-11-02'),
    reading('A123'), reading('00123'), reading('13800138000'), reading('10kg'), reading('1,23'), reading('0.5', 0.5), reading('吨'), reading('O'),
    reading('‡.1Ž'), reading('#4‡##'), reading('￥1,234.50'), reading('100元'), reading('10USD'), reading('1+2'), reading('1e3')
  ])
  assert.equal(entries.length, 6)
  assert.equal(entries[0].original, '1,234.50')
  assert.equal(entries[0].value, '1234.5')
  assert.deepEqual(calculateCaptureTotal(entries), { total: '1201.75', count: 3 })
  assert.deepEqual(entries.slice(3).map(entry => entry.review), ['identifier', 'identifier', 'confidence'])
  assert.ok(entries.slice(3).every(entry => !entry.included))
  entries[5].included = true
  assert.equal(calculateCaptureTotal(entries).total, '1202.25', '不确定的纯数字仍可手动确认计入')
  assert.equal(captureNumberEntries([reading('123', 1, '订单号 123')])[0].included, false)
  assert.deepEqual(captureNumberEntries([reading('2026', 1, '2026 年 11 月 2 日')]), [])
})

test('Retina 与非整数缩放裁剪分别取整边界，越界与非法选区不进入识别', () => {
  const selection = { x: 10.25, y: 20.5, width: 90, height: 60 }
  assert.deepEqual(captureSumPixelRect(selection, { width: 1600, height: 1200 }, { width: 800, height: 600 }), { x: 21, y: 41, width: 180, height: 120 })
  assert.deepEqual(captureSumPixelRect(selection, { width: 1000, height: 900 }, { width: 800, height: 600 }), { x: 13, y: 31, width: 112, height: 90 })
  for (const invalid of [null, {}, { ...selection, x: -1 }, { ...selection, width: 0 }, { ...selection, x: NaN }, { ...selection, x: 799 }, { ...selection, y: Infinity }]) assert.throws(() => captureSumPixelRect(invalid, { width: 1600, height: 1200 }, { width: 800, height: 600 }), /选区/)
})
