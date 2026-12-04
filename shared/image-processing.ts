// 限制画布和跨进程图片大小，避免异常尺寸耗尽内存。
export const IMAGE_MAX_SIDE = 16384
export const IMAGE_MAX_PIXELS = 40_000_000
export const IMAGE_MAX_BYTES = 64 * 1024 * 1024

export function validateImageDimensions(width: number, height: number): void {
  if (![width, height].every(value => Number.isInteger(value) && value >= 1 && value <= IMAGE_MAX_SIDE) || width * height > IMAGE_MAX_PIXELS) {
    throw new Error('图片宽高须为 1～16384 的整数，总像素不能超过 4000 万。')
  }
}
