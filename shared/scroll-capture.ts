import type { CaptureSelection } from './types'

// 第一版仅纵向拼接，控制输出尺寸和原始像素内存。
export const SCROLL_MAX_HEIGHT = 20_000
export const SCROLL_MAX_PIXELS = 40_000_000
export type ScrollMatchStatus = 'ready' | 'appended' | 'unchanged' | 'unmatched' | 'reverse' | 'limit'
export interface ScrollProgress { width: number; height: number; frames: number; status: ScrollMatchStatus }

// 输出裁剪只接受本次预览内的整数像素，不接受任意图像或路径。
export function validateScrollCrop(value: unknown, width: number, height: number): CaptureSelection {
  if (value === null || typeof value !== 'object') throw new Error('长截图裁剪范围无效。')
  const rect = value as CaptureSelection
  if (![rect.x, rect.y, rect.width, rect.height].every(Number.isInteger) || rect.x < 0 || rect.y < 0 || rect.width < 1 || rect.height < 1 || rect.x + rect.width > width || rect.y + rect.height > height) throw new Error('长截图裁剪范围无效。')
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
}

// 稀疏灰度采样避开左右滚动条，完整保留输出原图，仅用采样数据计算位移。
const SAMPLE_COLUMNS = 48
const DETAIL_COLUMNS = 192
function profile(pixels: Uint8Array, width: number, height: number, columns: number): Uint8Array {
  const values = new Uint8Array(columns * height)
  for (let y = 0; y < height; y++) for (let column = 0; column < columns; column++) {
    const x = Math.min(width - 1, Math.floor(width * (.04 + .92 * (column + .5) / columns)))
    const offset = (y * width + x) * 4
    values[y * columns + column] = Math.round((pixels[offset] * 29 + pixels[offset + 1] * 150 + pixels[offset + 2] * 77) / 256)
  }
  return values
}

// 固定控件在两帧中的同一位置保留相同边缘，从位移评分中排除这些边缘。
function stationaryEdges(previous: Uint8Array, current: Uint8Array, columns: number): Uint8Array {
  const fixed = new Uint8Array(current.length)
  for (let i = columns; i < current.length - columns; i++) {
    const left = i % columns === 0 ? i : i - 1
    const top = i - columns
    if (Math.abs(previous[i] - current[i]) <= 2 &&
        ((Math.abs(current[i] - current[left]) > 15 && Math.abs(previous[left] - current[left]) <= 2) ||
         (Math.abs(current[i] - current[top]) > 15 && Math.abs(previous[top] - current[top]) <= 2))) fixed[i] = 1
  }
  return fixed
}

// 用有纹理的像素比较重叠区，避免大片白底把错误位移的分数拉低。
function shiftScore(previous: Uint8Array, current: Uint8Array, fixed: Uint8Array, height: number, shift: number, samples: number, columns: number): { score: number; texture: number } {
  const margin = Math.max(3, Math.floor(height * .05))
  const from = Math.max(margin, margin - shift), to = Math.min(height - margin, height - margin - shift)
  const rows: { difference: number; texture: number }[] = []
  for (let row = 0; row < samples; row++) {
    const y = Math.min(to - 1, from + Math.floor((to - from) * (row + .5) / samples))
    let difference = 0, texture = 0
    for (let column = 1; column < columns - 1; column++) {
      const a = (y + shift) * columns + column, b = y * columns + column
      if (fixed[a] || fixed[b]) continue
      const edge = Math.abs(previous[a] - previous[a - 1]) + Math.abs(current[b] - current[b - 1]) +
        Math.abs(previous[a] - previous[a - columns]) + Math.abs(current[b] - current[b - columns])
      if (edge <= 18) continue
      texture++
      difference += Math.abs(previous[a] - current[b]) + Math.abs(previous[a - 1] - current[b - 1]) * .25
    }
    if (texture > 0) rows.push({ difference, texture })
  }
  // 被固定底栏或提示覆盖的行允许成为离群值，仍需足量正文行给出一致证据。
  if (rows.length < 4) return { score: 255, texture: 0 }
  rows.sort((a, b) => a.difference / a.texture - b.difference / b.texture)
  let difference = 0, texture = 0
  for (let index = 0; index < Math.ceil(rows.length * .65); index++) {
    difference += rows[index].difference
    texture += rows[index].texture
  }
  // 密集复核仍给少数有差异的行一点权重，区分边框相同但文字不同的重复行。
  const penalty = columns === DETAIL_COLUMNS
    ? rows.reduce((sum, row) => sum + Math.min(20, row.difference / row.texture), 0) / rows.length * .2 : 0
  return { score: difference / texture + penalty, texture }
}

// 从底部找连续的固定边缘，同时要求其不符合已经确认的滚动位移。
function fixedFooter(previous: Uint8Array, current: Uint8Array, fixed: Uint8Array, height: number, shift: number): number {
  let first = height, evidence = 0, gap = 0
  for (let y = height - 2; y >= Math.max(shift + 1, Math.floor(height * .6)); y--) {
    let fixedCount = 0, movingCount = 0
    // 用上一帧同位置与按位移回看得到的当前行比较，底端仍有重叠证据。
    for (let column = 1; column < SAMPLE_COLUMNS - 1; column++) {
      const a = y * SAMPLE_COLUMNS + column, b = a - shift * SAMPLE_COLUMNS
      if (fixed[a] && Math.abs(previous[a] - current[b]) > 10) fixedCount++
      else if (!fixed[a] && Math.abs(previous[a] - previous[a - 1]) > 15 && Math.abs(previous[a] - current[b]) <= 2) movingCount++
    }
    if (fixedCount >= 2 && fixedCount > movingCount) { first = y; evidence++; gap = 0 }
    else if (movingCount >= 3 || (evidence > 0 && ++gap > Math.max(8, Math.floor(height * .025)))) break
  }
  return evidence >= 3 ? height - first : 0
}

