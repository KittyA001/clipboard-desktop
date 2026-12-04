import { createHash } from 'node:crypto'
import type { EntryKind } from '../../shared/types'

// 保留每个剪贴板项目及其原生格式，二进制不经过文本转换。
export interface PasteboardItem {
  representations: { type: string; data: Buffer }[]
}

export interface ClipboardSnapshot {
  changeCount: number
  concealed: boolean
  items: PasteboardItem[]
  text: string
  filePaths: string[]
  preview: { bytes: Buffer; width: number; height: number } | null
}

// JSON 只在本地存盘，base64 可无损还原 Word、Excel 等私有格式。
interface StoredPayload {
  version: 1
  items: { representations: { type: string; data: string }[] }[]
}

export function encodePayload(items: PasteboardItem[]): Buffer {
  const payload: StoredPayload = {
    version: 1,
    items: items.map(item => ({
      representations: item.representations.map(({ type, data }) => ({ type, data: data.toString('base64') }))
    }))
  }
  return Buffer.from(JSON.stringify(payload), 'utf8')
}

export function decodePayload(bytes: Buffer): PasteboardItem[] {
  const payload = JSON.parse(bytes.toString('utf8')) as StoredPayload
  if (payload.version !== 1 || !Array.isArray(payload.items)) throw new Error('这条记录的原始格式数据无效。')
  return payload.items.map(item => ({
    representations: item.representations.map(({ type, data }) => ({ type, data: Buffer.from(data, 'base64') }))
  }))
}

// 同样的文字、不同的表格或排版应保留为不同历史。
export function payloadHash(kind: EntryKind, payload: Buffer): string {
  return createHash('sha256').update(kind).update(payload).digest('hex')
}

export function snapshotKind(snapshot: ClipboardSnapshot): EntryKind | null {
  if (snapshot.filePaths.length > 0) return 'file'
  const formats = snapshot.items.flatMap(item => item.representations.map(rep => rep.type))
  if (formats.some(type => /html|rtf|pdf|microsoft|openxml|openoffice|webarchive/i.test(type))) return 'rich'
  if (snapshot.preview !== null) return 'image'
  if (snapshot.text.length > 0) return 'text'
  return formats.length > 0 ? 'rich' : null
}
