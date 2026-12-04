import { parentPort } from 'node:worker_threads'
import { ScrollStitcher } from '../../shared/scroll-capture'

// 拼接运行在独立线程，不让匹配和最终图像分配阻塞 Electron 主进程。
let stitcher: ScrollStitcher | null = null
parentPort!.on('message', (request: { id: number; action: 'frame' | 'finish'; width?: number; height?: number; pixels?: Uint8Array }) => {
  try {
    if (request.action === 'frame') {
      if (stitcher === null) stitcher = new ScrollStitcher(request.width!, request.height!)
      if (request.width !== stitcher.width || request.height !== stitcher.height) throw new Error('长截图画面尺寸发生变化，请重新截图。')
      parentPort!.postMessage({ id: request.id, progress: stitcher.add(request.pixels!) })
    } else {
      if (stitcher === null) throw new Error('尚未读取到长截图画面，请重试。')
      const pixels = stitcher.finish()
      parentPort!.postMessage({ id: request.id, progress: stitcher.progress, pixels }, [pixels.buffer])
    }
  } catch (error) { parentPort!.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error) }) }
})
