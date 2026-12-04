import type { CaptureOcrText, CaptureTable, CaptureTableOcr } from './types'

// 限制预览和导出规模，避免大选区或非法 IPC 占满内存。
export const TABLE_MAX_ROWS = 500
export const TABLE_MAX_COLUMNS = 100
export const TABLE_MAX_CELLS = 20_000

// 界面可编辑原文，主进程仍独立校验矩形结构、字符及总量。
export function validateTableCells(value: unknown): string[][] {
  if (!Array.isArray(value) || value.length === 0 || value.length > TABLE_MAX_ROWS) throw new Error('表格内容无效或过大，请缩小选区后重试。')
  const width = Array.isArray(value[0]) ? value[0].length : 0
  if (width === 0 || width > TABLE_MAX_COLUMNS || value.length * width > TABLE_MAX_CELLS) throw new Error('表格内容无效或过大，请缩小选区后重试。')
  let length = 0
  for (const row of value) {
    if (!Array.isArray(row) || row.length !== width) throw new Error('表格内容无效或过大，请缩小选区后重试。')
    for (const cell of row) {
      if (typeof cell !== 'string' || cell.length > 4000 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(cell)) throw new Error('表格内容无效或过大，请缩小选区后重试。')
      length += cell.length
    }
  }
  if (length > 1_000_000 || !value.some(row => row.some((cell: string) => cell.trim().length > 0))) throw new Error('表格内容无效或过大，请缩小选区后重试。')
  return value.map(row => [...row])
}

// 同行碎片先按横向排列；同一单元格内保留词间空格，多行内容保留换行。
function cellText(words: CaptureOcrText[]): string {
  const ordered = [...words].sort((a, b) => Math.abs(a.bounds.y - b.bounds.y) < Math.min(a.bounds.height, b.bounds.height) * .55
    ? a.bounds.x - b.bounds.x : a.bounds.y - b.bounds.y)
  return ordered.reduce((text, word, index) => {
    if (index === 0) return word.text.trim()
    const previous = ordered[index - 1]
    const sameLine = Math.abs(word.bounds.y - previous.bounds.y) < Math.min(word.bounds.height, previous.bounds.height) * .55
    return text + (sameLine ? ' ' : '\n') + word.text.trim()
  }, '')
}

// 网格线明确时按真实单元格归位，空白行列与单元格内换行均保留。
function gridTable(data: CaptureTableOcr, readings: CaptureOcrText[]): CaptureTable | null {
  if (data.columns.length < 2 || data.rows.length < 2) return null
  // 选区可能裁掉最外侧边框，边界外仍有文字时补上选区边缘，避免漏掉首末行列。
  const columns = [...data.columns], rows = [...data.rows]
  const xs = readings.map(word => word.bounds.x + word.bounds.width / 2), ys = readings.map(word => word.bounds.y + word.bounds.height / 2)
  if (Math.min(...xs) < columns[0]) columns.unshift(0)
  if (Math.max(...xs) > columns.at(-1)!) columns.push(1)
  if (Math.min(...ys) < rows[0]) rows.unshift(0)
  if (Math.max(...ys) > rows.at(-1)!) rows.push(1)
  const width = columns.length - 1, height = rows.length - 1
  if (width > TABLE_MAX_COLUMNS || height > TABLE_MAX_ROWS || width * height > TABLE_MAX_CELLS) throw new Error('表格内容无效或过大，请缩小选区后重试。')
  const buckets: CaptureOcrText[][][] = Array.from({ length: height }, () => Array.from({ length: width }, () => []))
  for (const word of readings) {
    const x = word.bounds.x + word.bounds.width / 2, y = word.bounds.y + word.bounds.height / 2
    const col = columns.findIndex((edge, index) => index < width && x >= edge && x <= columns[index + 1])
    const row = rows.findIndex((edge, index) => index < height && y >= edge && y <= rows[index + 1])
    if (col >= 0 && row >= 0) buckets[row][col].push(word)
  }
  if (!buckets.some(row => row.some(words => words.length > 0))) return null
  return { cells: buckets.map(row => row.map(cellText)), gridDetected: true }
}

// 无边框表格按文本基线分行，再用间隔最清晰的一行建立列位置，不猜测缺失文字。
export function captureTable(data: CaptureTableOcr): CaptureTable {
  const readings = data.readings.filter(word => word.text.trim().length > 0 && word.bounds.width > 0 && word.bounds.height > 0)
  if (readings.length === 0) throw new Error('未识别到表格文字，请调整选区后重试。')
  const grid = gridTable(data, readings)
  if (grid !== null) { validateTableCells(grid.cells); return grid }
  const lines: CaptureOcrText[][] = []
  for (const word of [...readings].sort((a, b) => a.bounds.y + a.bounds.height / 2 - b.bounds.y - b.bounds.height / 2)) {
    const previous = lines.at(-1)
    const anchor = previous?.[0]
    if (anchor !== undefined && Math.abs(anchor.bounds.y + anchor.bounds.height / 2 - word.bounds.y - word.bounds.height / 2) <= Math.max(anchor.bounds.height, word.bounds.height) * .55) previous!.push(word)
    else lines.push([word])
  }
  if (lines.length > TABLE_MAX_ROWS) throw new Error('表格内容无效或过大，请缩小选区后重试。')
  const rows = lines.map(line => {
    const cells: CaptureOcrText[][] = []
    for (const word of line.sort((a, b) => a.bounds.x - b.bounds.x)) {
      const previous = cells.at(-1), last = previous?.at(-1)
      const gap = last === undefined ? Infinity : word.bounds.x - last.bounds.x - last.bounds.width
      if (last !== undefined && gap < Math.max(last.bounds.height, word.bounds.height) * data.height / data.width * .8) previous!.push(word)
      else cells.push([word])
    }
    return cells
  })
  const anchor = rows.reduce((best, row) => row.length > best.length ? row : best, rows[0])
  if (anchor.length > TABLE_MAX_COLUMNS || anchor.length * rows.length > TABLE_MAX_CELLS) throw new Error('表格内容无效或过大，请缩小选区后重试。')
  const boundaries = anchor.slice(0, -1).map((words, index) => (Math.max(...words.map(word => word.bounds.x + word.bounds.width)) + anchor[index + 1][0].bounds.x) / 2)
  const cells = rows.map(row => {
    const buckets: CaptureOcrText[][] = Array.from({ length: anchor.length }, () => [])
    for (const words of row) {
      const center = (words[0].bounds.x + Math.max(...words.map(word => word.bounds.x + word.bounds.width))) / 2
      const next = boundaries.findIndex(boundary => center < boundary)
      buckets[next === -1 ? anchor.length - 1 : next].push(...words)
    }
    return buckets.map(cellText)
  })
  validateTableCells(cells)
  return { cells, gridDetected: false }
}

// TSV 可直接粘贴到 Excel，带换行或制表符的单元格使用标准双引号转义。
export function tableClipboardText(value: unknown): string {
  return validateTableCells(value).map(row => row.map(cell => {
    // 公式式原文按文本粘贴，避免把识别内容作为公式执行。
    const text = /^\s*[=+@]/.test(cell) || /^\s*-\D/.test(cell) ? `'${cell}` : cell
    return /[\t\r\n"]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
  }).join('\t')).join('\n')
}
