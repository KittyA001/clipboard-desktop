// 编辑坐标使用屏幕逻辑像素，导出时才转换为图片实际像素。
export interface Point { x: number; y: number }
export interface CaptureRect extends Point { width: number; height: number }
// 形状入口分别支持实心面、矩形边框和圆形边框。
export type ShapeTool = 'filled-rectangle' | 'rectangle' | 'ellipse'
export type DrawingTool = ShapeTool | 'arrow' | 'pen' | 'text' | 'mosaic'
export type EditorTool = 'select' | DrawingTool
// 四种线条共用起止点，样式保存在标注中供撤销和导出还原。
export type ArrowStyle = 'line' | 'small-arrow' | 'large-arrow' | 'outline-arrow'
// 点涂沿指针路径连续打码，框选覆盖整个矩形。
export type MosaicMode = 'brush' | 'area'
// 文字属性与画笔粗细独立，预览、编辑和导出使用相同的字体信息。
export interface TextStyle { fontFamily: string; fontSize: number; bold: boolean; italic: boolean; underline: boolean }
export const DEFAULT_TEXT_STYLE: TextStyle = { fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif', fontSize: 24, bold: false, italic: false, underline: false }
export interface Annotation { id?: string; tool: DrawingTool; color: string; size: number; points: Point[]; text: string; textStyle?: TextStyle; rotation?: number; arrowStyle?: ArrowStyle; mosaicMode?: MosaicMode }
// 马赛克始终读取冻结原图，避免预览和裁剪导出的采样位置不一致。
export interface MosaicSource { image: HTMLCanvasElement; scaleX: number; scaleY: number }
// 右上角用于删除，其余三个角执行等比缩放。
export type TextResizeHandle = 'nw' | 'sw' | 'se'

export function annotationTextStyle(annotation: Annotation): TextStyle {
  return annotation.textStyle ?? { ...DEFAULT_TEXT_STYLE, fontSize: 14 + annotation.size * 3 }
}

export function annotationTextFont(style: TextStyle): string {
  return `${style.italic ? 'italic' : 'normal'} ${style.bold ? '700' : '400'} ${style.fontSize}px ${style.fontFamily}`
}

// Canvas 字体度量与页面行高保持一致，换行和字体切换后仍能原位导出。
export function textAnnotationBounds(context: CanvasRenderingContext2D, annotation: Annotation): CaptureRect {
  const style = annotationTextStyle(annotation)
  context.save()
  context.font = annotationTextFont(style)
  const width = Math.max(style.fontSize * 0.65, ...annotation.text.split('\n').map(line => context.measureText(line).width)) + 2
  context.restore()
  return { ...annotation.points[0], width: Math.ceil(width), height: Math.ceil(annotation.text.split('\n').length * style.fontSize * 1.35) }
}

// 旋转坐标以文字中心为原点，页面操作框与 Canvas 导出共用同一角度。
export function rotatePoint(point: Point, center: Point, degrees: number): Point {
  const angle = degrees * Math.PI / 180, cosine = Math.cos(angle), sine = Math.sin(angle)
  const x = point.x - center.x, y = point.y - center.y
  return { x: center.x + x * cosine - y * sine, y: center.y + x * sine + y * cosine }
}

// 旋转后按可见外接矩形限制移动，避免文字边缘被拖出截图选区。
export function textAnnotationVisualBounds(context: CanvasRenderingContext2D, annotation: Annotation): CaptureRect {
  const rect = textAnnotationBounds(context, annotation), angle = (annotation.rotation ?? 0) * Math.PI / 180
  const width = Math.abs(rect.width * Math.cos(angle)) + Math.abs(rect.height * Math.sin(angle))
  const height = Math.abs(rect.width * Math.sin(angle)) + Math.abs(rect.height * Math.cos(angle))
  return { x: rect.x + (rect.width - width) / 2, y: rect.y + (rect.height - height) / 2, width, height }
}

// 拖动只生成新标注，历史快照保持不变。
export function moveTextAnnotation(context: CanvasRenderingContext2D, annotation: Annotation, dx: number, dy: number, bounds: CaptureRect): Annotation {
  const rect = textAnnotationVisualBounds(context, annotation), origin = annotation.points[0]
  const x = clamp(rect.x + dx, bounds.x, Math.max(bounds.x, bounds.x + bounds.width - rect.width))
  const y = clamp(rect.y + dy, bounds.y, Math.max(bounds.y, bounds.y + bounds.height - rect.height))
  return { ...annotation, points: [{ x: origin.x + x - rect.x, y: origin.y + y - rect.y }] }
}

// 缩放沿文字局部对角线计算，实际字体度量变化后仍固定对角锚点。
export function resizeTextAnnotation(context: CanvasRenderingContext2D, annotation: Annotation, handle: TextResizeHandle, dx: number, dy: number): Annotation {
  const rect = textAnnotationBounds(context, annotation), style = annotationTextStyle(annotation)
  const rotation = annotation.rotation ?? 0, angle = rotation * Math.PI / 180
  const cosine = Math.cos(angle), sine = Math.sin(angle)
  const horizontal = handle.includes('w') ? -1 : 1, vertical = handle.includes('n') ? -1 : 1
  const localX = dx * cosine + dy * sine, localY = -dx * sine + dy * cosine
  const factor = 1 + (localX * horizontal * rect.width + localY * vertical * rect.height) / (rect.width ** 2 + rect.height ** 2)
  const fontSize = clamp(Math.round(style.fontSize * factor * 10) / 10, 8, 144)
  const next = { ...annotation, textStyle: { ...style, fontSize } }
  const resized = textAnnotationBounds(context, next)
  const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
  const anchor = rotatePoint({ x: rect.x + (horizontal < 0 ? rect.width : 0), y: rect.y + (vertical < 0 ? rect.height : 0) }, center, rotation)
  const offsetX = horizontal * resized.width / 2, offsetY = vertical * resized.height / 2
  return { ...next, points: [{ x: anchor.x + offsetX * cosine - offsetY * sine - resized.width / 2, y: anchor.y + offsetX * sine + offsetY * cosine - resized.height / 2 }] }
}

// 拖动旋转保持中心位置；按住 Shift 时吸附到 15 度，避免跨过正负 180 度时跳转。
export function rotateTextAnnotation(context: CanvasRenderingContext2D, annotation: Annotation, start: Point, end: Point, snap: boolean): Annotation {
  const rect = textAnnotationBounds(context, annotation)
  const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
  const delta = (Math.atan2(end.y - center.y, end.x - center.x) - Math.atan2(start.y - center.y, start.x - center.x)) * 180 / Math.PI
  let rotation = (annotation.rotation ?? 0) + delta
  if (snap) rotation = Math.round(rotation / 15) * 15
  rotation = Math.round((((rotation + 180) % 360 + 360) % 360 - 180) * 10) / 10
  return { ...annotation, rotation, points: annotation.points.map(point => ({ ...point })) }
}

export function clamp(value: number, min: number, max: number): number { return Math.max(min, Math.min(max, value)) }

export function rectBetween(start: Point, end: Point): CaptureRect {
  return { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y) }
}

