import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { parse, compileScript } from 'vue/compiler-sfc'

// 只在 Node 内模拟窗口和系统菜单，不启动 Electron、不读写真实剪贴板。
const root = fileURLToPath(new URL('../', import.meta.url))
const directory = await mkdtemp(join(tmpdir(), 'shitie-pins-'))
const outputs = []
const dialogs = []
const menus = []
const windows = []
const events = []
const saveDialogs = []
const appFocusRequests = []
let changes = 0
let language = 'zh-CN'
let savePath = null
let autoReady = true
let holdSave = false
let releaseSave = null
let failPreparation = false
const image = {
  isEmpty: () => false,
  getSize: () => ({ width: 440, height: 320 }),
  toDataURL: () => 'data:image/png;base64,dGVzdA==',
  toPNG: () => Buffer.from('original-png'),
  toBitmap: () => Buffer.alloc(440 * 320 * 4, 255),
  toJPEG: quality => Buffer.from(`original-jpeg-${quality}`)
}

// 模拟保留真实事件顺序，捕捉隐藏、销毁、窗口激活和菜单动作。
class FakeWindow extends EventEmitter {
  constructor(options) {
    super()
    this.options = options
    this.id = windows.length + 1
    this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height }
    this.visible = false
    this.destroyed = false
    this.shadow = options.hasShadow
    this.alwaysOnTop = options.alwaysOnTop
    this.opacity = 1
    this.activationRequests = 0
    this.contentFocusRequests = 0
    this.ignoreMouse = false
    this.webContents = new EventEmitter()
    this.webContents.setWindowOpenHandler = callback => { this.openHandler = callback }
    this.webContents.send = () => {}
    this.webContents.focus = () => { this.contentFocusRequests++; events.push(`content-focus:${this.id}`) }
    windows.push(this)
  }
  setVisibleOnAllWorkspaces() {}
  setAlwaysOnTop(value, level, relativeLevel) { this.alwaysOnTop = value; this.level = level; this.relativeLevel = relativeLevel }
  setBounds(bounds) { this.bounds = { ...this.bounds, ...bounds } }
  getBounds() { return { ...this.bounds } }
  getNativeWindowHandle() { const handle = Buffer.alloc(8); handle.writeBigUInt64LE(BigInt(this.id)); return handle }
  setPosition(x, y) {
    // 模拟 Electron 独立整数参数不接受负零，防止坐标转换报错回归。
    assert.ok(!Object.is(x, -0) && !Object.is(y, -0), 'setPosition 不接受负零')
    this.setBounds({ x, y })
  }
  showInactive() { this.visible = true; events.push(`show:${this.id}`) }
  show() { this.visible = true; this.activationRequests++ }
  focus() { this.activationRequests++; events.push(`focus:${this.id}`) }
  hide() { this.visible = false; events.push(`hide:${this.id}`) }
  isVisible() { return this.visible }
  isDestroyed() { return this.destroyed }
  setOpacity(opacity) { this.opacity = opacity; events.push(`opacity:${this.id}:${opacity}`) }
  setIgnoreMouseEvents(value, options) { this.ignoreMouse = value; this.ignoreOptions = options }
  hasShadow() { return this.shadow }
  setHasShadow(value) { this.shadow = value }
  invalidateShadow() {}
  close() { let prevented = false; this.emit('close', { preventDefault: () => { prevented = true } }); if (!prevented) this.destroy() }
  destroy() { this.destroyed = true; this.visible = false; events.push(`destroy:${this.id}`); this.emit('closed') }
}

const area = { x: -1000, y: -200, width: 3000, height: 1800 }
const display = { id: 1, bounds: { x: 0, y: 0, width: 960, height: 640 }, size: { width: 960, height: 640 }, scaleFactor: 1, workArea: area }
globalThis.pinTest = {
  app: { isPackaged: false, getAppPath: () => root, focus: value => appFocusRequests.push(value) },
  BrowserWindow: FakeWindow,
  desktopCapturer: { getSources: async () => [{ display_id: '1', thumbnail: image }] }, globalShortcut: {}, shell: {}, systemPreferences: { getMediaAccessStatus: () => 'granted' },
  nativeImage: { createFromPath: () => image, createFromDataURL: () => image },
  screen: { getCursorScreenPoint: () => ({ x: 150, y: 130 }), getAllDisplays: () => [display], getDisplayNearestPoint: () => ({ ...display, bounds: area }), getDisplayMatching: () => display },
  Menu: { buildFromTemplate: template => ({ popup: options => menus.push({ template, options }) }) },
  dialog: {
    showSaveDialog: async (...args) => {
      saveDialogs.push(args)
      // 模拟 macOS 附着弹框调整父窗口位置，独立面板不能触发这一步。
      if (args[0] instanceof FakeWindow && args[0].options.transparent) args[0].setPosition(args[0].bounds.x + 20, args[0].bounds.y + 20)
      const requestedPath = savePath
      if (holdSave) await new Promise(resolve => { releaseSave = resolve })
      return { canceled: requestedPath === null, filePath: requestedPath }
    },
    showErrorBox: (...values) => dialogs.push(values)
  }
}

// 原生面板只获得键盘输入；单独记录，防止普通窗口 focus 悄悄回归。
globalThis.pinNative = {
  getWindows: () => [], requestScreenCaptureAccess: async () => true,
  prepareCaptureWindow: handle => {
    const view = windows[Number(handle.readBigUInt64LE()) - 1]
    assert.equal(view.visible, false)
    events.push(`prepare:${view.id}`)
    if (failPreparation) throw new Error('截图窗口需要使用非激活面板。')
  },
  focusCaptureWindow: handle => {
    const view = windows[Number(handle.readBigUInt64LE()) - 1]
    assert.equal(view.visible, true)
    events.push(`key:${view.id}`)
  }
}

// 以内存模块替换 Electron 和原生桥接，杜绝真实窗口及权限请求。
const mocks = {
  name: 'background-pin-mocks',
  setup(plugin) {
    plugin.onResolve({ filter: /^(electron|node:module|vue)$/ }, args => ({ path: args.path, namespace: 'pin-mocks' }))
    plugin.onLoad({ filter: /.*/, namespace: 'pin-mocks' }, args => ({ contents: args.path === 'electron'
      ? 'export const { app, BrowserWindow, desktopCapturer, dialog, globalShortcut, Menu, nativeImage, screen, shell, systemPreferences } = globalThis.pinTest'
      : args.path === 'vue'
        ? 'export const defineComponent = value => value; export const ref = value => ({value}); export const computed = getter => ({get value(){return getter()}}); export const nextTick = () => Promise.resolve(); export const onMounted = callback => globalThis.pinLifecycle.mounted.push(callback); export const onBeforeUnmount = callback => globalThis.pinLifecycle.unmounted.push(callback)'
        : 'export const createRequire = () => () => globalThis.pinNative' }))
  }
}
let moduleIndex = 0
async function loadModule(options) {
  const bundle = await build({ ...options, bundle: true, platform: 'node', format: 'esm', charset: 'utf8', write: false, plugins: [mocks] })
  const path = join(directory, `module-${moduleIndex++}.mjs`)
  await writeFile(path, bundle.outputFiles[0].text)
  return import(pathToFileURL(path).href)
}
async function until(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('后台菜单操作未完成')
}
function menuFor(view) { view.webContents.emit('context-menu'); return menus.at(-1).template }
function item(menu, label) { const result = menu.find(value => value.label === label); assert.ok(result, `菜单缺少 ${label}`); return result }
// 核对屏幕上的图片边界；透明阴影留白不计入截图显示尺寸。
function contentBounds(view) { const bounds = view.getBounds(); return { x: bounds.x + 32, y: bounds.y + 32, width: bounds.width - 64, height: bounds.height - 64 } }

