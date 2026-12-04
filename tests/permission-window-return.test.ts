import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BrowserWindow } from 'electron'
import { PermissionWindowReturn } from '../electron/main/permission-window-return'

// 只推进模拟时钟和窗口状态，不打开系统设置、显示窗口或触发权限申请。
function createFixture() {
  const state = { visible: true, destroyed: false, settings: false, onActiveSpace: true, allowed: true, restored: 0, activated: 0, focused: 0, observed: 0, stopped: 0, ordered: 0, sent: [] as string[] }
  let onChange: (() => void) | null = null
  const view = {
    isVisible: () => state.visible, isDestroyed: () => state.destroyed,
    show() { state.visible = true; state.restored++ }, focus() { state.focused++ },
    webContents: { send: (channel: string) => state.sent.push(channel) }
  } as unknown as BrowserWindow
  const controller = new PermissionWindowReturn({
    readState: () => ({ visible: state.settings, managerOnActiveSpace: state.onActiveSpace }),
    observe: (_view, callback) => { state.observed++; onChange = callback; return () => { state.stopped++; onChange = null } },
    keepBelowSettings: () => { state.ordered++ },
    canReturn: () => state.allowed,
    bringToFront: window => { state.activated++; onChange?.(); window.focus() }
  })
  return { state, view, controller, nativeChange: () => onChange?.() }
}

test('观察到系统设置打开再关闭后，一次性恢复原窗口层级，只刷新权限状态', context => {
  context.mock.timers.enable({ apis: ['setInterval', 'Date'] })
  const { state, view, controller } = createFixture()
  controller.track(view)
  context.mock.timers.tick(500)
  assert.equal(state.restored, 0, '系统设置尚未出现时不提前恢复')
  state.settings = true
  context.mock.timers.tick(250)
  context.mock.timers.tick(500)
  assert.equal(state.restored, 0, '用户仍在系统设置操作时不抢到前面')
  state.settings = false
  context.mock.timers.tick(250)
  assert.equal(state.visible, true)
  assert.equal(state.restored, 0, '返回过程中不重新显示窗口，避免进出场闪动')
  assert.equal(state.activated, 1)
  assert.equal(state.focused, 1, '恢复应用和键盘焦点，不能只调整未激活窗口的层级')
  assert.deepEqual(state.sent, ['history:changed'], '不重载页面、不重新打开偏好设置或改动草稿')
  context.mock.timers.tick(1000)
  assert.equal(state.activated, 1)
  assert.equal(state.stopped, 1, '恢复焦点后解除原生观察与临时窗口属性')
})

test('原生关闭事件同步恢复焦点，无需推进轮询时钟，激活事件重入也只执行一次', context => {
  context.mock.timers.enable({ apis: ['setInterval'] })
  const { state, view, controller, nativeChange } = createFixture()
  controller.track(view)
  state.settings = true
  nativeChange()
  assert.equal(state.ordered, 1, '关闭之前已把原窗口排在权限页下方')
  assert.equal(state.activated, 0, '用户在权限页操作期间不激活拾贴')
  state.settings = false
  nativeChange()
  assert.equal(state.activated, 1)
  assert.equal(state.focused, 1)
  assert.equal(state.restored, 0)
  assert.equal(state.stopped, 1)
  nativeChange()
  context.mock.timers.tick(500)
  assert.equal(state.activated, 1)
})

test('打开失败的旧授权操作不能取消后续观察，隐藏主窗口后也不再弹出', context => {
  context.mock.timers.enable({ apis: ['setInterval'] })
  const { state, view, controller, nativeChange } = createFixture()
  const cancelOld = controller.track(view)
  controller.track(view)
  cancelOld()
  assert.equal(state.stopped, 1)
  state.settings = true
  nativeChange()
  state.visible = false
  state.settings = false
  nativeChange()
  assert.equal(state.stopped, 2)
  assert.equal(state.activated, 0, '用户隐藏窗口后不恢复焦点')
})

test('系统设置关闭后原窗口仍可见时也恢复其层级，避免留在其他应用后面', context => {
  context.mock.timers.enable({ apis: ['setInterval'] })
  const { state, view, controller } = createFixture()
  controller.track(view)
  state.settings = true
  context.mock.timers.tick(250)
  state.settings = false
  context.mock.timers.tick(250)
  assert.equal(state.activated, 1)
  assert.equal(state.focused, 1)
  controller.cancel()
})

test('从后台浮窗进入权限页不打开主界面，用户主动关闭或最小化后不恢复', context => {
  context.mock.timers.enable({ apis: ['setInterval'] })
  const { state, view, controller } = createFixture()
  state.visible = false
  controller.track(view)
  state.settings = true
  context.mock.timers.tick(250)
  state.settings = false
  context.mock.timers.tick(250)
  assert.equal(state.restored, 0)
  state.visible = true
  controller.track(view)
  state.settings = true
  context.mock.timers.tick(250)
  controller.cancel()
  state.visible = false
  state.settings = false
  context.mock.timers.tick(1000)
  assert.equal(state.restored, 0)
})

test('退出、截图、窗口销毁或切换桌面时不恢复主界面', context => {
  context.mock.timers.enable({ apis: ['setInterval'] })
  for (const setting of ['allowed', 'destroyed', 'onActiveSpace'] as const) {
    const { state, view, controller } = createFixture()
    controller.track(view)
    state.settings = true
    context.mock.timers.tick(250)
    if (setting === 'destroyed') state.destroyed = true
    else state[setting] = false
    state.settings = false
    context.mock.timers.tick(250)
    assert.equal(state.restored, 0)
    controller.cancel()
  }
})

test('系统设置未打开或长时间未关闭时停止观察，不迟到弹出主窗口', context => {
  context.mock.timers.enable({ apis: ['setInterval', 'Date'] })
  const { state, view, controller } = createFixture()
  controller.track(view)
  context.mock.timers.tick(15_000)
  state.settings = true
  context.mock.timers.tick(250)
  state.settings = false
  context.mock.timers.tick(250)
  assert.equal(state.restored, 0)
  controller.track(view)
  state.settings = true
  context.mock.timers.tick(250)
  context.mock.timers.tick(10 * 60_000)
  state.settings = false
  context.mock.timers.tick(250)
  assert.equal(state.restored, 0)
})
