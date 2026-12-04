import type { NativeImage } from 'electron'

// 用无压缩 BMP 传递冻结画面，省去打开截图时的 PNG 压缩和 Base64 编解码。
export function encodeCaptureBitmap(image: NativeImage): Buffer<ArrayBuffer> {
  const { width, height } = image.getSize()
  const pixels = image.toBitmap()
  if (width <= 0 || height <= 0 || pixels.length !== width * height * 4) throw new Error('截图图片无效。')
  const header = Buffer.alloc(122)
  header.write('BM', 0, 'ascii')
  header.writeUInt32LE(header.length + pixels.length, 2)
  header.writeUInt32LE(header.length, 10)
  header.writeUInt32LE(108, 14)
  header.writeInt32LE(width, 18)
  // 负高度表示从上往下排列，与 NativeImage 和画布的像素顺序一致。
  header.writeInt32LE(-height, 22)
  header.writeUInt16LE(1, 26)
  header.writeUInt16LE(32, 28)
  header.writeUInt32LE(3, 30)
  header.writeUInt32LE(pixels.length, 34)
  // NativeImage 使用 BGRA；显式声明通道掩码和 sRGB，保留颜色与透明度。
  header.writeUInt32LE(0x00ff0000, 54)
  header.writeUInt32LE(0x0000ff00, 58)
  header.writeUInt32LE(0x000000ff, 62)
  header.writeUInt32LE(0xff000000, 66)
  header.writeUInt32LE(0x73524742, 70)
  return Buffer.concat([header, pixels])
}
