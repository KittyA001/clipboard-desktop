import type { CaptureOcrText } from './types'

// 保留 OCR 原文与行结构，不猜字、不写入剪贴板；长文本要求缩小选区。
export function captureTranslationText(readings: CaptureOcrText[]): string {
  const lines = readings.filter(reading => reading.text.trim().length > 0).sort((a, b) =>
    Math.abs(a.bounds.y - b.bounds.y) < Math.min(a.bounds.height, b.bounds.height) / 2
      ? a.bounds.x - b.bounds.x : a.bounds.y - b.bounds.y)
  const text = lines.map(line => line.text.trim()).join('\n')
  if (text.length === 0) throw new Error('未识别到文字，请调整选区后重试。')
  if (text.length > 20_000) throw new Error('文字过多，请缩小选区后重试。')
  return text
}
