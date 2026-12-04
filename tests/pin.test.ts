import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PIN_RESIZE_HANDLES, resizePinBounds } from '../shared/pin'

// 八个入口保留图片比例，对边中心或对角始终留在原位。
test('贴图八方向缩放保持比例、锚点和负坐标', () => {
  const original = { width: 220, height: 160 }
  const bounds = { x: -800, y: -50, ...original }
  for (const handle of PIN_RESIZE_HANDLES) {
    const horizontal = handle.includes('w') ? -1 : handle.includes('e') ? 1 : 0
    const vertical = handle.includes('n') ? -1 : handle.includes('s') ? 1 : 0
    const result = resizePinBounds(bounds, original, handle, horizontal * 22, vertical * 16)
    assert.ok(Math.abs(result.zoom - 1.1) < 0.000001)
    assert.equal(result.bounds.width, 242)
    assert.equal(result.bounds.height, 176)
    const anchor = (value: typeof bounds) => ({ x: value.x + value.width * (1 - horizontal) / 2, y: value.y + value.height * (1 - vertical) / 2 })
    assert.deepEqual(anchor(result.bounds), anchor(bounds))
  }
  assert.deepEqual(bounds, { x: -800, y: -50, width: 220, height: 160 })
})

test('贴图缩放限制极值，奇数尺寸只产生整数窗口边界', () => {
  const original = { width: 221, height: 159 }
  const bounds = { x: 17, y: -29, ...original }
  assert.equal(resizePinBounds(bounds, original, 'se', -10000, -10000).zoom, 0.1)
  assert.equal(resizePinBounds(bounds, original, 'se', 10000, 10000).zoom, 4)
  for (const handle of PIN_RESIZE_HANDLES) {
    const result = resizePinBounds(bounds, original, handle, 12.5, -7.25)
    assert.ok(Object.values(result.bounds).every(Number.isInteger))
    assert.ok(Math.abs(result.bounds.width - original.width * result.zoom) <= 0.5)
    assert.ok(Math.abs(result.bounds.height - original.height * result.zoom) <= 0.5)
  }
})
