import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

// 只创建并检查内存事件，测试代码不会调用系统事件发送函数。
if (process.platform !== 'darwin') {
  console.log('跳过 macOS 原生粘贴事件测试')
  process.exit(0)
}
const root = fileURLToPath(new URL('../', import.meta.url))
const run = promisify(execFile)
const directory = await mkdtemp(join(tmpdir(), 'shitie-paste-events-'))
try {
  const executable = join(directory, 'paste-events-test')
  await run('xcrun', ['clang++', '-std=c++17', '-framework', 'ApplicationServices', join(root, 'tests/paste-events.mm'), '-o', executable])
  await run(executable)
  console.log('✓ 连续一百次切换目标，完整 Command + V 四事件顺序与会话投递位置正确；未发送真实按键')
} finally { await rm(directory, { recursive: true, force: true }) }