export function moveRect(rect: CaptureRect, dx: number, dy: number, width: number, height: number): CaptureRect {
  return { ...rect, x: clamp(rect.x + dx, 0, width - rect.width), y: clamp(rect.y + dy, 0, height - rect.height) }
}

export function resizeRect(rect: CaptureRect, dx: number, dy: number, handle: string, width: number, height: number): CaptureRect {
  let left = rect.x, top = rect.y, right = rect.x + rect.width, bottom = rect.y + rect.height
  if (handle.includes('w')) left = clamp(left + dx, 0, right - 1)
  if (handle.includes('e')) right = clamp(right + dx, left + 1, width)
  if (handle.includes('n')) top = clamp(top + dy, 0, bottom - 1)
  if (handle.includes('s')) bottom = clamp(bottom + dy, top + 1, height)
  return { x: left, y: top, width: right - left, height: bottom - top }
}

// 分别计算两条边，避免 Retina 小数坐标产生一像素缺口。
export function pixelRect(rect: CaptureRect, scaleX: number, scaleY: number): CaptureRect {
  const x = Math.round(rect.x * scaleX), y = Math.round(rect.y * scaleY)
  return { x, y, width: Math.max(1, Math.round((rect.x + rect.width) * scaleX) - x), height: Math.max(1, Math.round((rect.y + rect.height) * scaleY) - y) }
}

