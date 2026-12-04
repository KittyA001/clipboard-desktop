import assert from 'node:assert/strict'
import { test } from 'node:test'
import { annotationTextFont, drawAnnotation, moveRect, moveTextAnnotation, pixelRect, rectBetween, resizeRect, resizeTextAnnotation, rotatePoint, rotateTextAnnotation, textAnnotationBounds, textAnnotationVisualBounds, type Annotation, type TextResizeHandle } from '../src/utils/capture'

// 不同屏幕缩放比例下，逻辑选区必须精确映射到原始图像像素。
test('反向框选和 Retina / 混合缩放屏幕裁剪保持像素边界', () => {
  const rect = rectBetween({ x: 100.25, y: 80.5 }, { x: 10.25, y: 20.5 })
  assert.deepEqual(rect, { x: 10.25, y: 20.5, width: 90, height: 60 })
  assert.deepEqual(pixelRect(rect, 2, 2), { x: 21, y: 41, width: 180, height: 120 })
  assert.deepEqual(pixelRect(rect, 1.25, 1.5), { x: 13, y: 31, width: 112, height: 90 })
  const current = { x: 10, y: 20, width: 100, height: 80 }
  const moved = moveRect(current, 0.5, 0.5, 500, 400)
  assert.equal(pixelRect(moved, 2, 2).x - pixelRect(current, 2, 2).x, 1)
})

test('移动和八方向缩放不越过屏幕，不生成零尺寸选区', () => {
  const rect = { x: 100, y: 100, width: 200, height: 150 }
  assert.deepEqual(moveRect(rect, -1000, 1000, 800, 600), { x: 0, y: 450, width: 200, height: 150 })
  assert.deepEqual(resizeRect(rect, -1000, -1000, 'nw', 800, 600), { x: 0, y: 0, width: 300, height: 250 })
  assert.deepEqual(resizeRect(rect, 1000, 1000, 'se', 800, 600), { x: 100, y: 100, width: 700, height: 500 })
  const tiny = resizeRect(rect, 1000, 1000, 'nw', 800, 600)
  assert.equal(tiny.width, 1)
  assert.equal(tiny.height, 1)
})

// 通过绘制指令验证样式区别、短箭头方向、颜色及快照不变。
test('四种线条分别绘制，空心箭头不填充，短箭头不反向越过起点', () => {
  const commands: { name: string; points: number[]; color: string }[] = []
  const context = {
    strokeStyle: '', fillStyle: '',
    save() {}, restore() {}, beginPath() {}, closePath() {},
    moveTo(x: number, y: number) { commands.push({ name: 'move', points: [x, y], color: '' }) },
    lineTo(x: number, y: number) { commands.push({ name: 'line', points: [x, y], color: '' }) },
    stroke(this: { strokeStyle: string }) { commands.push({ name: 'stroke', points: [], color: this.strokeStyle }) },
    fill(this: { fillStyle: string }) { commands.push({ name: 'fill', points: [], color: this.fillStyle }) }
  } as unknown as CanvasRenderingContext2D
  const annotation: Annotation = { tool: 'arrow', color: '#3985ef', size: 8, points: [{ x: 100, y: 100 }, { x: 103, y: 100 }], text: '' }
  const snapshot = structuredClone(annotation)
  for (const style of ['line', 'small-arrow', 'large-arrow', 'outline-arrow'] as const) {
    commands.length = 0
    drawAnnotation(context, { ...annotation, arrowStyle: style })
    const vertices = commands.filter(command => command.points.length > 0)
    assert.equal(vertices.length, style === 'line' ? 2 : 6)
    assert.ok(vertices.every(command => command.points[0] >= 100 && command.points[0] <= 103))
    assert.equal(commands.at(-1)!.name, style === 'line' || style === 'outline-arrow' ? 'stroke' : 'fill')
    assert.equal(commands.at(-1)!.color, '#3985ef')
    if (style === 'outline-arrow') assert.ok(commands.every(command => command.name !== 'fill'), '空心箭头内部不能被填充')
  }
  assert.deepEqual(annotation, snapshot)
  commands.length = 0
  drawAnnotation(context, { ...annotation, arrowStyle: 'large-arrow', points: [{ x: 3, y: 4 }, { x: 3, y: 4 }] })
  assert.ok(commands.every(command => command.points.every(Number.isFinite)), '零长度拖动不产生无效坐标')
})

