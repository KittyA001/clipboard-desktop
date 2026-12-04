import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { _electron as electron } from 'playwright'

// 使用确定性屏幕画面和隔离数据库，保留并恢复原剪贴板，不修改实际登录项。
const root = fileURLToPath(new URL('../', import.meta.url))
const directory = mkdtempSync(join(tmpdir(), 'shitie-capture-'))
const artifacts = join(root, 'artifacts')
mkdirSync(artifacts, { recursive: true })
const bootstrap = join(directory, 'bootstrap.mjs')
writeFileSync(bootstrap, `
  import { createRequire } from 'node:module';
  const require = createRequire(${JSON.stringify(join(root, 'package.json'))});
  const { app, screen, dialog, desktopCapturer, nativeImage, globalShortcut, systemPreferences, shell } = require('electron');
  app.setAppPath(${JSON.stringify(root)});
  Object.defineProperty(app, 'isPackaged', { get: () => true });
  Object.defineProperty(process, 'resourcesPath', { value: ${JSON.stringify(join(root, 'resources'))} });
  globalThis.captureTest = { permission: 'granted', permissionResponse: 1, permissionRequests: 0, sources: 0, permissionPageAtRequest: [], savePath: null, directoryPath: null, dialogs: [], urls: [], shortcuts: new Map() };
  app.getLoginItemSettings = () => ({ openAtLogin: true, status: 'enabled', wasOpenedAtLogin: false });
  app.setLoginItemSettings = () => {};
  globalShortcut.register = (key, callback) => { if (globalThis.captureTest.shortcuts.has(key)) return false; globalThis.captureTest.shortcuts.set(key, callback); return true; };
  globalShortcut.unregister = key => globalThis.captureTest.shortcuts.delete(key);
  globalShortcut.unregisterAll = () => globalThis.captureTest.shortcuts.clear();
  systemPreferences.getMediaAccessStatus = () => globalThis.captureTest.permission;
  dialog.showMessageBox = async (...args) => { const options = args.at(-1); globalThis.captureTest.dialogs.push(options); return { response: globalThis.captureTest.permissionResponse }; };
  dialog.showSaveDialog = async () => ({ canceled: globalThis.captureTest.savePath === null, filePath: globalThis.captureTest.savePath });
  dialog.showOpenDialog = async () => ({ canceled: globalThis.captureTest.directoryPath === null, filePaths: globalThis.captureTest.directoryPath === null ? [] : [globalThis.captureTest.directoryPath] });
  shell.openExternal = async url => { globalThis.captureTest.urls.push(url); };
  // 刻意不给辅助功能授权，验证截图不会依赖或反复申请直接粘贴权限。
  require.cache[${JSON.stringify(join(root, 'resources/bin/paste-bridge.node'))}] = { exports: { isTrusted: () => false, getTarget: () => ({ pid: 1 }), restore: () => {} } };
  const captureWindowBridge = require(${JSON.stringify(join(root, 'resources/bin/capture-bridge.node'))});
  require.cache[${JSON.stringify(join(root, 'resources/bin/capture-bridge.node'))}] = { exports: {
    prepareCaptureWindow: handle => captureWindowBridge.prepareCaptureWindow(handle),
    focusCaptureWindow: handle => captureWindowBridge.focusCaptureWindow(handle),
    requestScreenCaptureAccess: async () => {
      globalThis.captureTest.permissionRequests++;
      globalThis.captureTest.permissionPageAtRequest.push(globalThis.captureTest.urls.at(-1));
      return globalThis.captureTest.permission === 'granted';
    },
    getWindows: () => [
    { id: 11, x: 100, y: 80, width: 200, height: 160 },
    { id: 12, x: 40, y: 30, width: 600, height: 400 },
    { id: 13, x: 1000, y: 40, width: 300, height: 200 },
    { id: 14, x: -60, y: -40, width: 200, height: 160 }
  ] } };
  const getDisplays = () => {
  const actual = screen.getPrimaryDisplay();
  return [
    { ...actual, bounds: { x: 0, y: 0, width: 960, height: 640 }, size: { width: 960, height: 640 }, scaleFactor: 2 },
    { ...actual, id: -991, bounds: { x: 960, y: 0, width: 480, height: 320 }, size: { width: 480, height: 320 }, scaleFactor: 1.25 }
  ];
  };
  void app.whenReady().then(() => { screen.getAllDisplays = getDisplays; screen.getCursorScreenPoint = () => ({ x: 150, y: 130 }); });
  const makeImage = (width, height) => {
    const pixels = Buffer.alloc(width * height * 4);
    for (let i = 0; i < pixels.length; i += 4) { pixels[i] = 70; pixels[i + 1] = 120; pixels[i + 2] = 180; pixels[i + 3] = 255; }
    return nativeImage.createFromBitmap(pixels, { width, height });
  };
  desktopCapturer.getSources = async () => {
    if (globalThis.captureTest.permission !== 'granted') globalThis.captureTest.permissionPageAtRequest.push(globalThis.captureTest.urls.at(-1));
    globalThis.captureTest.sources++;
    return getDisplays().map(display => ({ id: 'screen:' + display.id, display_id: String(display.id), name: 'Test display', thumbnail: makeImage(Math.round(display.size.width * display.scaleFactor), Math.round(display.size.height * display.scaleFactor)) }));
  };
  globalThis.captureClipboard = require(${JSON.stringify(join(root, 'resources/bin/clipboard-bridge.node'))});
  await import(${JSON.stringify(pathToFileURL(join(root, 'out/main/index.js')).href)});
`)
let application
let original
const issues = []
const imageOutput = join(directory, 'exports')
const waitFor = async (check, message) => {
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 60)) }
  throw new Error(message)
}
const inspect = () => application.evaluate(() => ({ ...globalThis.captureTest, shortcuts: [...globalThis.captureTest.shortcuts.keys()] }))
let page
const state = () => page.evaluate(() => window.clipboardApi.getState())
async function draw(editor, start, end) { await editor.mouse.move(...start); await editor.mouse.down(); await editor.mouse.move(...end, { steps: 8 }); await editor.mouse.up() }
async function capture(secondary = false, shortcut = false) {
  const existing = new Set(application.windows())
  if (shortcut) await application.evaluate(() => globalThis.captureTest.shortcuts.get('Alt+A')())
  else await page.evaluate(() => window.clipboardApi.startScreenshot())
  await waitFor(() => application.windows().filter(view => view.url().endsWith('#capture') && !existing.has(view)).length === 2, '两个屏幕应分别创建框选窗口')
  const captures = application.windows().filter(view => view.url().endsWith('#capture') && !existing.has(view))
  const expectedWidth = secondary ? 480 : 960
  let editor
  for (const candidate of captures) {
    await candidate.waitForFunction(() => window.clipboardApi !== undefined)
    const current = await candidate.evaluate(() => window.clipboardApi.getCaptureSession())
    if (current.displayWidth === expectedWidth) editor = candidate
  }
  assert.ok(editor)
  editor.on('pageerror', error => issues.push(error.message))
  await editor.waitForFunction(() => document.querySelector('.capture-background')?.complete && document.querySelector('.capture-background')?.naturalWidth > 0)
  await application.evaluate(({ BrowserWindow }, width) => { const view = BrowserWindow.getAllWindows().find(view => view.webContents.getURL().endsWith('#capture') && view.getBounds().width === width); view?.show(); view?.focus() }, expectedWidth)
  return editor
}
async function configure(values) { await page.evaluate(async values => { const state = await window.clipboardApi.getState(); await window.clipboardApi.updateSettings({ ...state.settings, ...values }) }, values) }
async function readImage(path) {
  return application.evaluate(({ nativeImage }, path) => {
    const image = nativeImage.createFromPath(path)
    return { size: image.getSize(), bytes: image.toBitmap().toString('base64') }
  }, path)
}
// 比较图片在屏幕上的真实边界，透明阴影留白不计入原始选区尺寸。
const pinBounds = () => application.evaluate(async ({ BrowserWindow }) => {
  const view = BrowserWindow.getAllWindows().find(view => view.webContents.getURL().endsWith('#pin'))
  const bounds = view.getBounds()
  const padding = await view.webContents.executeJavaScript('parseFloat(getComputedStyle(document.querySelector(".pinned-stage")).paddingLeft)')
  return { x: bounds.x + padding, y: bounds.y + padding, width: bounds.width - padding * 2, height: bounds.height - padding * 2 }
})
const managerVisible = () => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(view => view.webContents.getURL().includes('index.html') && !view.webContents.getURL().includes('#')).isVisible())

