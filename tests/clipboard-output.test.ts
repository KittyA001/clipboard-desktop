import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

// 运行真实监听器的输出逻辑，剪贴板和历史库全部使用内存模拟。
test('截图仅在实际复制且允许记录时入库，保存和贴图不会写剪贴板或新增历史', async () => {
  const source = readFileSync(new URL('../electron/main/clipboard.ts', import.meta.url), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const writes: unknown[] = []
  const images: { bytes: Buffer; width: number; height: number }[] = []
  const exports: { ClipboardMonitor?: new (...args: unknown[]) => { outputScreenshot: (bytes: Buffer, width: number, height: number, copy: boolean, record: boolean) => Promise<void> } } = {}
  const modules: Record<string, unknown> = {
    'node:child_process': {}, 'node:crypto': {}, 'node:fs': {},
    electron: {}, './store': {}, './clipboard-formats': {},
    './native-clipboard': { loadNativeClipboard: () => ({ write(items: unknown) { writes.push(items); return writes.length } }) }
  }
  runInNewContext(compiled, {
    exports, process: { platform: 'darwin' }, console,
    require: (name: string) => { assert.ok(name in modules, `未模拟的模块：${name}`); return modules[name] }
  })
  const monitor = new exports.ClipboardMonitor!({
    addImage: (bytes: Buffer, width: number, height: number) => images.push({ bytes, width, height })
  }, () => {}, '/unused', '/unused')
  const bytes = Buffer.from('test-screenshot')
  await monitor.outputScreenshot(bytes, 100, 80, false, true)
  assert.equal(writes.length, 0, '未复制时不触碰系统剪贴板')
  assert.equal(images.length, 0, '即使错误传入自动记录，也不能记录未复制的截图')
  await monitor.outputScreenshot(bytes, 100, 80, true, false)
  assert.equal(writes.length, 1)
  assert.equal(images.length, 0, '关闭自动加入历史时仍可正常复制')
  await monitor.outputScreenshot(bytes, 100, 80, true, true)
  assert.equal(writes.length, 2)
  assert.deepEqual(images, [{ bytes, width: 100, height: 80 }])
})