try {
  const { CaptureController } = await loadModule({ entryPoints: [join(root, 'electron/main/capture.ts')] })
  const controller = new CaptureController({
    store: { getSettings: () => ({ language, screenshotDirectory: directory, screenshotToHistory: true }), get: () => ({ imageUrl: 'test' }), imagePath: () => 'mock-image' },
    monitor: { outputScreenshot: async (...values) => { outputs.push(values) } },
    beforePermissions: () => () => {},
    loadPage: async (view, hash) => { events.push(`load:${hash}:${view.id}`); if (autoReady) controller.markReady(view, true) },
    beforeCapture: () => ({ hidden: false, restore: () => { events.push('restore') } }), onChange: () => { changes++ }
  })
  // 全屏选区覆盖 Dock 和菜单栏区域时，画布、显示边界和鼠标命中必须保持一致。
  const nearestDisplay = globalThis.pinTest.screen.getDisplayNearestPoint
  const cursorPoint = globalThis.pinTest.screen.getCursorScreenPoint
  const fullscreenDisplay = { ...display, workArea: { x: 0, y: 25, width: 960, height: 555 } }
  globalThis.pinTest.screen.getDisplayNearestPoint = () => fullscreenDisplay
  for (const selection of [
    { x: 100, y: 560, width: 220, height: 80 },
    { x: 740, y: 0, width: 220, height: 80 }
  ]) {
    const pointer = { x: selection.x + selection.width / 2, y: selection.y + selection.height / 2 }
    globalThis.pinTest.screen.getCursorScreenPoint = () => pointer
    await controller.pinImage(image, selection)
    const edgeView = windows.at(-1)
    const preview = controller.zoomPin(edgeView, { phase: 'start', zoom: 1 })
    assert.deepEqual(preview.area, fullscreenDisplay.bounds, '预热画布覆盖完整屏幕')
    assert.deepEqual(controller.pins.get(edgeView.id).zoomPreview.bounds, selection, '初始化保留选区原位')
    controller.zoomPin(edgeView, { phase: 'move', zoom: 1 })
    assert.deepEqual(controller.pins.get(edgeView.id).zoomPreview.bounds, selection, '相同比例不挤动底部或顶部选区')
    edgeView.webContents.emit('before-mouse-event', {}, { type: 'mouseMove' })
    assert.equal(edgeView.ignoreMouse, false, '原选区内鼠标保持可交互')
    const canvas = edgeView.getBounds()
    controller.dragPin(edgeView, { phase: 'start', ...pointer })
    controller.dragPin(edgeView, { phase: 'end', x: pointer.x - 20, y: pointer.y - 30 })
    assert.deepEqual(edgeView.getBounds(), { ...canvas, x: canvas.x - 20, y: canvas.y - 30 }, '边缘贴图可正常拖动')
    controller.zoomPin(edgeView, { phase: 'end', zoom: 1 })
    controller.destroyPin(edgeView)
    await until(() => edgeView.isDestroyed())

    await controller.pinImage(image, selection)
    const compactView = windows.at(-1)
    controller.updatePin(compactView, { zoom: 1 })
    assert.deepEqual(contentBounds(compactView), selection, '菜单原始大小同样保留选区原位')
    controller.destroyPin(compactView)
    await until(() => compactView.isDestroyed())
  }
  globalThis.pinTest.screen.getDisplayNearestPoint = nearestDisplay
  globalThis.pinTest.screen.getCursorScreenPoint = cursorPoint
  console.log('✓ 全屏底部和顶部贴图原位显示、鼠标命中、拖动和菜单缩放通过后台模拟')
  autoReady = false
  const creating = controller.pinImage(image, { x: 100, y: 80, width: 220, height: 160 })
  const view = windows.at(-1)
  assert.equal(view.isVisible(), false, '图片绘制完成前不显示空白窗口')
  controller.markReady(view, true)
  await creating
  autoReady = true
  assert.deepEqual(contentBounds(view), { x: 100, y: 80, width: 220, height: 160 })
  assert.equal(view.options.roundedCorners, false)
  assert.equal(view.options.hasShadow, false, '禁用带有灰色边缘的原生窗口阴影')
  assert.equal(controller.pinnedState(view).shadow, true, '柔和阴影默认开启')
  assert.equal(view.options.frame, false)
  assert.equal(view.options.transparent, true)
  assert.equal(view.activationRequests, 0)
  assert.ok(events.indexOf(`prepare:${view.id}`) >= 0, '贴图显示前也必须关闭系统缩放动画')
  assert.ok(events.indexOf(`prepare:${view.id}`) < events.indexOf(`load:pin:${view.id}`), '加载贴图前完成原生准备')
  assert.ok(events.indexOf(`load:pin:${view.id}`) < events.indexOf(`show:${view.id}`))
  assert.equal(controller.hasPins, true)
  assert.equal(controller.hasClosedPins, false)
  assert.deepEqual(view.openHandler(), { action: 'deny' })
  view.webContents.emit('before-mouse-event', {}, { type: 'mouseMove', x: 1, y: 1 })
  assert.equal(view.ignoreMouse, true, '阴影留白穿透鼠标')
  assert.equal(view.ignoreOptions.forward, true)
  view.webContents.emit('before-mouse-event', {}, { type: 'mouseMove', x: 60, y: 60 })
  assert.equal(view.ignoreMouse, false, '鼠标回到图片后恢复交互')

  // 任意起点拖动，包含副屏负坐标；结束后不再响应移动。
  controller.dragPin(view, { phase: 'start', x: 280, y: 210 })
  controller.dragPin(view, { phase: 'move', x: -420, y: -50 })
  assert.deepEqual(contentBounds(view), { x: -600, y: -180, width: 220, height: 160 })
  view.webContents.emit('before-mouse-event', {}, { type: 'mouseLeave', x: 0, y: 0 })
  assert.equal(view.ignoreMouse, false, '拖动期间离开图片不能中断指针捕获')
  controller.dragPin(view, { phase: 'end', x: -400, y: -30 })
  controller.dragPin(view, { phase: 'move', x: 900, y: 800 })
  assert.deepEqual(contentBounds(view), { x: -580, y: -160, width: 220, height: 160 })
  // 屏幕小数坐标跨过零点时，四舍五入可能产生负零，移动与松手均不能报错。
  const previousBounds = view.getBounds()
  controller.dragPin(view, { phase: 'start', x: previousBounds.x + 0.25, y: previousBounds.y + 0.25 })
  controller.dragPin(view, { phase: 'move', x: 0, y: 0 })
  assert.deepEqual(contentBounds(view), { x: 32, y: 32, width: 220, height: 160 })
  controller.dragPin(view, { phase: 'end', x: 0, y: 0 })
  view.setBounds(previousBounds)
  for (const values of [null, { phase: 'move', x: NaN, y: 0 }, { phase: 'start', x: Infinity, y: 0 }, { phase: 'other', x: 0, y: 0 }, { phase: 'start', x: '10', y: 0 }]) assert.throws(() => controller.dragPin(view, values), /贴图状态无效/)
  assert.throws(() => controller.dragPin({ id: -1 }, { phase: 'start', x: 0, y: 0 }), /贴图状态无效/)

  let menu = menuFor(view)
  assert.equal(menus.at(-1).options.window, view)
  item(menu, '复制图像').click()
  await until(() => outputs.length === 1)
  assert.deepEqual(outputs[0], [image.toPNG(), 440, 320, true, true], '只有复制贴图时才按历史开关记录原图')
  // PNG 与 JPEG 均在实际写入成功后销毁对应贴图，不影响其他贴图。
  for (const extension of ['png', 'jpg']) {
    await controller.pinImage(image, { x: 100, y: 80, width: 220, height: 160 })
    const savedView = windows.at(-1)
    const savedBounds = savedView.getBounds()
    savePath = join(directory, `export.${extension}`)
    item(menuFor(savedView), '图像另存为…').click()
    await until(() => savedView.isDestroyed())
    assert.deepEqual(await readFile(savePath), extension === 'png' ? image.toPNG() : image.toJPEG(92))
    assert.equal(saveDialogs.at(-1).length, 1, '贴图使用独立保存面板，避免附着弹框移动贴图')
    assert.equal(saveDialogs.at(-1)[0].title, '保存图片')
    assert.deepEqual(savedView.getBounds(), savedBounds, '保存前后贴图位置与大小完全一致')
    assert.ok(savedView.activationRequests > 0)
    assert.equal(controller.isPin(savedView), false, '保存成功后完整移除贴图状态')
    assert.equal(controller.hasClosedPins, false, '保存成功的贴图不能通过恢复已关闭贴图再次出现')
    assert.equal(view.isVisible(), true, '其他贴图继续保留')
    assert.equal(view.isDestroyed(), false)
  }
  savePath = null
  item(menu, '图像另存为…').click()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(dialogs.length, 0, '取消保存不报错')
  assert.equal(view.isVisible(), true, '取消另存为保留原贴图')
  assert.equal(view.isDestroyed(), false)
  assert.equal(view.alwaysOnTop, true, '取消保存后恢复贴图置顶')
  savePath = join(directory, 'export.png', 'invalid.png')
  item(menu, '图像另存为…').click()
  await until(() => dialogs.length === 1)
  assert.equal(dialogs[0][0], '贴图操作失败')
  assert.equal(view.isVisible(), true, '写入失败保留原贴图供重试')
  assert.equal(view.isDestroyed(), false)
  assert.equal(view.alwaysOnTop, true, '写入失败后恢复贴图置顶')
  savePath = null
  holdSave = true
  const previousDialogs = saveDialogs.length
  item(menu, '图像另存为…').click()
  await until(() => releaseSave !== null)
  item(menu, '图像另存为…').click()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(saveDialogs.length, previousDialogs + 1, '重复点击不叠加保存面板')
  assert.equal(item(menuFor(view), '图像另存为…').enabled, false)
  assert.equal(view.ignoreMouse, false, '保存面板打开时保持父窗口可交互')
  assert.equal(view.alwaysOnTop, false, '保存期间暂时取消贴图置顶，独立系统面板不会被挡住')
  const savingBounds = view.getBounds()
  controller.dragPin(view, { phase: 'start', x: 100, y: 100 })
  controller.dragPin(view, { phase: 'move', x: 150, y: 150 })
  controller.dragPin(view, { phase: 'end', x: 150, y: 150 })
  controller.updatePin(view, { zoom: 1.5 })
  assert.deepEqual(view.getBounds(), savingBounds, '保存期间忽略拖动和缩放事件，原位置保持稳定')
  releaseSave()
  holdSave = false
  await until(() => item(menuFor(view), '图像另存为…').enabled)
  assert.equal(view.alwaysOnTop, true)
  assert.equal(appFocusRequests.length, saveDialogs.length, '只在用户点击另存为时主动激活应用')
  const focusAfterSaving = view.activationRequests

  item(menu, '窗口阴影').click({ checked: false })
  assert.equal(controller.pinnedState(view).shadow, false)
  item(menu, '窗口阴影').click({ checked: true })
  item(item(menu, '缩放').submenu, '放大').click()
  assert.equal(contentBounds(view).width, 242)
  item(item(menu, '缩放').submenu, '原始大小').click()
  assert.equal(contentBounds(view).width, 220)
  assert.equal(view.options.hasShadow, false, '切换阴影不能重新启用系统描边')
  item(item(menu, '透明度').submenu, '60%').click()
  assert.equal(view.opacity, 0.6)
  for (const values of [{ shadow: 1 }, { zoom: 0 }, { opacity: 1.1 }]) assert.throws(() => controller.updatePin(view, values), /贴图状态无效/)
  // 奇偶尺寸反复切换不应累计半像素取整误差，缩放中心必须固定。
  const beforeZoomCycles = contentBounds(view)
  for (let index = 0; index < 50; index++) {
    controller.updatePin(view, { zoom: 1.005 })
    controller.updatePin(view, { zoom: 1 })
  }
  assert.deepEqual(contentBounds(view), beforeZoomCycles, '连续放大缩小后，贴图不能逐步向右下漂移')
  const notifications = []
  const previousSend = view.webContents.send
  const previousSetBounds = view.setBounds
  let redundantResizes = 0
  view.webContents.send = channel => notifications.push(channel)
  view.setBounds = (...args) => { redundantResizes++; previousSetBounds.call(view, ...args) }
  assert.equal(controller.updatePin(view, { zoom: 1.000001 }, false), 1.000001, '缩放 IPC 返回实际比例')
  assert.equal(redundantResizes, 0, '没有像素变化时不重复调整原生窗口')
  controller.updatePin(view, { zoom: 1 }, false)
  assert.equal(notifications.length, 0, '逐帧缩放不广播整图刷新')
  controller.updatePin(view, { shadow: false }, false)
  assert.deepEqual(notifications, ['history:changed'], '非缩放属性仍通知界面更新')
  controller.updatePin(view, { shadow: true })
  view.setBounds = previousSetBounds
  view.webContents.send = previousSend
  // 一次手势只扩大画布和收拢窗口各一次，中间一百帧均不调整原生尺寸。
  const beforeGesture = view.getBounds()
  const previousEncode = image.toDataURL
  let repeatedEncodes = 0
  image.toDataURL = () => { repeatedEncodes++; return previousEncode() }
  for (let index = 0; index < 20; index++) controller.pinnedState(view)
  assert.equal(repeatedEncodes, 0, '历史广播读取贴图状态时复用原图编码，不重新编码')
  image.toDataURL = previousEncode
  let gestureResizes = 0
  view.setBounds = (...args) => { gestureResizes++; previousSetBounds.call(view, ...args) }
  controller.zoomPin(view, { phase: 'start', zoom: 1 })
  const canvasBounds = view.getBounds()
  const previewMenu = menuFor(view)
  assert.deepEqual(view.getBounds(), canvasBounds, '首次打开菜单不收拢画布')
  item(item(previewMenu, '缩放').submenu, '放大').click()
  assert.deepEqual(view.getBounds(), canvasBounds, '菜单缩放保持画布大小')
  assert.ok(controller.pinnedState(view).zoom > 1)

  for (let index = 0; index < 100; index++) controller.zoomPin(view, { phase: 'move', zoom: 1 + index / 500 })
  assert.equal(gestureResizes, 1, '连续缩放期间不能逐帧 resize 原生窗口')
  assert.deepEqual(view.getBounds(), canvasBounds, '手势中画布位置和尺寸保持固定')
  const previousCursor = globalThis.pinTest.screen.getCursorScreenPoint
  globalThis.pinTest.screen.getCursorScreenPoint = () => ({ x: area.x + 1, y: area.y + 1 })
  view.webContents.emit('before-mouse-event', {}, { type: 'mouseMove' })
  assert.equal(view.ignoreMouse, true, '保留画布时，图片外的透明区域仍穿透鼠标')
  const gesture = controller.zoomPin(view, { phase: 'move', zoom: 1.198 })
  globalThis.pinTest.screen.getCursorScreenPoint = () => gesture.center
  view.webContents.emit('before-mouse-event', {}, { type: 'mouseMove' })
  assert.equal(view.ignoreMouse, false, '鼠标进入图片后恢复交互')
  globalThis.pinTest.screen.getCursorScreenPoint = previousCursor
  controller.zoomPin(view, { phase: 'end', zoom: 1 })
  assert.equal(gestureResizes, 2)
  assert.deepEqual(view.getBounds(), beforeGesture, '结束后一次性收拢到准确尺寸，中心不漂移')
  view.setBounds = previousSetBounds
  // 第一次拖动中央只移动已预热画布，图片命中范围和缩放中心跟随。
  const originalPreview = controller.zoomPin(view, { phase: 'start', zoom: 1 })
  const positions = []
  const setPosition = view.setPosition
  view.setPosition = (x, y, animate) => { positions.push([x, y, animate]); setPosition.call(view, x, y) }
  const pointer = { x: 120, y: 100 }
  controller.dragPin(view, { phase: 'start', ...pointer })
  controller.dragPin(view, { phase: 'move', ...pointer })
  assert.deepEqual(view.getBounds(), originalPreview.windowBounds)
  assert.equal(positions.length, 0)
  controller.dragPin(view, { phase: 'move', x: 80, y: 107 })
  controller.dragPin(view, { phase: 'end', x: 80, y: 107 })
  const movedPreview = controller.zoomPin(view, { phase: 'move', zoom: 1 })
  assert.deepEqual(movedPreview.windowBounds, { ...originalPreview.windowBounds, x: originalPreview.windowBounds.x - 40, y: originalPreview.windowBounds.y + 7 })
  assert.deepEqual(movedPreview.center, { x: originalPreview.center.x - 40, y: originalPreview.center.y + 7 })
  assert.deepEqual(movedPreview.area, { ...originalPreview.area, x: originalPreview.area.x - 40, y: originalPreview.area.y + 7 })
  assert.equal(positions.length, 1)
  controller.zoomPin(view, { phase: 'end', zoom: 1 })
  view.setPosition = setPosition
  view.setBounds(beforeGesture)
  assert.throws(() => controller.zoomPin(view, { phase: 'move', zoom: NaN }), /贴图状态无效/)
  const beforeResize = contentBounds(view)
  controller.dragPin(view, { phase: 'start', x: 100, y: 100, handle: 'se' })
  controller.dragPin(view, { phase: 'move', x: 122, y: 116 })
  assert.deepEqual(contentBounds(view), { ...beforeResize, width: 242, height: 176 })
  assert.ok(Math.abs(controller.pinnedState(view).zoom - 1.1) < 0.000001)
  controller.dragPin(view, { phase: 'end', x: 122, y: 116 })
  controller.dragPin(view, { phase: 'move', x: 144, y: 132 })
  assert.equal(contentBounds(view).width, 242, '结束缩放后不继续跟随鼠标')
  assert.throws(() => controller.dragPin(view, { phase: 'start', x: 0, y: 0, handle: 'invalid' }), /贴图状态无效/)


  const changesBeforeClosing = changes
  const closeEvents = events.length
  item(menu, '关闭').click()
  assert.equal(view.isVisible(), false)
  assert.equal(view.opacity, 0, '点击关闭时立即透明，不等待系统菜单和窗口清理')
  assert.deepEqual(events.slice(closeEvents), [`opacity:${view.id}:0`, `hide:${view.id}`])
  assert.equal(view.isDestroyed(), false)
  assert.equal(changes, changesBeforeClosing, '关闭回调不执行状态广播和系统菜单重建')
  assert.equal(controller.hasPins, false)
  assert.equal(controller.hasClosedPins, true)
  await until(() => changes > changesBeforeClosing)
  assert.equal(changes, changesBeforeClosing + 1)
  const closedBounds = view.getBounds()
  controller.dragPin(view, { phase: 'start', x: 10, y: 10 })
  controller.restoreClosedPins()
  assert.equal(view.isVisible(), true)
  assert.equal(view.opacity, 0.6)
  assert.deepEqual(view.getBounds(), closedBounds)
  assert.equal(view.activationRequests, focusAfterSaving, '恢复贴图不额外抢焦点')
  view.close()
  assert.equal(controller.hasClosedPins, true, '系统关闭命令也只隐藏')
  assert.equal(view.opacity, 0)
  controller.restoreClosedPins()
  assert.equal(view.opacity, 0.6, '快速关闭后立即恢复仍保留用户透明度')
  await until(() => controller.pinChangeTimer === null)
  language = 'en'
  menu = menuFor(view)
  item(menu, 'Copy image')
  item(menu, 'Save image as…')
  item(menu, 'Close')
  const changesBeforeDestroying = changes
  const destroyEvents = events.length
  item(menu, 'Destroy').click()
  assert.equal(view.isVisible(), false, '销毁在当前回调内先隐藏画面')
  assert.equal(view.opacity, 0)
  assert.deepEqual(events.slice(destroyEvents), [`opacity:${view.id}:0`, `hide:${view.id}`])
  assert.equal(view.isDestroyed(), false, '窗口和渲染资源延后释放')
  assert.equal(changes, changesBeforeDestroying, '销毁回调不等待系统菜单刷新')
  assert.equal(controller.isPin(view), false, '已销毁贴图立即从逻辑状态移除')
  assert.equal(controller.hasClosedPins, false)
  assert.equal(controller.windows.length, 0)
  controller.restoreClosedPins()
  assert.equal(view.isVisible(), false, '清理尚未执行时也不能恢复已销毁贴图')
  await until(() => view.isDestroyed() && controller.pinChangeTimer === null)
  assert.equal(changes, changesBeforeDestroying + 2, '恢复请求与销毁各通知一次，原生 closed 不重复通知')
  assert.equal(outputs.length, 1, '关闭和销毁不改动剪贴板或历史')
  await controller.pinEntry('mock-history-id')
  controller.closePin(windows.at(-1))
  await controller.pinImage(image, { x: -800, y: -30, width: 40, height: 30 })
  assert.deepEqual(contentBounds(windows.at(-1)), { x: -800, y: -30, width: 40, height: 30 })
  controller.cancel()
  for (const window of [...controller.windows]) controller.destroyPin(window)
  assert.equal(controller.windows.length, 0)
  await until(() => windows.every(window => window.destroyed))
  assert.ok(changes > 0)
  console.log('✓ 贴图关闭和销毁立即透明隐藏、异步清理、原位恢复透明度、另存为及中英文菜单通过后台模拟')

  // 截图层等到图片就绪后一次显示；贴图先绘制，再移除截图层。
  language = 'zh-CN'
  autoReady = false
  const starting = controller.start(false)
  await until(() => controller.windows.some(window => window.options.title === '截图'))
  const capture = controller.windows.find(window => window.options.title === '截图')
  assert.equal(capture.isVisible(), false)
  assert.equal(capture.options.type, 'panel')
  assert.equal(capture.options.roundedCorners, false)
  assert.equal(capture.options.acceptFirstMouse, true)
  assert.equal(capture.options.webPreferences.backgroundThrottling, false)
  assert.ok(events.indexOf(`prepare:${capture.id}`) < events.indexOf(`load:capture:${capture.id}`), '加载截图前禁用系统窗口动画')
  const focusBeforeCaptureStart = appFocusRequests.length
  controller.markReady(capture, true)
  await starting
  assert.equal(capture.isVisible(), true)
  assert.equal(events.filter(value => value === `show:${capture.id}`).length, 1, '截图层只显示一次')
  assert.equal(capture.activationRequests, 0, '截图打开不调用普通窗口激活或 focus')
  assert.equal(appFocusRequests.length, focusBeforeCaptureStart, '截图打开不激活应用')
  assert.ok(events.indexOf(`key:${capture.id}`) > events.indexOf(`show:${capture.id}`), '已显示的非激活面板接收键盘')
  autoReady = true
  assert.throws(() => controller.setTextInput(capture, true), /正在编辑的屏幕/, '未选定截图屏幕时不能激活输入窗口')
  controller.claim(capture)
  assert.throws(() => controller.setTextInput(capture, 'true'), /不允许的应用请求/)
  const textFocusBefore = appFocusRequests.length
  const windowFocusBefore = capture.activationRequests
  controller.setTextInput(capture, true)
  assert.equal(capture.level, 'floating', '文字编辑时使用普通浮窗层，允许系统拼音候选框显示在上方')
  assert.equal(appFocusRequests.length, textFocusBefore + 1, '只在文字输入开始时激活应用，补全输入法上下文')
  assert.equal(capture.activationRequests, windowFocusBefore + 1)
  assert.equal(capture.contentFocusRequests, 1, '窗口激活后将键盘焦点交给 Chromium 输入控件')
  assert.ok(events.indexOf(`focus:${capture.id}`) < events.indexOf(`content-focus:${capture.id}`))
  controller.setTextInput(capture, true)
  assert.equal(appFocusRequests.length, textFocusBefore + 1, '输入框之间切换不重复激活应用')
  controller.setTextInput(capture, false)
  assert.equal(capture.level, 'pop-up-menu')
  assert.equal(capture.relativeLevel, -1, '结束文字输入后恢复截图覆盖层级')
  assert.equal(appFocusRequests.length, textFocusBefore + 1)
  savePath = null
  assert.equal(await controller.finish(capture, image.toDataURL(), 'save', { x: 100, y: 80, width: 220, height: 160 }), false)
  assert.equal(saveDialogs.at(-1)[0], capture, '截图保存也绑定截图层')
  assert.equal(capture.isVisible(), true, '取消保存不隐藏和重开截图层')
  assert.equal(events.filter(value => value === `show:${capture.id}`).length, 1)
  const focusBeforeCaptureFinish = appFocusRequests.length
  await controller.finish(capture, image.toDataURL(), 'pin', { x: 100, y: 80, width: 220, height: 160 })
  assert.deepEqual(outputs.at(-1).slice(-2), [false, false], '仅贴图不复制、不记录历史')
  const finishedPin = windows.at(-1)
  assert.ok(events.indexOf(`prepare:${finishedPin.id}`) < events.indexOf(`show:${finishedPin.id}`), '先禁用新贴图的出场动画')
  assert.ok(events.indexOf(`show:${finishedPin.id}`) < events.indexOf(`hide:${capture.id}`), '先显示完成绘制的贴图，再移除截图层')
  assert.equal(capture.opacity, 0, '截图层立即透明，不等待后台资源清理')
  await until(() => capture.isDestroyed())
  assert.deepEqual(contentBounds(finishedPin), { x: 100, y: 80, width: 220, height: 160 })
  assert.equal(appFocusRequests.length, focusBeforeCaptureFinish, '截屏开始结束不主动激活应用')
  controller.cancel()
  for (const window of [...controller.windows]) controller.destroyPin(window)
  for (const output of ['copy', 'save']) {
    await controller.start(false)
    const view = controller.windows.find(window => controller.isCapture(window))
    controller.claim(view)
    savePath = output === 'save' ? join(directory, 'saved-without-history.png') : null
    await controller.finish(view, image.toDataURL(), output, { x: 100, y: 80, width: 220, height: 160 })
    assert.deepEqual(outputs.at(-1).slice(-2), output === 'copy' ? [true, true] : [false, false], '复制才加入历史，保存只写入图片文件')
  }
  savePath = null
  assert.throws(() => controller.markReady(finishedPin, true), /不允许/)
  autoReady = false
  const failedCapture = controller.start(false)
  await until(() => controller.windows.some(window => window.options.title === '截图'))
  const failedWindow = controller.windows.find(window => window.options.title === '截图')
  controller.markReady(failedWindow, false)
  await assert.rejects(failedCapture, /截图尚未加载完成/)
  assert.equal(failedWindow.isVisible(), false)
  assert.equal(failedWindow.isDestroyed(), true)
  autoReady = true

  // 多屏全部绘制完成再显示，最后只给鼠标所在屏幕键盘输入，不激活应用。
  const secondary = { ...display, id: 2, bounds: { x: 960, y: 0, width: 800, height: 600 } }
  globalThis.pinTest.screen.getAllDisplays = () => [display, secondary]
  globalThis.pinTest.screen.getDisplayNearestPoint = () => secondary
  globalThis.pinTest.desktopCapturer.getSources = async () => [{ display_id: '1', thumbnail: image }, { display_id: '2', thumbnail: image }]
  autoReady = false
  const multiStart = controller.start(false)
  await until(() => controller.windows.length === 2)
  const multiViews = [...controller.windows]
  controller.markReady(multiViews[0], true)
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(multiViews.every(window => !window.visible), '另一屏未绘制完成时所有截图层保持隐藏')
  controller.markReady(multiViews[1], true)
  await multiStart
  assert.ok(multiViews.every(window => window.visible && window.activationRequests === 0))
  assert.equal(events.includes(`key:${multiViews[0].id}`), false)
  assert.ok(events.indexOf(`key:${multiViews[1].id}`) > events.indexOf(`show:${multiViews[0].id}`))
  assert.ok(events.indexOf(`key:${multiViews[1].id}`) > events.indexOf(`show:${multiViews[1].id}`))
  controller.cancel()
  assert.ok(multiViews.every(window => !window.visible && window.opacity === 0), '多屏截图立即透明隐藏')
  await until(() => multiViews.every(window => window.destroyed))
  assert.ok(multiViews.every(window => window.destroyed))
  failPreparation = true
  await assert.rejects(controller.start(false), /非激活面板/)
  assert.equal(controller.active, false)
  assert.equal(windows.at(-1).isDestroyed(), true, '原生窗口准备失败时清理隐藏窗口')
  failPreparation = true
  await assert.rejects(controller.pinImage(image, { x: 100, y: 80, width: 220, height: 160 }), /非激活面板/)
  assert.equal(windows.at(-1).isDestroyed(), true, '贴图原生准备失败时同样销毁隐藏窗口')
  assert.equal(windows.at(-1).visible, false)
  failPreparation = false
  console.log('✓ 截图层等待绘制后显示、关闭系统动画、单屏和多屏非激活键盘焦点、原位贴图衔接通过后台模拟')

  // 应用退出时立即回收延后销毁的窗口，并取消尚未执行的菜单通知。
  autoReady = true
  await controller.pinImage(image, { x: 100, y: 80, width: 220, height: 160 })
  const pendingPin = windows.at(-1)
  controller.destroyPin(pendingPin)
  assert.equal(pendingPin.isDestroyed(), false)
  const changesBeforeDisposing = changes
  controller.dispose()
  assert.equal(pendingPin.isDestroyed(), true)
  assert.equal(controller.windows.length, 0)
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(changes, changesBeforeDisposing, '退出后不再刷新菜单或发送状态通知')

  // 权限对话框始终保留管理窗口；确认可截图后才隐藏，覆盖快捷键不恢复模式。
  const savedPermissionStatus = globalThis.pinTest.systemPreferences.getMediaAccessStatus
  const savedPermissionRequest = globalThis.pinNative.requestScreenCaptureAccess
  const savedPermissionSources = globalThis.pinTest.desktopCapturer.getSources
  let permissionStatus = 'denied'
  let permissionResponse = 1
  let managerVisible = true
  let hiddenForCapture = 0
  let permissionReads = 0
  let trackedPermissions = 0
  let cancelledPermissions = 0
  const permissionEvents = []
  globalThis.pinTest.systemPreferences.getMediaAccessStatus = () => permissionStatus
  globalThis.pinTest.desktopCapturer.getSources = async () => { permissionReads++; return [{ display_id: '1', thumbnail: image }] }
  globalThis.pinTest.dialog.showMessageBox = async options => {
    assert.equal(options.cancelId, 1, '关闭按钮和 Escape 使用取消结果')
    assert.equal(managerVisible, true, '显示权限引导时主界面保持可见')
    permissionEvents.push('prompt')
    return { response: permissionResponse }
  }
  globalThis.pinTest.shell.openExternal = async () => {
    assert.equal(managerVisible, true, '进入系统权限页面时也不隐藏管理界面')
    permissionEvents.push('settings')
  }
  globalThis.pinNative.requestScreenCaptureAccess = async () => { permissionEvents.push('request'); return false }
  let permissionController
  permissionController = new CaptureController({
    store: { getSettings: () => ({ language }) }, monitor: {}, onChange() {},
    beforePermissions: () => {
      assert.equal(permissionController.active, true, '首次截图等待授权时也接入返回处理')
      trackedPermissions++; permissionEvents.push('track')
      return () => { cancelledPermissions++ }
    },
    beforeCapture: restoreManager => {
      hiddenForCapture++; permissionEvents.push('hide'); managerVisible = false
      return { hidden: true, restore() { if (restoreManager) managerVisible = true } }
    },
    loadPage: async window => permissionController.markReady(window, true)
  })
  for (const restoreManager of [false, true]) {
    await permissionController.start(restoreManager)
    assert.equal(managerVisible, true, '取消或关闭权限弹框后主界面不消失')
    assert.equal(permissionController.active, false)
  }
  permissionResponse = 0
  await permissionController.start(false)
  assert.equal(trackedPermissions, 1, '截图引导内部的权限入口同样观察返回')
  assert.ok(permissionEvents.indexOf('track') < permissionEvents.indexOf('settings'))
  assert.equal(managerVisible, true, '点击去授权但尚未获准时保留主界面')
  assert.equal(hiddenForCapture, 0)
  assert.equal(permissionReads, 0, '未授权时不读取屏幕')
  globalThis.pinTest.shell.openExternal = async () => { throw new Error('系统设置暂时无法打开') }
  await assert.rejects(permissionController.start(false), /系统设置暂时无法打开/)
  assert.equal(cancelledPermissions, 1, '打开权限页失败及时解除观察')
  assert.equal(managerVisible, true, '打开系统设置失败也不隐藏主界面')
  globalThis.pinTest.shell.openExternal = async () => { permissionEvents.push('settings') }
  globalThis.pinNative.requestScreenCaptureAccess = async () => { permissionEvents.push('grant'); permissionStatus = 'granted'; return true }
  globalThis.pinTest.screen.getAllDisplays = () => [display]
  globalThis.pinTest.screen.getDisplayNearestPoint = () => display
  await permissionController.start(false)
  assert.equal(hiddenForCapture, 1)
  assert.equal(permissionReads, 1)
  assert.ok(permissionEvents.indexOf('grant') < permissionEvents.indexOf('hide'), '确认有权限后才隐藏主界面并开始截图')
  assert.equal(permissionController.active, true)
  permissionController.dispose()
  globalThis.pinTest.systemPreferences.getMediaAccessStatus = savedPermissionStatus
  globalThis.pinNative.requestScreenCaptureAccess = savedPermissionRequest
  globalThis.pinTest.desktopCapturer.getSources = savedPermissionSources
  delete globalThis.pinTest.dialog.showMessageBox
  delete globalThis.pinTest.shell.openExternal
  console.log('✓ 截图权限引导取消、关闭、去授权未获准和异常均保留主界面；仅获准后隐藏并截图')

  const savedSources = globalThis.pinTest.desktopCapturer.getSources
  let screenReads = 0
  globalThis.pinTest.screen.getAllDisplays = () => [display]
  globalThis.pinTest.screen.getDisplayNearestPoint = () => display
  globalThis.pinTest.desktopCapturer.getSources = async () => { screenReads++; return [{ display_id: '1', thumbnail: image }] }
  const sessions = []
  let warmedController
  warmedController = new CaptureController({
    store: { getSettings: () => ({ language }) }, monitor: {}, onChange() {},
    beforePermissions: () => () => {},
    beforeCapture: () => ({ hidden: false, restore() {} }),
    loadPage: async window => {
      events.push(`warm-load:${window.id}`)
      void warmedController.getSession(window).then(session => {
        sessions.push(session)
        warmedController.markReady(window, true)
      }).catch(() => {})
    }
  })
  warmedController.warmup()
  await until(() => warmedController.windows.length === 1)
  const standby = warmedController.windows[0]
  assert.equal(standby.visible, false)
  assert.equal(standby.activationRequests, 0)
  assert.equal(warmedController.active, false)
  assert.equal(warmedController.isCapture(standby), true)
  assert.equal(screenReads, 0, '预热只加载页面，不读取屏幕')
  assert.equal(sessions.length, 0, '预热期间不给渲染器提供屏幕图像')
  assert.throws(() => warmedController.claim(standby), /截图会话已结束/)
  assert.throws(() => warmedController.setTextInput(standby, true), /截图会话已结束/, '预加载窗口不能激活系统输入')
  await warmedController.start(false)
  assert.equal(screenReads, 1)
  assert.equal(warmedController.windows[0], standby, '快捷键复用预热窗口，不重新创建和加载页面')
  assert.equal(events.filter(value => value === `warm-load:${standby.id}`).length, 1)
  assert.equal(sessions.length, 1)
  const captureSession = sessions[0]
  assert.equal(captureSession.imageUrl, `shitie://capture/${captureSession.id}/${standby.id}.bmp`, '截图不通过 IPC 传递 PNG 和 Base64 大字符串')
  assert.equal(warmedController.imageData('expired-session', standby.id), null)
  assert.equal(warmedController.imageData(captureSession.id, -1), null)
  assert.equal(warmedController.imageData(captureSession.id, standby.id).toString('ascii', 0, 2), 'BM')
  warmedController.cancel()
  assert.equal(warmedController.imageData(captureSession.id, standby.id), null, '截图取消后旧图像地址立即失效')
  await until(() => warmedController.windows.length === 1)
  assert.notEqual(warmedController.windows[0], standby)
  assert.equal(warmedController.windows[0].visible, false)
  assert.equal(screenReads, 1, '截图结束后只补充隐藏编辑器，不继续读屏')
  warmedController.dispose()
  await new Promise(resolve => setTimeout(resolve, 170))
  assert.equal(warmedController.windows.length, 0, '退出后不重新创建预热窗口')
  globalThis.pinTest.desktopCapturer.getSources = savedSources
  console.log('✓ 隐藏预加载、无后台读屏、待命会话隔离、触发复用、取消和退出清理通过后台模拟')

  // 验证真实 Vue 脚本的指针捕获和左右键分工，不创建浏览器窗口。
  const source = await readFile(join(root, 'src/components/PinnedImage.vue'), 'utf8')
  const { descriptor } = parse(source)
  assert.ok(!descriptor.template.content.includes('pin-controls'))
  assert.ok(!descriptor.template.content.includes(':title'))
  assert.ok(!descriptor.styles.some(style => style.content.includes('-webkit-app-region:drag')))
  assert.ok(descriptor.styles.some(style => style.content.includes('border-radius:0')))
  const calls = []
  const zoomCalls = []
  let currentZoom = 1
  let zoomLimit = 4
  let pinStateReads = 0
  const readyCalls = []
  const frames = []
  globalThis.requestAnimationFrame = callback => { frames.push(callback); return frames.length }
  globalThis.cancelAnimationFrame = () => {}
  const listeners = new Set()
  globalThis.pinLifecycle = { mounted: [], unmounted: [] }
  globalThis.window = { screenX: 0, screenY: 0, innerWidth: 284, innerHeight: 224, addEventListener() {}, removeEventListener() {}, clipboardApi: {
    getPinnedImage: async () => { pinStateReads++; return { imageUrl: image.toDataURL(), language: 'zh-CN', zoom: currentZoom, opacity: 1, shadow: true } },
    pinnedImageReady: async value => { readyCalls.push(value) },
    onStateChanged: () => () => {}, dragPinnedImage: async values => { calls.push(values) },
    closePinnedImage: async () => {}, updatePinnedImage: async ({ zoom }) => { currentZoom = Math.min(zoom, zoomLimit); return currentZoom },
    zoomPinnedImage: async ({ phase, zoom }) => {
      if (phase === 'move') { zoomCalls.push(zoom); currentZoom = Math.min(zoom, zoomLimit) }
      return { zoom: currentZoom, maxZoom: zoomLimit, originalWidth: 220, originalHeight: 160,
        center: { x: 142, y: 112 }, area: { x: -1000, y: -1000, width: 3000, height: 2000 }, windowBounds: { x: 0, y: 0, width: 284, height: 224 } }
    }
  } }
  globalThis.document = {
    documentElement: { classList: { add() {}, remove() {} } },
    addEventListener: (_, callback) => listeners.add(callback), removeEventListener: (_, callback) => listeners.delete(callback)
  }
  const script = compileScript(descriptor, { id: 'background-pin-test' })
  const component = await loadModule({ stdin: { contents: script.content, loader: 'ts', resolveDir: join(root, 'src/components') } })
  const setup = component.default.setup({}, { expose() {} })
  globalThis.pinLifecycle.mounted.forEach(callback => callback())
  await until(() => setup.state.value !== null)
  assert.notEqual(setup.zoomSession.value, null, '首次显示图片之前已经准备好缩放画布')
  const imageLoaded = setup.onImageLoaded()
  assert.equal(readyCalls.length, 0, '图像完成布局之前不回报就绪')
  frames.shift()()
  assert.equal(readyCalls.length, 0)
  frames.shift()()
  await imageLoaded
  assert.deepEqual(readyCalls, [true])
  setup.onImageError()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(readyCalls, [true, false])
  setup.stopZoom()
  for (let index = 0; index < 5; index++) {
    await new Promise(resolve => setImmediate(resolve))
    if (frames.length > 0) frames.shift()()
  }
  let captured = null
  const target = { setPointerCapture: id => { captured = id }, hasPointerCapture: id => captured === id, releasePointerCapture: () => { captured = null } }
  const event = { button: 0, ctrlKey: false, isPrimary: true, pointerId: 1, screenX: 290, screenY: 220, currentTarget: target, preventDefault() {} }
  setup.startDrag({ ...event, button: 2 })
  setup.startDrag({ ...event, ctrlKey: true })
  assert.equal(calls.length, 0, '右键和 Control 单击保留给系统菜单')
  setup.startDrag(event)
  assert.equal(captured, 1)
  setup.moveDrag({ ...event, buttons: 1, screenX: -20, screenY: 30 })
  setup.endDrag({ ...event, type: 'pointerup', screenX: -30, screenY: 40 })
  assert.deepEqual(calls, [{ phase: 'start', x: 290, y: 220 }, { phase: 'move', x: -20, y: 30 }, { phase: 'end', x: -30, y: 40 }])
  assert.equal(captured, null)
  setup.startDrag(event)
  setup.endDrag({ ...event, type: 'pointercancel', screenX: 0, screenY: 0 })
  assert.deepEqual(calls.at(-1), { phase: 'end', x: 290, y: 220 }, '取消拖动不跳到错误的零坐标')
  setup.startDrag(event, 'se')
  setup.moveDrag({ ...event, buttons: 1, screenX: 320, screenY: 250 })
  setup.endDrag({ ...event, type: 'pointerup', screenX: 320, screenY: 250 })
  assert.deepEqual(calls.at(-3), { phase: 'start', x: 290, y: 220, handle: 'se' })
  assert.equal(calls.at(-2).phase, 'move')
  assert.equal(calls.at(-1).phase, 'end')
  setup.onWheel({ deltaX: 20, deltaY: 0, deltaMode: 0, ctrlKey: false })
  setup.onWheel({ deltaX: 20, deltaY: 1, deltaMode: 0, ctrlKey: false })
  assert.equal(frames.length, 0, '零位移和横向滑动不改变贴图尺寸')
  for (let index = 0; index < 6; index++) setup.onWheel({ deltaX: 0, deltaY: -5, deltaMode: 0, ctrlKey: false })
  assert.equal(frames.length, 1, '同一帧的触控板事件只更新一次窗口')
  frames.shift()()
  const finishZoomFrames = async () => {
    for (let index = 0; index < 40; index++) {
      await new Promise(resolve => setImmediate(resolve))
      if (frames.length === 0) return
      assert.equal(frames.length, 1, '每帧只安排一次缩放')
      frames.shift()()
    }
    throw new Error('缩放动画没有停止')
  }
  await new Promise(resolve => setImmediate(resolve))
  frames.shift()()
  await until(() => zoomCalls.length === 1 && setup.state.value.zoom === currentZoom)
  assert.ok(zoomCalls[0] > 1 && zoomCalls[0] < Math.exp(0.06), '滚轮步进平滑分散到多帧，不能单帧跳到目标')
  await finishZoomFrames()
  assert.ok(Math.abs(currentZoom - Math.exp(0.06)) < 0.000001, '平滑后仍保留全部累计缩放量')
  assert.ok(zoomCalls.every((value, index) => index === 0 || value >= zoomCalls[index - 1]), '连续放大时比例单调变化，不来回抖动')
  assert.notEqual(setup.zoomSession.value, null, '停止缩放保留最后一帧的图层，不切换普通布局')
  assert.equal(frames.length, 0, '停止后不继续安排动画帧')
  const beforeShrink = zoomCalls.length
  setup.onWheel({ deltaX: 0, deltaY: 10, deltaMode: 0, ctrlKey: true })
  await finishZoomFrames()
  assert.ok(Math.abs(currentZoom - Math.exp(-0.04)) < 0.000001)
  assert.ok(zoomCalls.slice(beforeShrink).every((value, index, values) => index === 0 || value <= values[index - 1]), '缩小时也保持单调平滑')
  assert.equal(pinStateReads, 1, '连续缩放不重复请求或编码原图')
  const commitZoom = async () => { setup.stopZoom(); await finishZoomFrames() }
  await commitZoom()
  zoomLimit = currentZoom * 1.01
  setup.onWheel({ deltaX: 0, deltaY: -100, deltaMode: 0, ctrlKey: false })
  await finishZoomFrames()
  assert.equal(currentZoom, zoomLimit, '使用主进程确认的实际比例，达到屏幕限制后停止动画')
  await commitZoom()
  zoomLimit = 0.05
  setup.onWheel({ deltaX: 0, deltaY: -100, deltaMode: 0, ctrlKey: false })
  await finishZoomFrames()
  setup.onWheel({ deltaX: 0, deltaY: 100, deltaMode: 0, ctrlKey: false })
  await finishZoomFrames()
  assert.equal(currentZoom, 0.05, '超大图片实际比例低于 10% 时，插值请求仍符合接口范围')
  assert.equal(setup.error.value, null)
  const beforeDeferredDrag = calls.length
  const parkedSession = setup.zoomSession.value
  setup.startDrag(event)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(setup.zoomSession.value, parkedSession, '仅按下或长按时不收拢窗口、不切换图层')
  assert.equal(frames.length, 0, '按下瞬间不触发提交布局的动画帧')
  setup.moveDrag({ ...event, buttons: 1, screenX: 291, screenY: 221 })
  assert.equal(frames.length, 0, '微小手抖不触发布局提交')
  setup.endDrag({ ...event, type: 'pointerup' })
  assert.equal(calls.length, beforeDeferredDrag, '未实际拖动的点击不会发送拖动请求')
  setup.startDrag(event)
  setup.moveDrag({ ...event, buttons: 1, screenX: 310, screenY: 240 })
  assert.equal(calls.length, beforeDeferredDrag + 2, '超过移动阈值后直接开始平移')
  assert.equal(frames.length, 0, '平移无需安排布局提交')
  assert.equal(setup.zoomSession.value, parkedSession, '整个中央拖动过程保留原画布')
  assert.equal(calls[beforeDeferredDrag].phase, 'start')
  assert.equal(calls[beforeDeferredDrag].x, 290, '保留按下时的拖动起点')
  assert.equal(calls.at(-1).phase, 'move')
  assert.equal(calls.at(-1).x, 310, '接续触发拖动的鼠标位置')
  setup.endDrag({ ...event, type: 'pointerup', screenX: 310, screenY: 240 })
  globalThis.pinLifecycle.unmounted.forEach(callback => callback())
  assert.equal(listeners.size, 0)
  console.log('✓ Vue 整图拖动、指针捕获与取消、右键菜单事件及悬停工具条移除通过后台验证')
} finally {
  await rm(directory, { recursive: true, force: true })
  delete globalThis.pinTest
  delete globalThis.pinNative
  delete globalThis.pinLifecycle
  delete globalThis.window
  delete globalThis.document
  delete globalThis.cancelAnimationFrame
  delete globalThis.requestAnimationFrame
}
