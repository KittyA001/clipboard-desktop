import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import * as captureSum from '../shared/capture-sum'
import * as captureTranslation from '../shared/capture-translation'

// 运行真实截图控制器，仅用内存窗口验证关闭顺序，不打开应用或读取屏幕。
function createController() {
  const source = readFileSync(new URL('../electron/main/capture.ts', import.meta.url), 'utf8')
    .replaceAll('import.meta.url', '"file:///unused/capture.js"').replaceAll('import.meta.dirname', '"/unused"')
    .replace(/\brequire\b/g, 'nativeRequire')
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  interface TestWindow { id: number; visible: boolean; destroyed: boolean; opacity: number; isDestroyed(): boolean; isVisible(): boolean; setOpacity(value: number): void; hide(): void; destroy(): void }
  interface TestController {
    views: Map<number, { window: TestWindow; resolveReady(loaded: boolean): void }>
    claimedId: number | null
    restoreWindows: (() => void) | null
    active: boolean
    cancel(): void
    dispose(): void
  }
  const exports: { CaptureController?: new (options: unknown) => TestController } = {}
  const modules: Record<string, unknown> = {
    electron: { app: { isPackaged: false, getAppPath: () => '/unused' } },
    'node:crypto': {}, 'node:module': { createRequire: () => () => null },
    'node:fs/promises': {}, 'node:path': { join }, 'node:timers/promises': {},
    '../../shared/i18n': {}, '../../shared/pin': {}, './capture-image': {}, './scroll-capture': {}, '../../shared/capture-sum': captureSum, '../../shared/capture-translation': captureTranslation, '../../shared/capture-table': {}, './capture-table-export': {}
  }
  runInNewContext(compiled, {
    exports, process: { platform: 'darwin' }, console, setTimeout, clearTimeout,
    require(name: string) { assert.ok(name in modules, `未模拟的模块：${name}`); return modules[name] }
  })
  return new exports.CaptureController!({})
}

for (const screenCount of [1, 2]) {
  test(`${screenCount} 个屏幕关闭截图时立即透明隐藏，系统合成完成后再销毁渲染资源`, context => {
    context.mock.timers.enable({ apis: ['setTimeout'] })
    const controller = createController()
    const windows: { visible: boolean; destroyed: boolean; opacity: number; isDestroyed(): boolean; isVisible(): boolean; hide(): void; destroy(): void }[] = []
    let restored = 0
    let settled = 0
    controller.restoreWindows = () => {
      assert.ok(windows.every(window => window.visible && !window.destroyed), '原窗口在截图层仍遮盖屏幕时恢复')
      restored++
    }
    for (let id = 1; id <= screenCount; id++) {
      const window = {
        id, visible: true, destroyed: false, opacity: 1,
        isDestroyed() { return this.destroyed },
        isVisible() { return this.visible },
        setOpacity(value: number) { this.opacity = value },
        hide() { assert.equal(restored, 1); assert.equal(this.opacity, 0); this.visible = false },
        destroy() {
          assert.ok(windows.every(value => !value.visible), '任一网页释放前，所有截图窗口都已隐藏，不能露出渲染黑底')
          this.destroyed = true
        }
      }
      windows.push(window)
      controller.views.set(id, { window, resolveReady(loaded) { assert.equal(loaded, false); settled++ } })
    }
    controller.claimedId = 1
    controller.cancel()
    assert.ok(windows.every(window => !window.visible && window.opacity === 0 && !window.destroyed), '关闭立即生效，渲染层仍保留到移出屏幕后')
    assert.equal(controller.active, false)
    assert.equal(controller.claimedId, null)
    assert.equal(settled, screenCount)
    controller.cancel()
    assert.equal(restored, 1, '重复关闭不会再次弹出原窗口')
    context.mock.timers.tick(119)
    assert.ok(windows.every(window => !window.destroyed), '关闭后不能在同一轮事件中释放渲染层')
    context.mock.timers.tick(1)
    assert.ok(windows.every(window => window.destroyed), '合成等待结束后完整释放资源')
  })
}

test('退出时取消待销毁计时器并立即释放隐藏截图窗口', context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const controller = createController()
  let destroyed = 0
  const window = { id: 1, visible: true, destroyed: false, opacity: 1,
    isDestroyed() { return this.destroyed }, isVisible() { return this.visible },
    setOpacity(value: number) { this.opacity = value }, hide() { this.visible = false },
    destroy() { this.destroyed = true; destroyed++ }
  }
  controller.views.set(1, { window, resolveReady() {} })
  controller.cancel()
  assert.equal(destroyed, 0)
  controller.dispose()
  assert.equal(destroyed, 1)
  context.mock.timers.tick(1000)
  assert.equal(destroyed, 1, '退出后计时器不再操作已销毁窗口')
})