// 匹配失败和向上滚动均不改动已拼接画面；回到已采集底部后可继续向下滚动。
export class ScrollStitcher {
  private previous: Uint8Array | null = null
  private previousDetail: Uint8Array | null = null
  private readonly pieces: Uint8Array[] = []
  private totalHeight = 0
  private footer = new Uint8Array(0)
  private frameCount = 0
  private status: ScrollMatchStatus = 'ready'

  constructor(readonly width: number, readonly height: number) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 80 || height < 100 || height > SCROLL_MAX_HEIGHT || width * height > SCROLL_MAX_PIXELS) throw new Error('长截图选区过小或过大，请重新选择。')
  }

  get progress(): ScrollProgress { return { width: this.width, height: this.totalHeight, frames: this.frameCount, status: this.status } }

  add(pixels: Uint8Array): ScrollProgress {
    if (pixels.length !== this.width * this.height * 4) throw new Error('长截图画面尺寸发生变化，请重新截图。')
    if (this.status === 'limit') return this.progress
    const current = profile(pixels, this.width, this.height, SAMPLE_COLUMNS)
    const detail = profile(pixels, this.width, this.height, DETAIL_COLUMNS)
    if (this.previous === null) {
      this.previous = current
      this.previousDetail = detail
      this.pieces.push(pixels.slice())
      this.totalHeight = this.height
      this.frameCount = 1
      return this.progress
    }
    const previousDetail = this.previousDetail!
    if (previousDetail.every((value, index) => Math.abs(value - detail[index]) <= 2)) { this.status = 'unchanged'; return this.progress }
    const fixed = stationaryEdges(this.previous, current, SAMPLE_COLUMNS)
    const detailFixed = stationaryEdges(previousDetail, detail, DETAIL_COLUMNS)
    const maxShift = this.height - Math.max(64, Math.ceil(this.height * .2))
    const step = Math.max(1, Math.floor(this.height / 700))
    const candidates: { shift: number; score: number; texture: number }[] = []
    // 细文字可能完全落在稀疏采样之间，此时从密集样本搜索候选位移。
    const sparseChanged = this.previous.some((value, index) => Math.abs(value - current[index]) > 2)
    for (let shift = -maxShift; shift <= maxShift; shift += step) {
      const score = sparseChanged
        ? shiftScore(this.previous, current, fixed, this.height, shift, 30, SAMPLE_COLUMNS)
        : shiftScore(previousDetail, detail, detailFixed, this.height, shift, 30, DETAIL_COLUMNS)
      candidates.push({ shift, ...score })
    }
    candidates.sort((a, b) => a.score - b.score || Math.abs(a.shift) - Math.abs(b.shift))
    // 在少量优选位置附近逐像素复核，避免 Retina 小位移被粗采样跳过。
    const refined = new Map<number, { shift: number; score: number; texture: number }>()
    for (const candidate of candidates.slice(0, 16)) for (let shift = Math.max(-maxShift, candidate.shift - step); shift <= Math.min(maxShift, candidate.shift + step); shift++) {
      if (!refined.has(shift)) refined.set(shift, { shift, ...shiftScore(previousDetail, detail, detailFixed, this.height, shift, 80, DETAIL_COLUMNS) })
    }
    const ranked = [...refined.values()].sort((a, b) => a.score - b.score)
    const best = ranked[0]
    const alternative = ranked.find(value => Math.abs(value.shift - best.shift) > 4)
    if (best.score > 7 || best.texture < 16 || (alternative !== undefined && alternative.score - best.score < .2)) {
      this.status = 'unmatched'
      return this.progress
    }
    if (best.shift < 0) { this.status = 'reverse'; return this.progress }
    if (best.shift <= 1) { this.status = 'unchanged'; return this.progress }
    const nextHeight = this.totalHeight + best.shift
    if (nextHeight > SCROLL_MAX_HEIGHT || nextHeight * this.width > SCROLL_MAX_PIXELS || this.frameCount >= 300) {
      this.status = 'limit'
      return this.progress
    }
    const stride = this.width * 4
    const previousFooter = this.footer.length / stride
    const bottom = Math.max(previousFooter, fixedFooter(this.previous, current, fixed, this.height, best.shift))
    const end = this.height - bottom
    if (end < best.shift) { this.status = 'unmatched'; return this.progress }
    // 将首次识别到的固定底栏从已提交内容移出，只在最终图的末尾保留一次。
    let trim = (bottom - previousFooter) * stride
    while (trim > 0) {
      const last = this.pieces.pop()!
      if (last.length > trim) this.pieces.push(last.subarray(0, last.length - trim))
      trim -= last.length
    }
    this.pieces.push(pixels.slice((end - best.shift) * stride, end * stride))
    this.footer = pixels.slice(end * stride)
    this.previous = current
    this.previousDetail = detail
    this.totalHeight = nextHeight
    this.frameCount++
    this.status = 'appended'
    return this.progress
  }

  // 只在完成时分配最终连续像素，采集期间仅保留新增条带与上一帧采样。
  finish(): Uint8Array<ArrayBuffer> {
    if (this.frameCount === 0) throw new Error('尚未读取到长截图画面，请重试。')
    const result = new Uint8Array(this.width * this.totalHeight * 4)
    let offset = 0
    for (const piece of this.pieces) { result.set(piece, offset); offset += piece.length }
    result.set(this.footer, offset)
    return result
  }
}
