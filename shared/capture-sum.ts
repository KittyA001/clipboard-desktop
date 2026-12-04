import type { CaptureNumberReview, CaptureOcrText, CaptureSelection, CaptureSumEntry } from './types'

// 仅接受明确的十进制与标准千分位，不猜测逗号小数、科学计数或 OCR 错字。
export function normalizeDecimal(input: string): string | null {
  let value = input.normalize('NFKC').replace(/[−‒–﹣]/g, '-').trim()
  if (value.length === 0 || value.length > 120) return null
  if (/^\(.*\)$/.test(value)) value = `-${value.slice(1, -1).trim()}`
  if (!/^[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)$/.test(value)) return null
  const negative = value.startsWith('-')
  const [integer, fraction = ''] = value.replace(/^[+-]/, '').replaceAll(',', '').split('.')
  if (integer.length + fraction.length > 80 || fraction.length > 30) return null
  const whole = integer.replace(/^0+(?=\d)/, '') || '0'
  const decimal = fraction.replace(/0+$/, '')
  const sign = negative && (whole !== '0' || decimal.length > 0) ? '-' : ''
  return `${sign}${whole}${decimal.length === 0 ? '' : `.${decimal}`}`
}

// 用整数与小数位数运算，保持十进制精度和大整数，不引入额外计算库。
export function calculateCaptureTotal(entries: CaptureSumEntry[]): { total: string | null; count: number } {
  const included = entries.filter(entry => entry.included)
  const values = included.map(entry => normalizeDecimal(entry.value))
  if (values.some(value => value === null)) return { total: null, count: included.length }
  const scale = Math.max(0, ...values.map(value => value!.split('.')[1]?.length ?? 0))
  let sum = 0n
  for (const value of values) {
    const [whole, fraction = ''] = value!.replace(/^-/, '').split('.')
    const integer = BigInt(whole + fraction.padEnd(scale, '0'))
    sum += value!.startsWith('-') ? -integer : integer
  }
  const digits = (sum < 0n ? -sum : sum).toString().padStart(scale + 1, '0')
  const fraction = scale === 0 ? '' : digits.slice(-scale).replace(/0+$/, '')
  const whole = scale === 0 ? digits : digits.slice(0, -scale)
  return { total: `${sum < 0n ? '-' : ''}${whole}${fraction.length === 0 ? '' : `.${fraction}`}`, count: included.length }
}

// 只保留完整且格式有效的数字，不从文字、单位或混杂符号中截取数值。
export function captureNumberEntries(readings: CaptureOcrText[]): CaptureSumEntry[] {
  const entries: CaptureSumEntry[] = []
  for (const reading of readings) {
    const text = reading.text.normalize('NFKC').replace(/[−‒–﹣]/g, '-').trim()
    const value = normalizeDecimal(text)
    if (value === null) continue
    let review: CaptureNumberReview | null = null
    const date = /\d{1,4}\s*[-/.]\s*\d{1,2}\s*[-/.]\s*\d{1,4}|\d{1,2}:\d{2}|\d{2,4}\s*年|\d{1,2}\s*月\s*\d{1,2}\s*日/
    if (date.test(text) || date.test(reading.line)) continue
    if (/^[+-]?0\d/.test(text) || /^\d{8,}$/.test(text) || /编号|编码|单号|电话|订单号|(?:\bID\b|\bcode\b|\bNo\.)/i.test(reading.line)) review = 'identifier'
    if (review === null && reading.confidence < 0.7) review = 'confidence'
    entries.push({ id: `number-${entries.length}`, original: reading.text, value, included: review === null, review, bounds: reading.bounds })
    if (entries.length > 500) throw new Error('数字过多，请缩小选区后重试。')
  }
  return entries.sort((a, b) => Math.abs(a.bounds!.y - b.bounds!.y) < Math.min(a.bounds!.height, b.bounds!.height) / 2 ? a.bounds!.x - b.bounds!.x : a.bounds!.y - b.bounds!.y)
}

// 裁剪只使用本次会话原图，分别取整两条边以兼容 Retina 和非整数缩放。
export function captureSumPixelRect(value: unknown, image: { width: number; height: number }, display: { width: number; height: number }): CaptureSelection {
  if (value === null || typeof value !== 'object') throw new Error('合计选区无效。')
  const rect = value as CaptureSelection
  if (![rect.x, rect.y, rect.width, rect.height].every(number => typeof number === 'number' && Number.isFinite(number)) || rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0 || rect.x + rect.width > display.width || rect.y + rect.height > display.height) throw new Error('合计选区无效。')
  const x = Math.round(rect.x * image.width / display.width), y = Math.round(rect.y * image.height / display.height)
  const width = Math.max(1, Math.round((rect.x + rect.width) * image.width / display.width) - x)
  const height = Math.max(1, Math.round((rect.y + rect.height) * image.height / display.height) - y)
  if (x + width > image.width || y + height > image.height || width * height > 40_000_000) throw new Error('选区过大或过小，请调整后重试。')
  return { x, y, width, height }
}
