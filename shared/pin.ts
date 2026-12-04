// 阴影预留透明空间，图片本身仍保持截图选区的原位和逻辑尺寸。
export const PIN_SHADOW_PADDING = 32

// 图片四边和四角均可缩放，始终保留原始比例。
export const PIN_RESIZE_HANDLES = ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'] as const
export type PinResizeHandle = typeof PIN_RESIZE_HANDLES[number]
interface PinBounds { x: number; y: number; width: number; height: number }

// 以对边中心或对角为锚点，屏幕坐标允许为负数。
export function resizePinBounds(bounds: PinBounds, original: { width: number; height: number }, handle: PinResizeHandle, dx: number, dy: number): { bounds: PinBounds; zoom: number } {
  const horizontal = handle.includes('w') ? -1 : handle.includes('e') ? 1 : 0
  const vertical = handle.includes('n') ? -1 : handle.includes('s') ? 1 : 0
  const zoomDelta = horizontal === 0 ? vertical * dy / original.height : vertical === 0 ? horizontal * dx / original.width
    : (horizontal * dx * original.width + vertical * dy * original.height) / (original.width ** 2 + original.height ** 2)
  const zoom = Math.max(0.1, Math.min(4, bounds.width / original.width + zoomDelta))
  const width = Math.max(1, Math.round(original.width * zoom)), height = Math.max(1, Math.round(original.height * zoom))
  return { zoom, bounds: {
    x: Math.round(bounds.x + (bounds.width - width) * (1 - horizontal) / 2),
    y: Math.round(bounds.y + (bounds.height - height) * (1 - vertical) / 2), width, height
  } }
}
