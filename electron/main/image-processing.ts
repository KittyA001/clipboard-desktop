import { nativeImage } from 'electron'
import { basename, parse } from 'node:path'
import type { ImageExportRequest, ImageOutputFormat } from '../../shared/types'
import { IMAGE_MAX_BYTES, validateImageDimensions } from '../../shared/image-processing'

// 主进程校验真实编码和解码尺寸，不信任界面提交的扩展名或尺寸。
export function readProcessedImage(value: unknown): { bytes: Buffer; format: ImageOutputFormat; name: string; width: number; height: number } {
  if (value === null || typeof value !== 'object') throw new Error('图片处理结果无效。')
  const request = value as ImageExportRequest
  if (!(request.data instanceof Uint8Array) || request.data.byteLength === 0 || request.data.byteLength > IMAGE_MAX_BYTES ||
      !['png', 'jpeg'].includes(request.format) || typeof request.name !== 'string' || request.name.trim().length === 0 || request.name.length > 200 || request.name.includes('\0')) {
    throw new Error('图片处理结果无效。')
  }
  const bytes = Buffer.from(request.data)
  const validHeader = request.format === 'png'
    ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
  if (!validHeader) throw new Error('图片处理结果无效。')
  const image = nativeImage.createFromBuffer(bytes)
  if (image.isEmpty()) throw new Error('图片处理结果无效。')
  const { width, height } = image.getSize()
  validateImageDimensions(width, height)
  const name = `${parse(basename(request.name)).name}-processed.${request.format === 'jpeg' ? 'jpg' : 'png'}`
  return { bytes, format: request.format, name, width, height }
}