// 验证导出使用独立文字属性，而不是把画笔粗细当成字号。
test('多行文字导出保留字体、字号、颜色、加粗、斜体及下划线', () => {
  const painted: unknown[][] = []
  const context = {
    font: '', fillStyle: '', strokeStyle: '', lineWidth: 1, textBaseline: '',
    save() {}, restore() {}, beginPath() {}, moveTo(...args: number[]) { painted.push(['move', ...args]) },
    lineTo(...args: number[]) { painted.push(['line', ...args]) }, stroke(this: { strokeStyle: string }) { painted.push(['underline', this.strokeStyle]) },
    measureText(value: string) { return { width: value.length * 16, fontBoundingBoxAscent: 24, fontBoundingBoxDescent: 8 } },
    fillText(this: { font: string; fillStyle: string }, value: string, x: number, y: number) { painted.push(['text', value, x, y, this.font, this.fillStyle]) }
  } as unknown as CanvasRenderingContext2D
  const annotation: Annotation = { id: 'text', tool: 'text', points: [{ x: 160, y: 120 }], text: '中文\nHello', color: '#123456', size: 1, textStyle: { fontFamily: 'Arial', fontSize: 32, bold: true, italic: true, underline: true } }
  drawAnnotation(context, annotation)
  const lines = painted.filter(value => value[0] === 'text')
  assert.equal(lines.length, 2)
  assert.equal(lines[0][2], 160)
  assert.ok(Math.abs(Number(lines[1][3]) - Number(lines[0][3]) - 32 * 1.35) < 0.000001)
  assert.equal(lines[0][4], 'italic 700 32px Arial')
  assert.equal(lines[0][5], '#123456')
  assert.equal(painted.filter(value => value[0] === 'underline').length, 2)
  assert.equal(annotationTextFont(annotation.textStyle!), 'italic 700 32px Arial')
})

test('文字尺寸、拖动边界和历史快照在换行后保持正确', () => {
  const context = { save() {}, restore() {}, measureText: (value: string) => ({ width: value.length * 12 }) } as unknown as CanvasRenderingContext2D
  const annotation: Annotation = { id: 'text', tool: 'text', points: [{ x: 130, y: 100 }], text: 'Hello\n文字', color: '#f00', size: 3, textStyle: { fontFamily: 'Arial', fontSize: 20, bold: false, italic: false, underline: false } }
  assert.deepEqual(textAnnotationBounds(context, annotation), { x: 130, y: 100, width: 62, height: 54 })
  const bounds = { x: 100, y: 80, width: 400, height: 300 }
  const moved = moveTextAnnotation(context, annotation, 999, 999, bounds)
  assert.deepEqual(moved.points[0], { x: 438, y: 326 })
  assert.deepEqual(moveTextAnnotation(context, annotation, -999, -999, bounds).points[0], { x: 100, y: 80 })
  assert.deepEqual(annotation.points[0], { x: 130, y: 100 })
  assert.equal(moved.id, annotation.id)
  assert.deepEqual(moved.textStyle, annotation.textStyle)
})