// 缓存逻辑尺寸的模糊底图，连续涂抹时无需逐帧模糊整张 Retina 原图。
const mosaicImages = new WeakMap<HTMLCanvasElement, { width: number; height: number; scaleX: number; scaleY: number; images: Map<number, HTMLCanvasElement> }>()
function blurredMosaicImage(source: MosaicSource, size: number): HTMLCanvasElement {
  let cache = mosaicImages.get(source.image)
  if (cache === undefined || cache.width !== source.image.width || cache.height !== source.image.height || cache.scaleX !== source.scaleX || cache.scaleY !== source.scaleY) {
    cache = { width: source.image.width, height: source.image.height, scaleX: source.scaleX, scaleY: source.scaleY, images: new Map() }
    mosaicImages.set(source.image, cache)
  }
  const radius = Math.max(2, size / 3)
  const cached = cache.images.get(radius)
  if (cached !== undefined) return cached
  const width = Math.ceil(source.image.width / source.scaleX), height = Math.ceil(source.image.height / source.scaleY)
  const padding = Math.ceil(radius * 3) + 2
  const padded = document.createElement('canvas')
  padded.width = width + padding * 2; padded.height = height + padding * 2
  const sampler = padded.getContext('2d')!
  sampler.drawImage(source.image, padding, padding, width, height)
  // 屏幕边缘使用相邻像素延伸，模糊后仍完全覆盖原图，不产生透明边。
  sampler.drawImage(source.image, 0, 0, 1, source.image.height, 0, padding, padding, height)
  sampler.drawImage(source.image, source.image.width - 1, 0, 1, source.image.height, padding + width, padding, padding, height)
  sampler.drawImage(source.image, 0, 0, source.image.width, 1, padding, 0, width, padding)
  sampler.drawImage(source.image, 0, source.image.height - 1, source.image.width, 1, padding, padding + height, width, padding)
  for (const x of [0, 1]) for (const y of [0, 1]) sampler.drawImage(source.image, x * (source.image.width - 1), y * (source.image.height - 1), 1, 1, x * (padding + width), y * (padding + height), padding, padding)
  const blurred = document.createElement('canvas')
  blurred.width = width; blurred.height = height
  const context = blurred.getContext('2d')!
  context.filter = `blur(${radius}px)`
  context.drawImage(padded, -padding, -padding)
  padded.width = 0
  if (cache.images.size === 3) cache.images.delete(cache.images.keys().next().value!)
  cache.images.set(radius, blurred)
  return blurred
}

// 点涂和框选共用冻结原图的模糊底图，裁剪、撤销与导出保持相同效果。
function drawMosaic(context: CanvasRenderingContext2D, annotation: Annotation, source: MosaicSource): void {
  const size = clamp(annotation.size, 8, 64)
  const region = rectBetween(annotation.points[0], annotation.points[annotation.points.length - 1])
  if (annotation.mosaicMode !== 'brush' && (region.width < 1 || region.height < 1)) return
  context.save()
  context.beginPath()
  if (annotation.mosaicMode === 'brush') {
    const radius = size / 2
    annotation.points.forEach((point, index) => {
      context.moveTo(point.x + radius, point.y); context.arc(point.x, point.y, radius, 0, Math.PI * 2)
      if (index === 0) return
      const previous = annotation.points[index - 1], dx = point.x - previous.x, dy = point.y - previous.y
      const distance = Math.hypot(dx, dy)
      if (distance === 0) return
      const x = -dy / distance * radius, y = dx / distance * radius
      context.moveTo(previous.x + x, previous.y + y); context.lineTo(previous.x - x, previous.y - y)
      context.lineTo(point.x - x, point.y - y); context.lineTo(point.x + x, point.y + y); context.closePath()
    })
  } else context.rect(region.x, region.y, region.width, region.height)
  context.clip()
  context.drawImage(blurredMosaicImage(source, size), 0, 0, source.image.width / source.scaleX, source.image.height / source.scaleY)
  context.restore()
}

