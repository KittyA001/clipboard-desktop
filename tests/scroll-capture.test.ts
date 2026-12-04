import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ScrollStitcher, validateScrollCrop } from '../shared/scroll-capture'

// 生成带独特行纹理的像素文档，测试不读取真实屏幕或剪贴板。
const width = 180, height = 240
function documentPixels(rows: number): Uint8Array {
  const pixels = new Uint8Array(width * rows * 4)
  let seed = 81231
  for (let y = 0; y < rows; y++) for (let x = 0; x < width; x++) {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5
    const value = y % 24 < 5 ? 255 : 30 + (seed >>> 0) % 210
    const offset = (y * width + x) * 4
    pixels.set([value, value, value, 255], offset)
  }
  return pixels
}
const source = documentPixels(1200)
const frame = (top: number): Uint8Array => source.slice(top * width * 4, (top + height) * width * 4)

test('手动纵向滚动去除重复部分，输出逐像素等于原始文档，不缩放或重复插入', () => {
  const stitcher = new ScrollStitcher(width, height)
  assert.equal(stitcher.add(frame(0)).height, height)
  for (const top of [30, 85, 170, 300, 440]) {
    const result = stitcher.add(frame(top))
    assert.equal(result.status, 'appended')
    assert.equal(result.height, top + height)
  }
  assert.deepEqual(stitcher.finish(), source.slice(0, (440 + height) * width * 4))
  const before = stitcher.progress.height
  assert.equal(stitcher.add(frame(440)).status, 'unchanged')
  assert.equal(stitcher.progress.height, before)
})

test('向上滚动和无重叠画面不能破坏结果，返回原底部后仍可继续拼接', () => {
  const stitcher = new ScrollStitcher(width, height)
  stitcher.add(frame(0)); stitcher.add(frame(100))
  assert.equal(stitcher.add(frame(50)).status, 'reverse')
  assert.equal(stitcher.progress.height, 340)
  assert.equal(stitcher.add(frame(900)).status, 'unmatched')
  assert.equal(stitcher.progress.height, 340)
  assert.equal(stitcher.add(frame(150)).status, 'appended')
  assert.deepEqual(stitcher.finish(), source.slice(0, 390 * width * 4))
})

test('无特征画面不猜测位移，尺寸变化和非法裁剪被拒绝', () => {
  const stitcher = new ScrollStitcher(width, height)
  const white = new Uint8Array(width * height * 4).fill(255)
  stitcher.add(white)
  assert.equal(stitcher.add(white).status, 'unchanged')
  const changed = white.slice(); changed.fill(200)
  assert.equal(stitcher.add(changed).status, 'unmatched')
  assert.throws(() => stitcher.add(new Uint8Array(10)), /尺寸发生变化/)
  for (const crop of [null, {}, { x: -1, y: 0, width: 10, height: 10 }, { x: 0, y: 0, width: 0, height: 10 }, { x: .5, y: 0, width: 10, height: 10 }, { x: 0, y: 0, width: width + 1, height: 10 }]) assert.throws(() => validateScrollCrop(crop, width, height), /裁剪范围无效/)
  assert.deepEqual(validateScrollCrop({ x: 2, y: 3, width: 40, height: 80 }, width, height), { x: 2, y: 3, width: 40, height: 80 })
})

test('达到高度上限后停止增加，之前已采集的像素仍可输出', () => {
  const stitcher = new ScrollStitcher(width, height)
  const pixels = documentPixels(21_000)
  let top = 0
  while (stitcher.progress.status !== 'limit') {
    const result = stitcher.add(pixels.slice(top * width * 4, (top + height) * width * 4))
    assert.ok(result.status === 'ready' || result.status === 'appended' || result.status === 'limit', result.status)
    if (result.status === 'limit') break
    top += 150
  }
  assert.ok(stitcher.progress.height <= 20_000)
  assert.equal(stitcher.finish().length, width * stitcher.progress.height * 4)
})

test('固定分页栏只保留在末尾，变化的链接提示不会夹进连续正文', () => {
  const stitcher = new ScrollStitcher(width, height)
  const footer = 44, bodyHeight = height - footer, stride = width * 4
  function withFooter(top: number): Uint8Array {
    const pixels = frame(top)
    for (let y = bodyHeight; y < height; y++) for (let x = 0; x < width; x++) {
      const value = x < 64 ? (y > height - 14 ? 130 + (x + top) % 50 : 248) : 110 + (x * 17 + y * 13) % 136
      pixels.set([value, value, value, 255], (y * width + x) * 4)
    }
    return pixels
  }
  stitcher.add(withFooter(0))
  for (const top of [38, 87, 139, 188]) {
    const progress = stitcher.add(withFooter(top))
    assert.equal(progress.status, 'appended')
    assert.equal(progress.height, height + top)
  }
  const result = stitcher.finish()
  const wrongPixel = result.subarray(0, (bodyHeight + 188) * stride).findIndex((value, index) => value !== source[index])
  assert.equal(wrongPixel, -1, `正文在第 ${Math.floor(wrongPixel / stride)} 行出现断层`)
  assert.deepEqual(result.subarray((bodyHeight + 188) * stride), withFooter(188).subarray(bodyHeight * stride))
})

test('密集复核能识别落在稀疏采样列之间的细文字，继续对齐正文', () => {
  const wide = 760, stride = wide * 4
  const pixels = new Uint8Array(stride * 420).fill(255)
  // 细纹理放在首个稀疏采样列之前，但仍在密集采样范围内。
  let seed = 613
  for (let y = 0; y < 420; y++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    for (let x = 31; x <= 34; x++) {
      const index = y * stride + x * 4
      pixels.fill(30 + (seed >>> 24) % 180, index, index + 3)
    }
  }
  const stitcher = new ScrollStitcher(wide, height)
  stitcher.add(pixels.subarray(0, height * stride))
  for (const top of [23, 48, 81]) {
    const result = stitcher.add(pixels.subarray(top * stride, (top + height) * stride))
    assert.equal(result.height, top + height)
  }
  assert.deepEqual(stitcher.finish(), pixels.subarray(0, (81 + height) * stride))
})
