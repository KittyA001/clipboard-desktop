import type { ImageOutputFormat } from '../../shared/types'
import { IMAGE_MAX_BYTES, validateImageDimensions } from '../../shared/image-processing'

// 浏览器本地解码保留 EXIF 方向，释放旧位图由调用方负责。
export async function decodeProcessingImage(blob: Blob): Promise<ImageBitmap> {
  if (blob.size === 0 || blob.size > IMAGE_MAX_BYTES) throw new Error('请选择不超过 64 MB 的 PNG 或 JPEG 图片。')
  const header = new Uint8Array(await blob.slice(0, 8).arrayBuffer())
  const png = [137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => header[index] === value)
  const jpeg = header[0] === 255 && header[1] === 216 && header[2] === 255
  if (!png && !jpeg) throw new Error('请选择不超过 64 MB 的 PNG 或 JPEG 图片。')
  let bitmap: ImageBitmap
  try { bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' }) }
  catch { throw new Error('图片无法读取，请选择其他图片。') }
  try { validateImageDimensions(bitmap.width, bitmap.height) }
  catch (reason) { bitmap.close(); throw reason }
  return bitmap
}

// 高质量缩放后重新编码；JPEG 不支持透明度，显式使用白色底色。
export async function processImage(bitmap: ImageBitmap, width: number, height: number, format: ImageOutputFormat, quality: number): Promise<Blob> {
  validateImageDimensions(width, height)
  if (!Number.isInteger(quality) || quality < 10 || quality > 100) throw new Error('图片处理参数无效。')
  const canvas = document.createElement('canvas')
  canvas.width = width; canvas.height = height
  try {
    const context = canvas.getContext('2d')
    if (context === null) throw new Error('图片处理失败，请减小尺寸后重试。')
    if (format === 'jpeg') { context.fillStyle = '#fff'; context.fillRect(0, 0, width, height) }
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'high'
    context.drawImage(bitmap, 0, 0, width, height)
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, `image/${format}`, quality / 100))
    if (blob === null || blob.type !== `image/${format}`) throw new Error('图片处理失败，请减小尺寸后重试。')
    if (blob.size > IMAGE_MAX_BYTES) throw new Error('处理后的图片超过 64 MB，请减小尺寸或降低质量。')
    return blob
  } finally { canvas.width = 0; canvas.height = 0 }
}