// 关闭现在只隐藏；验证后销毁测试贴图，避免干扰后续窗口查找。
async function closeAndDestroyPin(pin) {
  await pin.evaluate(() => window.clipboardApi.closePinnedImage())
  assert.equal(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(view => view.webContents.getURL().endsWith('#pin')).isVisible()), false)
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(view => view.webContents.getURL().endsWith('#pin')).destroy())
  await waitFor(() => pin.isClosed(), '销毁测试贴图')
}

try {
  application = await electron.launch({ args: [bootstrap], cwd: root, env: { ...process.env, SHITIE_DATA_DIR: join(directory, 'data'), ELECTRON_RENDERER_URL: '' } })
  await application.firstWindow()
  await waitFor(() => application.windows().some(view => view.url().includes('index.html') && !view.url().includes('#')), '主界面加载')
  page = application.windows().find(view => view.url().includes('index.html') && !view.url().includes('#'))
  page.on('pageerror', error => issues.push(error.message))
  await page.waitForFunction(() => window.clipboardApi !== undefined)
  await page.evaluate(() => window.clipboardApi.setPaused(true))
  original = await application.evaluate(() => globalThis.captureClipboard.read().items.map(item => ({ representations: item.representations.map(rep => ({ type: rep.type, data: rep.data.toString('base64') })) })))
  await waitFor(async () => { const current = await inspect(); return current.shortcuts.includes('Alt+V') && current.shortcuts.includes('Alt+A') }, '截图和粘贴快捷键初始化')
  assert.equal((await inspect()).dialogs.filter(dialog => dialog.message === '允许拾贴粘贴到原输入框').length, 1)
  const sourceCount = (await inspect()).sources
  await page.evaluate(() => window.clipboardApi.openScreenCapturePermissions())
  assert.equal((await inspect()).urls.at(-1), 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
  assert.equal((await inspect()).sources, sourceCount, '已授权时查看权限无需重新读取屏幕')
  assert.equal((await inspect()).permissionRequests, 0, '已授权时不重复申请系统权限')
  await configure({ screenshotDirectory: imageOutput })
  await page.getByRole('button', { name: '偏好设置', exact: true }).click()
  await page.getByRole('tab', { name: '截图与贴图' }).click()
  await page.locator('.shortcut-recorder').click()
  await page.keyboard.press('Control+Alt+7')
  const chosen = join(directory, 'chosen-folder')
  await application.evaluate((_, value) => { globalThis.captureTest.directoryPath = value }, chosen)
  await page.getByRole('button', { name: '选择文件夹' }).click()
  await page.getByRole('button', { name: '保存设置' }).click()
  assert.equal((await state()).settings.screenshotShortcut, 'Control+Alt+7')
  assert.equal((await state()).settings.screenshotDirectory, chosen)
  assert.ok((await inspect()).shortcuts.includes('Control+Alt+7') && !(await inspect()).shortcuts.includes('Alt+A'))
  await assert.rejects(configure({ screenshotShortcut: 'Alt+V' }), /不能相同/)
  await assert.rejects(configure({ screenshotDirectory: 'relative' }), /绝对路径/)
  await configure({ screenshotShortcut: 'Alt+A', screenshotDirectory: imageOutput })
  console.log('✓ 独立快捷键录制、注册、冲突校验和保存目录可配置')

  let editor = await capture()
  assert.equal(await editor.locator('.capture-instruction').count(), 0)
  assert.equal(await editor.locator('.capture-crosshair').count(), 0)
  assert.equal(await editor.locator('.capture-toolbar').count(), 0)
  await editor.locator('.capture-magnifier').waitFor()
  await editor.waitForFunction(() => document.querySelector('.capture-color-value code')?.textContent === '#b47846')
  const windowPreview = await editor.locator('.capture-selection').boundingBox()
  assert.equal(windowPreview.x, 100)
  assert.equal(windowPreview.y, 80)
  assert.equal(windowPreview.width, 200)
  assert.equal(windowPreview.height, 160)
  const captureSession = await editor.evaluate(() => window.clipboardApi.getCaptureSession())
  assert.deepEqual(captureSession.windows.find(window => window.id === 14), { id: 14, x: 0, y: 0, width: 140, height: 120 })
  await editor.mouse.move(150, 130)
  await editor.screenshot({ path: join(artifacts, 'capture-hover.png') })
  await editor.keyboard.press('Shift')
  assert.equal(await editor.locator('.capture-color-value code').innerText(), 'rgb(180, 120, 70)')
  await editor.keyboard.press('Shift')
  await editor.keyboard.press('ArrowRight')
  await editor.waitForFunction(() => document.querySelector('.capture-coordinates')?.textContent === '(301, 260)')
  await editor.mouse.click(150, 130)
  await editor.locator('.capture-toolbar').waitFor()
  assert.equal(await editor.locator('.capture-magnifier').count(), 0)
  assert.equal(await editor.locator('.capture-help').count(), 0)
  assert.equal(await editor.locator('.capture-dimensions').innerText(), '400 × 320 px')
  assert.ok((await editor.locator('.capture-toolbar').boundingBox()).height < 50)
  assert.equal((await editor.locator('.capture-toolbar-row').innerText()).trim(), '')
  await editor.screenshot({ path: join(artifacts, 'capture-compact-toolbar.png') })
  await editor.getByRole('button', { name: '选择区域', exact: true }).click()
  await editor.getByRole('button', { name: '重新框选', exact: true }).click()
  await editor.locator('.capture-help').waitFor()
  await editor.locator('.capture-surface').focus()
  await editor.keyboard.press('c').catch(error => { if (!editor.isClosed()) throw error })
  await waitFor(() => editor.isClosed(), '复制颜色后关闭截图')
  assert.equal(await application.evaluate(async ({ clipboard }) => clipboard.readText()), '#b47846')
  assert.ok((await state()).entries.some(entry => entry.kind === 'text' && entry.text === '#b47846'))
  editor = await capture(true)
  for (const [x, y] of [[0, 0], [479, 319], [300, 100]]) {
    await editor.mouse.move(x, y)
    const bounds = await editor.locator('.capture-magnifier').boundingBox()
    assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 480 && bounds.y + bounds.height <= 320)
  }
  await editor.screenshot({ path: join(artifacts, 'capture-hover-secondary.png') })
  await editor.keyboard.press('Shift')
  await editor.keyboard.press('c').catch(error => { if (!editor.isClosed()) throw error })
  await waitFor(() => editor.isClosed(), 'RGB取色复制结束')
  assert.equal(await application.evaluate(async ({ clipboard }) => clipboard.readText()), 'rgb(180, 120, 70)')
  console.log('✓ 窗口按前后层级预选、跨屏裁剪、单击选窗、拖动框选、原图HEX/RGB取色、方向键逐像素、取色复制和单行工具栏均正常，小屏放大镜不越界')

  editor = await capture()
  await draw(editor, [60, 50], [600, 400])
  await editor.getByLabel('形状', { exact: true }).click()
  await editor.getByLabel('矩形', { exact: true }).click()
  await draw(editor, [120, 100], [220, 180])
  await editor.getByLabel('圆形', { exact: true }).click()
  await draw(editor, [250, 100], [350, 180])
  await editor.getByLabel('箭头', { exact: true }).click()
  await draw(editor, [120, 230], [230, 300])
  await editor.getByLabel('画笔', { exact: true }).click()
  await draw(editor, [270, 230], [350, 290])
  await editor.getByLabel('文字', { exact: true }).click()
  await editor.mouse.click(380, 230)
  await editor.getByRole('textbox', { name: '输入标注文字', exact: true }).fill('中文标注\nVue 3 + TypeScript')
  await editor.getByRole('textbox', { name: '输入标注文字', exact: true }).press('Meta+Enter')
  await editor.getByLabel('撤销', { exact: true }).click()
  assert.equal(await editor.getByLabel('重做', { exact: true }).isEnabled(), true)
  await editor.getByLabel('重做', { exact: true }).click()
  await editor.getByLabel('清除标注', { exact: true }).click()
  assert.equal(await editor.getByLabel('清除标注', { exact: true }).isDisabled(), true)
  await editor.getByLabel('撤销', { exact: true }).click()
  await editor.locator('.capture-surface').focus()
  await editor.keyboard.press('Meta+z')
  assert.equal(await editor.getByLabel('重做', { exact: true }).isEnabled(), true)
  await editor.keyboard.press('Meta+Shift+z')
  const pngPath = join(imageOutput, 'annotated.png')
  await application.evaluate((_, value) => { globalThis.captureTest.savePath = value }, pngPath)
  await editor.screenshot({ path: join(artifacts, 'capture-editor.png') })
  await editor.getByRole('button', { name: '保存图片', exact: true }).click()
  await waitFor(() => editor.isClosed(), '保存后应退出框选窗口')
  const saved = await readImage(pngPath)
  assert.deepEqual(saved.size, { width: 1080, height: 700 })
  const bitmap = Buffer.from(saved.bytes, 'base64')
  assert.deepEqual([...bitmap.subarray(0, 4)], [70, 120, 180, 255])
  const rectanglePixel = ((100 - 50) * 2 * 1080 + (150 - 60) * 2) * 4
  assert.ok(bitmap[rectanglePixel + 2] > 200 && bitmap[rectanglePixel + 1] < 120, '矩形标注应绘入导出的图片')
  assert.equal((await state()).entries.filter(entry => entry.kind === 'image').length, 1)
  console.log('✓ Retina 裁剪尺寸精确，五种标注、清除、撤销重做及快捷键有效，PNG包含真实标注像素并进入历史')

  editor = await capture(true)
  await draw(editor, [20, 20], [220, 120])
  await editor.locator('.capture-surface').focus()
  await editor.keyboard.press('ArrowRight')
  await editor.keyboard.press('Shift+ArrowDown')
  const jpegPath = join(imageOutput, 'secondary.jpg')
  await application.evaluate((_, value) => { globalThis.captureTest.savePath = value }, jpegPath)
  await editor.getByRole('button', { name: '保存图片', exact: true }).click()
  await waitFor(() => editor.isClosed(), 'JPEG保存完成')
  assert.deepEqual((await readImage(jpegPath)).size, { width: 250, height: 126 })
  assert.equal(readFileSync(jpegPath)[0], 0xff)
  assert.equal(readFileSync(jpegPath)[1], 0xd8)
  console.log('✓ 第二屏幕按1.25倍缩放裁剪，方向键移动和Shift调整尺寸各精确一个图片像素，JPEG格式正确')

  const count = (await state()).entries.length
  editor = await capture()
  await draw(editor, [100, 80], [300, 200])
  await application.evaluate(() => { globalThis.captureTest.savePath = null })
  await editor.getByRole('button', { name: '保存图片', exact: true }).click()
  await editor.locator('.capture-toolbar').waitFor()
  assert.equal(editor.isClosed(), false)
  assert.equal((await state()).entries.length, count)
  await editor.locator('.capture-surface').focus()
  await editor.keyboard.press('Escape').catch(error => { if (!editor.isClosed()) throw error })
  await waitFor(() => editor.isClosed(), 'Esc退出截图')
  console.log('✓ 取消保存继续编辑；Esc取消不写入历史')

  await configure({ screenshotToHistory: false })
  editor = await capture()
  await draw(editor, [110, 90], [330, 220])
  await editor.locator('.capture-surface').focus()
  await editor.keyboard.press('Enter').catch(error => { if (!editor.isClosed()) throw error })
  await waitFor(() => editor.isClosed(), 'Enter复制截图')
  const copied = await application.evaluate(({ nativeImage }) => {
    const snap = globalThis.captureClipboard.read()
    return { size: nativeImage.createFromBuffer(snap.preview.bytes).getSize(), hasPng: snap.items.some(item => item.representations.some(rep => rep.type === 'public.png')) }
  })
  assert.deepEqual(copied.size, { width: 440, height: 260 })
  assert.equal(copied.hasPng, true)
  await page.evaluate(() => window.clipboardApi.setPaused(false))
  await new Promise(resolve => setTimeout(resolve, 1500))
  await page.evaluate(() => window.clipboardApi.setPaused(true))
  assert.equal((await state()).entries.length, count)
  console.log('✓ Enter复制真实PNG；关闭自动加入历史后，剪贴板监听也不会把自身截图重新入库')

  await configure({ screenshotToHistory: true })
  editor = await capture(false, true)
  await draw(editor, [100, 80], [320, 240])
  await assert.rejects(editor.evaluate(async () => {
    const session = await window.clipboardApi.getCaptureSession()
    await window.clipboardApi.finishCapture(session.imageUrl, 'pin', { x: -1, y: 80, width: 220, height: 160 })
  }), /设置无效/)
  await editor.getByRole('button', { name: '贴到桌面', exact: true }).click()
  await waitFor(() => application.windows().some(view => view.url().endsWith('#pin')), '创建桌面贴图')
  let pin = application.windows().find(view => view.url().endsWith('#pin'))
  await pin.locator('.pinned-content').waitFor()
  const initialPin = await pin.evaluate(() => window.clipboardApi.getPinnedImage())
  assert.equal(initialPin.zoom, 1)
  assert.equal(initialPin.shadow, true)
  assert.equal(await pin.locator('.pin-controls').count(), 0, '贴图不显示悬停工具条')
  assert.deepEqual(await pinBounds(), { x: 100, y: 80, width: 220, height: 160 }, 'Retina 贴图应保留选区屏幕尺寸和位置')
  const pinnedContent = await pin.locator('.pinned-content').boundingBox()
  assert.equal(pinnedContent.width, 220, '边框不应挤压图片的原始显示宽度')
  assert.equal(pinnedContent.height, 160)
  assert.equal(await managerVisible(), false, '快捷键截图贴图完成后不恢复管理界面')
  await pin.evaluate(() => window.clipboardApi.updatePinnedImage({ zoom: 1.2, opacity: 0.6 }))
  await waitFor(async () => (await pin.evaluate(() => window.clipboardApi.getPinnedImage())).zoom === 1.2, '缩放状态更新')
  const pinWindow = await application.evaluate(({ BrowserWindow }) => { const view = BrowserWindow.getAllWindows().find(view => view.webContents.getURL().endsWith('#pin')); return { opacity: view.getOpacity(), alwaysOnTop: view.isAlwaysOnTop(), bounds: view.getBounds() } })
  assert.ok(Math.abs(pinWindow.opacity - 0.6) < 0.01)
  assert.equal(pinWindow.alwaysOnTop, true)
  assert.equal((await pinBounds()).width, 264)
  await pin.evaluate(() => window.clipboardApi.updatePinnedImage({ zoom: 1 }))
  assert.equal((await pinBounds()).width, 220, '恢复 100% 使用截图时的显示尺寸')
  await assert.rejects(pin.evaluate(() => window.clipboardApi.updatePinnedImage({ opacity: 0 })), /状态无效/)
  await assert.rejects(pin.evaluate(() => window.clipboardApi.clearHistory()), /不允许/)
  await closeAndDestroyPin(pin)
  const imageId = (await state()).entries.find(entry => entry.kind === 'image').id
  await page.evaluate(id => window.clipboardApi.pinEntry(id), imageId)
  await waitFor(() => application.windows().some(view => view.url().endsWith('#pin')), '历史图片创建贴图')
  pin = application.windows().find(view => view.url().endsWith('#pin'))
  await pin.locator('.pinned-content').waitFor()
  await pin.screenshot({ path: join(artifacts, 'pinned-image.png') })
  await closeAndDestroyPin(pin)
  assert.ok(initialPin.imageUrl.startsWith('data:image/png'))
  editor = await capture(true, true)
  await draw(editor, [20, 20], [220, 120])
  await editor.getByRole('button', { name: '贴到桌面', exact: true }).click()
  await waitFor(() => application.windows().some(view => view.url().endsWith('#pin')), '第二屏幕创建贴图')
  pin = application.windows().find(view => view.url().endsWith('#pin'))
  await pin.locator('.pinned-content').waitFor()
  assert.deepEqual(await pinBounds(), { x: 980, y: 20, width: 200, height: 100 }, '混合缩放第二屏幕的贴图保留屏幕原点和选区大小')
  await closeAndDestroyPin(pin)
  editor = await capture(true, true)
  await draw(editor, [20, 20], [60, 50])
  await editor.getByRole('button', { name: '贴到桌面', exact: true }).click()
  await waitFor(() => application.windows().some(view => view.url().endsWith('#pin')), '小选区创建贴图')
  pin = application.windows().find(view => view.url().endsWith('#pin'))
  await pin.locator('.pinned-content').waitFor()
  assert.deepEqual(await pinBounds(), { x: 980, y: 20, width: 40, height: 30 }, '小选区不强制放大到最小窗口大小')
  await closeAndDestroyPin(pin)
  console.log('✓ Retina 和混合缩放屏幕贴图保留选区原位、显示尺寸及小选区大小；缩放、透明度、置顶、关闭和IPC隔离正常')

  await page.evaluate(() => window.clipboardApi.openManager())
  assert.equal(await managerVisible(), true)
  editor = await capture(false, true)
  assert.equal(await managerVisible(), false, '快捷键截图只显示截图层')
  await editor.evaluate(() => window.clipboardApi.cancelCapture()).catch(error => { if (!editor.isClosed()) throw error })
  await waitFor(() => application.windows().filter(view => view.url().endsWith('#capture')).length === 0, '后台截图取消完成')
  await application.evaluate(({ app }) => app.emit('activate', {}, false))
  assert.equal(await managerVisible(), false, '取消截图后激活事件不弹出管理界面')
  await application.evaluate(() => globalThis.captureTest.shortcuts.get('Alt+V')())
  const popup = application.windows().find(view => view.url().endsWith('#popup'))
  await waitFor(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(view => view.webContents.getURL().endsWith('#popup')).isVisible()), 'Option V 只唤起粘贴浮窗')
  assert.equal(await managerVisible(), false)
  await popup.evaluate(() => window.clipboardApi.hideWindow())
  await application.evaluate(({ app }) => app.emit('activate', {}, false))
  assert.equal(await managerVisible(), false, '关闭粘贴浮窗不弹出管理界面')
  await page.evaluate(() => window.clipboardApi.openManager())
  assert.equal(await managerVisible(), true, '用户主动打开管理界面仍正常')
  console.log('✓ 截图快捷键开始、取消、贴图及 Option V 浮窗关闭均不唤起管理界面；主动打开管理界面正常')

  await configure({ language: 'en' })
  editor = await capture()
  await editor.locator('.capture-surface').focus()
  await editor.keyboard.press('Meta+a')
  await editor.getByRole('button', { name: 'Copy screenshot', exact: true }).waitFor()
  await editor.screenshot({ path: join(artifacts, 'capture-editor-en.png') })
  assert.equal(await editor.locator('html').getAttribute('lang'), 'en')
  await editor.getByRole('button', { name: 'Cancel', exact: true }).click()
  await application.evaluate(({ app }) => { app.emit('second-instance'); app.emit('second-instance') })
  assert.equal((await inspect()).dialogs.filter(dialog => dialog.message === '允许拾贴粘贴到原输入框' || dialog.message === 'Allow Shitie to paste into the original input').length, 1,
    '截图完成、取消及重新显示主窗口都不应重复弹出辅助功能引导')
  console.log('✓ 未授权辅助功能也能截图，截图返回和反复打开主窗口不重复提示，查看截图权限准确定位屏幕录制页')
  const before = (await inspect()).sources
  await application.evaluate(() => { globalThis.captureTest.permission = 'denied'; globalThis.captureTest.permissionResponse = 1 })
  await page.evaluate(() => window.clipboardApi.startScreenshot())
  assert.equal((await inspect()).sources, before)
  assert.equal((await inspect()).permissionRequests, 0, '取消授权引导不发起原生权限请求')
  assert.equal((await inspect()).dialogs.at(-1).message, 'Allow Shitie to capture your screen')
  await application.evaluate(() => { globalThis.captureTest.permissionResponse = 0; globalThis.captureTest.urls = [] })
  await page.evaluate(() => window.clipboardApi.startScreenshot())
  assert.equal((await inspect()).urls.at(-1), 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
  assert.equal((await inspect()).sources, before, '授权入口不读取屏幕，避免将屏幕枚举作为权限申请')
  assert.equal((await inspect()).permissionRequests, 1, '显式点击去授权后为当前应用签名重新申请，包括 denied 状态')
  await application.evaluate(() => { globalThis.captureTest.permission = 'not-determined'; globalThis.captureTest.urls = [] })
  await page.evaluate(() => window.clipboardApi.openScreenCapturePermissions())
  assert.equal((await inspect()).permissionPageAtRequest.at(-1), 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture', '应先打开正确设置页再请求系统权限')
  assert.equal((await inspect()).permissionRequests, 2, '首次请求也使用原生系统权限入口')
  assert.equal((await inspect()).sources, before, '权限申请不读取屏幕画面')
  assert.equal(application.windows().filter(view => view.url().endsWith('#capture')).length, 0, '未授权不进入编辑器')
  await application.evaluate(() => { globalThis.captureTest.permission = 'granted' })
  editor = await capture()
  assert.equal((await inspect()).permissionRequests, 2, '授权生效后直接进入截图，不再次请求权限')
  await editor.evaluate(() => window.clipboardApi.cancelCapture()).catch(error => { if (!editor.isClosed()) throw error })
  await waitFor(() => editor.isClosed(), '授权后截图可正常取消')
  await waitFor(() => application.windows().filter(view => view.url().endsWith('#capture')).length === 0, '取消后所有屏幕的截图窗口均关闭')
  // 模拟退出期间窗口已销毁，系统随后再发送激活事件。
  await application.evaluate(({ app, BrowserWindow }) => {
    BrowserWindow.getAllWindows().find(view => view.webContents.getURL().endsWith('#popup')).destroy()
    app.emit('activate', {}, false)
  })
  assert.deepEqual(issues, [])
  console.log('✓ 英文截图界面、全屏选取和首次权限引导正常；未授权不进入编辑器，无渲染错误')
} catch (error) {
  for (const view of application?.windows() ?? []) if (view.url().endsWith('#capture')) await view.screenshot({ path: join(artifacts, 'capture-failure.png') }).catch(() => {})
  throw error
} finally {
  if (application) {
    if (original !== undefined) {
      await page.evaluate(() => window.clipboardApi.setPaused(true)).catch(() => {})
      await application.evaluate((_, items) => globalThis.captureClipboard.write(items.map(item => ({ representations: item.representations.map(rep => ({ type: rep.type, data: Buffer.from(rep.data, 'base64') })) }))), original).catch(() => {})
    }
    await application.close()
  }
  rmSync(directory, { recursive: true, force: true })
}
