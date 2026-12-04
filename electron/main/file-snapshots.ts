import { createHash, type Hash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, cp, lstat, mkdir, readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { ClipboardFile } from '../../shared/types'

// 对复制后的文件计算指纹，不依赖原路径、修改时间或文件名猜测内容。
async function hashTree(path: string, hash: Hash): Promise<{ byteSize: number; isDirectory: boolean }> {
  const info = await lstat(path)
  if (info.isDirectory()) {
    await chmod(path, 0o700)
    let byteSize = 0
    const names = (await readdir(path)).sort()
    hash.update(JSON.stringify(['directory', names]))
    for (const name of names) byteSize += (await hashTree(join(path, name), hash)).byteSize
    return { byteSize, isDirectory: true }
  }
  if (!info.isFile()) throw new Error('暂不支持保存这类文件，请复制普通文件或文件夹。')
  await chmod(path, (info.mode & 0o100) === 0 ? 0o600 : 0o700)
  hash.update(JSON.stringify(['file', info.size]))
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return { byteSize: info.size, isDirectory: false }
}

// 保存独立副本，源文件删除或修改后仍可还原复制时的版本。
export async function snapshotFiles(paths: string[], directory: string): Promise<{ files: ClipboardFile[]; hash: string }> {
  const hash = createHash('sha256').update('file-snapshot-v1')
  const files: ClipboardFile[] = []
  await mkdir(directory, { recursive: true, mode: 0o700 })
  for (const [index, source] of paths.entries()) {
    const name = basename(source)
    if (name.length === 0) throw new Error('无法保存没有名称的文件。')
    const parent = join(directory, String(index))
    await mkdir(parent, { mode: 0o700 })
    const destination = join(parent, name)
    await cp(source, destination, { recursive: true, dereference: true, preserveTimestamps: true, force: false, errorOnExist: true })
    hash.update(JSON.stringify([index, name]))
    files.push({ name, ...await hashTree(destination, hash) })
  }
  return { files, hash: hash.digest('hex') }
}