// 用与字号成比例的字体度量核对旋转后的对角锚点，覆盖三个缩放入口。
test('三个角缩放保持旋转角度和对角锚点，不修改原始标注', () => {
  const context = { font: '', save() {}, restore() {}, measureText(this: { font: string }, value: string) { return { width: value.length * Number(this.font.match(/([\d.]+)px/)![1]) * 0.6 } } } as unknown as CanvasRenderingContext2D
  const annotation: Annotation = { id: 'text', tool: 'text', points: [{ x: 250, y: 180 }], text: '文字\nHello', color: '#f00', size: 3, rotation: 37, textStyle: { fontFamily: 'Arial', fontSize: 24, bold: false, italic: false, underline: false } }
  const snapshot = structuredClone(annotation)
  const anchor = (value: Annotation, handle: TextResizeHandle) => {
    const rect = textAnnotationBounds(context, value)
    return rotatePoint({ x: rect.x + (handle.includes('w') ? rect.width : 0), y: rect.y + (handle.includes('n') ? rect.height : 0) }, { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }, value.rotation!)
  }
  for (const handle of ['nw', 'sw', 'se'] as const) {
    const rect = textAnnotationBounds(context, annotation)
    const local = { x: handle.includes('w') ? -rect.width : rect.width, y: handle.includes('n') ? -rect.height : rect.height }
    const delta = rotatePoint(local, { x: 0, y: 0 }, 37)
    const resized = resizeTextAnnotation(context, annotation, handle, delta.x, delta.y)
    assert.equal(resized.textStyle!.fontSize, 48)
    assert.equal(resized.rotation, 37)
    assert.ok(Math.hypot(anchor(resized, handle).x - anchor(annotation, handle).x, anchor(resized, handle).y - anchor(annotation, handle).y) < 0.000001)
    const smaller = resizeTextAnnotation(context, annotation, handle, -delta.x * 0.5, -delta.y * 0.5)
    assert.equal(smaller.textStyle!.fontSize, 12)
    assert.equal(resizeTextAnnotation(context, annotation, handle, -delta.x * 10, -delta.y * 10).textStyle!.fontSize, 8)
    assert.equal(resizeTextAnnotation(context, annotation, handle, delta.x * 20, delta.y * 20).textStyle!.fontSize, 144)
  }
  assert.deepEqual(annotation, snapshot)
})

test('文字绕中心旋转、Shift 角度吸附及旋转后移动边界保持正确', () => {
  const context = { save() {}, restore() {}, measureText: () => ({ width: 100 }) } as unknown as CanvasRenderingContext2D
  const annotation: Annotation = { tool: 'text', points: [{ x: 180, y: 150 }], text: '文字', color: '#f00', size: 3, rotation: 0, textStyle: { fontFamily: 'Arial', fontSize: 24, bold: false, italic: false, underline: false } }
  const rect = textAnnotationBounds(context, annotation), center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
  const start = { x: center.x, y: center.y - 100 }
  const rotated = rotateTextAnnotation(context, annotation, start, { x: center.x + 100, y: center.y }, false)
  assert.equal(rotated.rotation, 90)
  assert.deepEqual(rotated.points, annotation.points)
  assert.equal(rotateTextAnnotation(context, annotation, start, rotatePoint(start, center, 22), true).rotation, 15)
  assert.equal(rotateTextAnnotation(context, { ...annotation, rotation: 170 }, start, rotatePoint(start, center, 30), false).rotation, -160)
  const bounds = { x: 100, y: 80, width: 400, height: 300 }
  const moved = moveTextAnnotation(context, rotated, 999, 999, bounds)
  const visual = textAnnotationVisualBounds(context, moved)
  assert.ok(Math.abs(visual.x + visual.width - 500) < 0.000001)
  assert.ok(Math.abs(visual.y + visual.height - 380) < 0.000001)
  assert.equal(annotation.rotation, 0)
})

test('旋转文字导出使用与操作框相同的中心与角度', () => {
  const transforms: unknown[][] = []
  const context = {
    font: '', save() { transforms.push(['save']) }, restore() { transforms.push(['restore']) }, beginPath() {},
    translate(...values: number[]) { transforms.push(['translate', ...values]) }, rotate(value: number) { transforms.push(['rotate', value]) },
    measureText: () => ({ width: 70, fontBoundingBoxAscent: 20, fontBoundingBoxDescent: 4 }), fillText() { transforms.push(['text']) }
  } as unknown as CanvasRenderingContext2D
  const annotation: Annotation = { tool: 'text', points: [{ x: 160, y: 120 }], text: '文字', color: '#f00', size: 3, rotation: 90, textStyle: { fontFamily: 'Arial', fontSize: 24, bold: false, italic: false, underline: false } }
  const rect = textAnnotationBounds(context, annotation)
  transforms.length = 0
  drawAnnotation(context, annotation)
  assert.deepEqual(transforms.filter(value => value[0] === 'translate' || value[0] === 'rotate'), [['translate', 160 + rect.width / 2, 120 + rect.height / 2], ['rotate', Math.PI / 2], ['translate', -160 - rect.width / 2, -120 - rect.height / 2]])
  assert.ok(transforms.findIndex(value => value[0] === 'rotate') < transforms.findIndex(value => value[0] === 'text'))
  assert.equal(transforms.at(-1)![0], 'restore')
})
