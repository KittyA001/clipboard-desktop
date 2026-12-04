import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

// 模拟文件历史保存迟迟未完成，不读取系统剪贴板或访问用户文件。
test('后台文件快照未完成时仍能恢复历史，快照完成后不重复采集刚粘贴的内容', async () => {
  const source = readFileSync(new URL('../electron/main/clipboard.ts', import.meta.url), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  let finishSnapshot!: () => void
  const saving = new Promise<void>(resolve => { finishSnapshot = resolve })
  let snapshotStarted = false
  let count = 1
  let reads = 0
  let writes = 0
  const exports: { ClipboardMonitor?: new (...args: unknown[]) => {
    scheduleCapture(): void; copy(id: string): Promise<void>; stop(): Promise<void>
  } } = {}
  const native = {
    changeCount: () => count,
    read: () => { reads++; return { changeCount: count, concealed: false } },
    write: () => { writes++; return ++count }
  }
  const modules: Record<string, unknown> = {
    'node:child_process': {}, 'node:crypto': {}, 'node:fs': {}, electron: {}, './store': {},
    './clipboard-formats': { snapshotKind: () => 'file' },
    './native-clipboard': { loadNativeClipboard: () => native }
  }
  runInNewContext(compiled, {
    exports, process: { platform: 'darwin' }, console, clearInterval,
    require: (name: string) => { assert.ok(name in modules, `未模拟的模块：${name}`); return modules[name] }
  })
  const touched: string[] = []
  const monitor = new exports.ClipboardMonitor!({
    addSnapshot: async () => { snapshotStarted = true; await saving },
    get: () => ({ kind: 'text', text: '模拟历史' }),
    payload: () => [],
    touch: (id: string) => touched.push(id)
  }, () => {}, '/unused', '/unused')
  monitor.scheduleCapture()
  await setImmediate()
  assert.equal(snapshotStarted, true)
  const pasting = monitor.copy('history-id')
  try {
    await setImmediate()
    assert.equal(writes, 1, '点击恢复历史不应等待文件副本和哈希计算')
    await pasting
    assert.deepEqual(touched, ['history-id'])
    // 文件快照一直挂起时重复使用，确认后续粘贴不会重新进入等待队列。
    for (let index = 0; index < 100; index++) await monitor.copy('history-id')
    assert.equal(writes, 101)
    assert.equal(touched.length, 101)
  } finally {
    finishSnapshot()
    await pasting
    await setImmediate()
  }
  monitor.scheduleCapture()
  await setImmediate()
  assert.equal(reads, 1, '旧文件快照完成不能覆盖主动复制后的剪贴板指纹')
  await monitor.stop()
})