// 预览和导出复用同一绘制函数，确保标注位置、样式和线宽一致。
export function drawAnnotation(context: CanvasRenderingContext2D, annotation: Annotation, mosaicSource?: MosaicSource): void {
  const start = annotation.points[0]
  if (start === undefined) return
  if (annotation.tool === 'mosaic') { if (mosaicSource !== undefined) drawMosaic(context, annotation, mosaicSource); return }
  const end = annotation.points[annotation.points.length - 1]
  context.save()
  context.strokeStyle = annotation.color
  context.fillStyle = annotation.color
  context.lineWidth = annotation.size
  context.lineCap = 'round'
  context.lineJoin = 'round'
  context.beginPath()
  if (annotation.tool === 'filled-rectangle') {
    context.fillRect(start.x, start.y, end.x - start.x, end.y - start.y)
  } else if (annotation.tool === 'rectangle') {
    context.strokeRect(start.x, start.y, end.x - start.x, end.y - start.y)
  } else if (annotation.tool === 'ellipse') {
    const rect = rectBetween(start, end)
    context.ellipse(rect.x + rect.width / 2, rect.y + rect.height / 2, Math.max(0.1, rect.width / 2), Math.max(0.1, rect.height / 2), 0, 0, Math.PI * 2)
    context.stroke()
  } else if (annotation.tool === 'arrow') {
    const angle = Math.atan2(end.y - start.y, end.x - start.x)
    const distance = Math.hypot(end.x - start.x, end.y - start.y)
    if ((annotation.arrowStyle === 'large-arrow' || annotation.arrowStyle === 'outline-arrow') && distance > 0) {
      const length = Math.min(14 + annotation.size * 3, distance * 0.65), halfHead = length * 0.55
      const halfShaft = halfHead * 0.5
      const local = (x: number, y: number): Point => ({ x: start.x + x * Math.cos(angle) - y * Math.sin(angle), y: start.y + x * Math.sin(angle) + y * Math.cos(angle) })
      const shape = [[0, 0], [distance - length, -halfShaft], [distance - length, -halfHead], [distance, 0], [distance - length, halfHead], [distance - length, halfShaft]]
      shape.forEach(([x, y], index) => { const point = local(x, y); index === 0 ? context.moveTo(point.x, point.y) : context.lineTo(point.x, point.y) })
      context.closePath()
      // 空心样式只描边，内部保留原截图；实心样式使用渐宽的箭身。
      if (annotation.arrowStyle === 'outline-arrow') { context.lineWidth = clamp(annotation.size * 0.5, 1, 3); context.stroke() }
      else context.fill()
    } else {
      const length = Math.min(9 + annotation.size * 2, distance * 0.6)
      const shaftEnd = annotation.arrowStyle === 'line' ? end : { x: end.x - length * 0.75 * Math.cos(angle), y: end.y - length * 0.75 * Math.sin(angle) }
      context.moveTo(start.x, start.y); context.lineTo(shaftEnd.x, shaftEnd.y); context.stroke()
      if (annotation.arrowStyle !== 'line') {
        context.beginPath()
        context.moveTo(end.x - length * Math.cos(angle - Math.PI / 6), end.y - length * Math.sin(angle - Math.PI / 6))
        context.lineTo(end.x, end.y)
        context.lineTo(end.x - length * Math.cos(angle + Math.PI / 6), end.y - length * Math.sin(angle + Math.PI / 6))
        context.lineTo(shaftEnd.x, shaftEnd.y)
        context.closePath(); context.fill()
      }
    }
  } else if (annotation.tool === 'pen') {
    context.moveTo(start.x, start.y)
    for (const point of annotation.points.slice(1)) context.lineTo(point.x, point.y)
    if (annotation.points.length === 1) context.lineTo(start.x + 0.1, start.y)
    context.stroke()
  } else {
    const style = annotationTextStyle(annotation)
    if (annotation.rotation !== undefined && annotation.rotation !== 0) {
      const rect = textAnnotationBounds(context, annotation)
      const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2
      context.translate(x, y); context.rotate(annotation.rotation * Math.PI / 180); context.translate(-x, -y)
    }
    const lineHeight = style.fontSize * 1.35
    context.font = annotationTextFont(style)
    context.textBaseline = 'alphabetic'
    const metrics = context.measureText('Mg')
    const ascent = metrics.fontBoundingBoxAscent, descent = metrics.fontBoundingBoxDescent
    const baseline = start.y + (lineHeight - ascent - descent) / 2 + ascent
    annotation.text.split('\n').forEach((line, index) => {
      const y = baseline + index * lineHeight
      context.fillText(line, start.x, y)
      if (style.underline && line.length > 0) {
        context.lineWidth = Math.max(1, style.fontSize / 16)
        context.beginPath(); context.moveTo(start.x, y + Math.max(1, style.fontSize * 0.08)); context.lineTo(start.x + context.measureText(line).width, y + Math.max(1, style.fontSize * 0.08)); context.stroke()
      }
    })
  }
  context.restore()
}
