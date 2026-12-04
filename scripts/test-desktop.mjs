import assert from 'node:assert/strict'
import { existsSync, readFileSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright'
import { execFileSync, spawn } from 'node:child_process'

// 使用真实 Electron 和独立数据库，结束前恢复系统剪贴板。
const root = fileURLToPath(new URL('../', import.meta.url))
const directory = mkdtempSync(join(tmpdir(), 'shitie-desktop-test-'))
const artifacts = join(root, 'artifacts')
mkdirSync(artifacts, { recursive: true })
let application
let page
let clipboardSaved = false
let targetProcess
const issues = []

async function launch() {
  application = await electron.launch({
    executablePath: process.env.SHITIE_EXECUTABLE_PATH,
    args: process.env.SHITIE_EXECUTABLE_PATH ? [] : [root], cwd: root,
    env: { ...process.env, SHITIE_DATA_DIR: directory }, timeout: 30000
  })
  await application.firstWindow()
  await waitUntil(() => application.windows().some((view) => view.url().includes('index.html') && !view.url().endsWith('#popup')), '管理页面加载')
  page = application.windows().find((view) => view.url().includes('index.html') && !view.url().endsWith('#popup'))
  page.on('pageerror', (error) => issues.push(error.message))
  await page.waitForFunction(() => window.clipboardApi !== undefined)
  await page.waitForFunction(() => !document.body.textContent.includes('正在读取本地历史'))
  await waitUntil(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((view) => !view.webContents.getURL().endsWith('#popup')).isVisible()), '启动后显示管理窗口')
}

async function state() {
  return page.evaluate(() => window.clipboardApi.getState())
}

// 从应用主进程读取原生模块，避免测试子程序继承 Codex 权限而掩盖问题。
async function nativeContext() {
  return application.evaluate(({ app, systemPreferences }) => {
    const { createRequire } = process.getBuiltinModule('node:module')
    const { join } = process.getBuiltinModule('node:path')
    const require = createRequire(join(app.getAppPath(), 'package.json'))
    const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
    const bridge = require(join(resources, 'bin/paste-bridge.node'))
    return {
      mainPid: process.pid, nativePid: bridge.processId, trusted: bridge.isTrusted(),
      electronTrusted: systemPreferences.isTrustedAccessibilityClient(false), frontmostPid: bridge.getTarget().pid
    }
  })
}

// 在 Node 端等待异步 IPC 结果，避免把未完成的 Promise 当作成功条件。
async function waitForState(predicate, description) {
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    const current = await state()
    if (predicate(current)) return current
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error(`等待超时：${description}`)
}

async function waitForEntry(text) {
  const current = await waitForState((result) => result.entries.some((entry) => entry.text === text), '剪贴板文本入库')
  return current.entries.find((entry) => entry.text === text)
}

async function showWindow() {
  await application.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find((view) => !view.webContents.getURL().endsWith('#popup'))
    window.show()
    window.focus()
    window.webContents.send('window:shown')
  })
}

async function waitUntil(check, description) {
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`等待超时：${description}`)
}

async function verifyNativePaste(popup) {
  const bundle = join(directory, 'PasteTarget.app/Contents')
  mkdirSync(join(bundle, 'MacOS'), { recursive: true })
  const executable = join(bundle, 'MacOS/PasteTarget')
  writeFileSync(join(bundle, 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>PasteTarget</string><key>CFBundleIdentifier</key><string>local.shitie.test-target</string><key>CFBundleName</key><string>拾贴粘贴验证</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>')
  execFileSync('xcrun', ['swiftc', '-O', '-module-cache-path', '/private/tmp/shitie-swift-module-cache', join(root, 'tests/paste-target.swift'), '-o', executable])
  const output = join(directory, 'paste-result.json')
  const readResult = () => existsSync(output) ? JSON.parse(readFileSync(output, 'utf8')) : null
  await page.evaluate(async () => {
    const current = await window.clipboardApi.getState()
    await window.clipboardApi.updateSettings({ ...current.settings, shortcut: 'Alt+V' })
  })
  targetProcess = spawn(executable, [output], { stdio: ['pipe', 'ignore', 'inherit'] })
  await waitUntil(() => readResult() !== null, '原生输入框就绪')
  await waitUntil(async () => (await nativeContext()).frontmostPid === targetProcess.pid, '原生输入框成为前台应用')
  execFileSync(executable, ['--show-history'])
  await waitUntil(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((view) => view.webContents.getURL().endsWith('#popup')).isVisible()), '⌥V 唤起浮窗')
  await popup.waitForFunction(() => document.querySelector('.popup-entry-text')?.textContent === '浮窗粘贴验证')
  const panelBounds = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((view) => view.webContents.getURL().endsWith('#popup')).getBounds())
  const firstEntry = await popup.getByRole('option').first().boundingBox()
  execFileSync(executable, ['--click', String(panelBounds.x + firstEntry.x + firstEntry.width / 2), String(panelBounds.y + firstEntry.y + firstEntry.height / 2)])
  await waitUntil(() => readResult()?.text === '浮窗粘贴验证', '点击后跨应用粘贴文本')
  await waitUntil(() => application.evaluate(({ globalShortcut }) => globalShortcut.isRegistered('Alt+V')), '原生粘贴完成后恢复快捷键')
  assert.equal(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((view) => view.webContents.getURL().endsWith('#popup')).isVisible()), false)
  console.log('✓ 系统 ⌥V 唤起浮窗后，首次原生鼠标单击即粘贴到原输入框')

  await application.evaluate(async ({ clipboard, ClipboardItem, nativeImage }, path) => {
    const bytes = nativeImage.createFromPath(path).toPNG()
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(bytes)], { type: 'image/png' }) })])
  }, join(root, 'resources/icon.png'))
  await waitForState((result) => result.entries.some((entry) => entry.kind === 'image'), '图片入库')
  // 剪贴板写入完成后再激活接收端，避免系统焦点切换吞掉测试快捷键。
  targetProcess.stdin.write('clear\n')
  await waitUntil(() => readResult()?.text === '', '清空测试输入框')
  await waitUntil(async () => (await nativeContext()).frontmostPid === targetProcess.pid, '原生输入框重新成为前台应用')
  execFileSync(executable, ['--show-history'])
  await waitUntil(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((view) => view.webContents.getURL().endsWith('#popup')).isVisible()), '再次 ⌥V 唤起浮窗')
  await popup.waitForFunction(() => document.querySelector('input')?.value === '' && document.querySelector('[aria-selected="true"] .popup-thumbnail') !== null)
  await popup.waitForFunction(() => document.hasFocus())
  execFileSync(executable, ['--press-enter'])
  await waitUntil(() => readResult()?.attachments === 1, '回车跨应用粘贴图片')
  console.log('✓ 再次 ⌥V 正常唤起，回车将图片粘贴到原生输入框')
  targetProcess.kill()
  targetProcess = undefined
}

try {
  await launch()
  const native = await nativeContext()
  assert.equal(native.nativePid, native.mainPid, '原生粘贴必须在应用主进程内执行')
  assert.equal(native.trusted, native.electronTrusted, '原生权限必须与 Electron 主进程一致')
  assert.equal((await state()).accessibilityGranted, native.trusted, '设置页必须反映实际粘贴权限')
  console.log('✓ 原生粘贴与 Electron 共用主进程，权限状态与设置页一致')
  await application.evaluate(async ({ clipboard, ClipboardItem }) => {
    const items = await clipboard.read()
    const snapshot = []
    for (const item of items) {
      if (item.types.length === 0) continue
      const payload = {}
      for (const type of item.types) payload[type] = await item.getType(type)
      snapshot.push(new ClipboardItem(payload))
    }
    globalThis.shitieOriginalClipboard = snapshot
  })
  clipboardSaved = true
  await page.evaluate(() => window.clipboardApi.clearHistory())

  await application.evaluate(async ({ clipboard }) => {
    await clipboard.writeText('Vue 3 + TypeScript\n每一次复制，都有迹可循。')
  })
  const first = await waitForEntry('Vue 3 + TypeScript\n每一次复制，都有迹可循。')
  await application.evaluate(async ({ clipboard }) => {
    await clipboard.writeText('https://vuejs.org/guide/introduction.html')
  })
  await waitForEntry('https://vuejs.org/guide/introduction.html')
  await page.evaluate((id) => window.clipboardApi.togglePin(id), first.id)
  assert.equal((await state()).entries[0].pinned, true)
  console.log('✓ 真实系统文本捕获、中文和置顶')

  const imagePath = join(root, 'resources/icon.png')
  await application.evaluate(async ({ clipboard, ClipboardItem, nativeImage }, path) => {
    const bytes = nativeImage.createFromPath(path).toPNG()
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(bytes)], { type: 'image/png' }) })])
  }, imagePath)
  await waitForState((result) => result.entries.some((item) => item.kind === 'image'), '图片入库')
  assert.equal(readdirSync(join(directory, 'images')).length, 1)
  await page.getByRole('button', { name: '图片', exact: false }).first().click()
  await page.locator('.image-preview img').waitFor()
  await page.waitForFunction(() => document.querySelector('.image-preview img')?.naturalWidth === 1024)
  await page.getByRole('button', { name: '复制内容' }).click()
  assert.equal(await application.evaluate(async ({ clipboard }) => clipboard.has('image/png')), true)
  console.log('✓ 图片捕获、协议加载、预览和复制回系统剪贴板')

  await showWindow()
  await page.getByRole('navigation').getByRole('button', { name: '全部历史' }).click()
  await page.getByRole('searchbox').fill('TypeScript')
  await page.waitForFunction(() => document.querySelectorAll('.entry-card').length === 1)
  await page.getByRole('searchbox').press('Enter')
  assert.equal(await application.evaluate(async ({ clipboard }) => clipboard.readText()), first.text)
  assert.equal(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((view) => !view.webContents.getURL().endsWith('#popup')).isVisible()), false)
  await showWindow()
  await page.getByRole('searchbox').fill('')
  await page.getByRole('searchbox').press('ArrowDown')
  assert.equal(await page.locator('.entry-card[aria-selected="true"]').count(), 1)
  console.log('✓ 文本搜索、键盘选择、回车复制和隐藏面板')

  await page.getByRole('button', { name: '偏好设置' }).click()
  await page.locator('.shortcut-recorder').click()
  await page.keyboard.press('Control+Alt+Shift+9')
  await page.getByRole('spinbutton').fill('10')
  await page.getByRole('button', { name: '保存设置' }).click()
  await waitForState((result) => result.settings.historyLimit === 10, '偏好设置保存')
  const configured = (await state()).settings
  assert.equal(configured.shortcut, 'Control+Alt+Shift+9')
  assert.equal(await application.evaluate(({ globalShortcut }, key) => globalShortcut.isRegistered(key), configured.shortcut), true)
  console.log('✓ 偏好设置、快捷键录制和系统注册')

  await page.evaluate(() => window.clipboardApi.setPaused(true))
  await application.evaluate(async ({ clipboard }) => { await clipboard.writeText('暂停期间不应入库') })
  await new Promise((resolve) => setTimeout(resolve, 900))
  assert.equal((await state()).entries.some((entry) => entry.text === '暂停期间不应入库'), false)
  await page.evaluate(() => window.clipboardApi.setPaused(false))
  await waitForEntry('暂停期间不应入库')
  await page.evaluate(() => window.clipboardApi.setPaused(true))
  await page.evaluate(async () => {
    const current = await window.clipboardApi.getState()
    const temporary = current.entries.find((item) => item.text === '暂停期间不应入库')
    if (temporary) await window.clipboardApi.deleteEntry(temporary.id)
  })
  console.log('✓ 暂停、恢复和删除')

  await page.getByRole('searchbox').fill('')
  await page.locator('.entry-card').first().click()
  await page.screenshot({ path: join(artifacts, 'desktop.png') })
  await page.getByRole('button', { name: '偏好设置' }).click()
  await page.screenshot({ path: join(artifacts, 'settings.png') })
  await page.getByRole('button', { name: '关闭设置' }).click()

  // 暂存原剪贴板为可跨进程保存的字节，重启后继续恢复。
  const original = await application.evaluate(async () => {
    const result = []
    for (const item of globalThis.shitieOriginalClipboard) {
      const payload = {}
      for (const type of item.types) {
        const value = await item.getType(type)
        payload[type] = value instanceof Blob ? { bytes: Array.from(new Uint8Array(await value.arrayBuffer())), mime: value.type } : { value }
      }
      result.push(payload)
    }
    return result
  })
  await application.evaluate(async ({ clipboard }, text) => clipboard.writeText(text), first.text)
  const count = (await state()).entries.length
  await application.close()
  application = undefined
  clipboardSaved = false
  await launch()
  await application.evaluate(async ({ ClipboardItem }, saved) => {
    globalThis.shitieOriginalClipboard = saved.map((payload) => new ClipboardItem(Object.fromEntries(Object.entries(payload).map(([type, data]) => [type, 'bytes' in data ? new Blob([new Uint8Array(data.bytes)], { type: data.mime }) : data.value]))))
  }, original)
  clipboardSaved = true
  await page.evaluate(() => window.clipboardApi.setPaused(true))
  assert.equal((await state()).entries.length, count)
  assert.deepEqual((await state()).settings, configured)
  assert.equal((await state()).entries[0].pinned, true)
  console.log('✓ 实际应用退出重启后保留历史、置顶和快捷键')

  await page.getByRole('button', { name: '清空全部历史', exact: true }).click()
  await page.getByRole('button', { name: '保留历史' }).click()
  assert.equal((await state()).entries.length, count)
  await page.getByRole('button', { name: '清空全部历史', exact: true }).click()
  await page.getByRole('button', { name: '确认清空' }).click()
  await waitForState((result) => result.entries.length === 0, '历史清空')
  assert.equal(readdirSync(join(directory, 'images')).length, 0)
  await page.screenshot({ path: join(artifacts, 'empty.png') })
  assert.deepEqual(issues, [])
  console.log('✓ 清空确认、图片文件清理，无渲染进程错误')

  // 再次双击应用应重开管理界面；快捷键对应的历史入口保持独立。
  await application.evaluate(async ({ clipboard }) => { await clipboard.writeText('浮窗粘贴验证') })
  await page.evaluate(() => window.clipboardApi.setPaused(false))
  await waitForEntry('浮窗粘贴验证')
  await page.evaluate(() => window.clipboardApi.hideWindow())
  await application.evaluate(({ app }) => app.hide())
  const executable = await application.evaluate(({ app }) => app.getPath('exe'))
  const processArgs = process.env.SHITIE_EXECUTABLE_PATH ? [] : [root]
  const second = spawn(executable, processArgs, { cwd: root, env: { ...process.env, SHITIE_DATA_DIR: directory }, stdio: 'ignore' })
  await new Promise((resolve, reject) => { second.once('exit', resolve); second.once('error', reject) })
  await waitUntil(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((view) => !view.webContents.getURL().endsWith('#popup')).isVisible()), '再次启动显示管理界面')
  await page.evaluate(() => window.clipboardApi.hideWindow())
  await application.evaluate(({ app }) => app.hide())
  await application.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('paste-history').click())
  console.log('✓ 首次启动与再次双击均显示管理界面')
  const popup = application.windows().find((view) => view.url().endsWith('#popup'))
  assert.ok(popup)
  await popup.locator('.paste-popup').waitFor()
  await popup.waitForFunction(() => document.hasFocus())
  assert.equal(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((view) => !view.webContents.getURL().endsWith('#popup')).isVisible()), false)
  const bounds = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((view) => view.webContents.getURL().endsWith('#popup')).getBounds())
  assert.equal(bounds.width, 370)
  assert.equal(bounds.height, 430)
  await popup.getByRole('searchbox').fill('浮窗')
  assert.equal(await popup.getByRole('option').count(), 1)
  if (!(await state()).accessibilityGranted) {
    await popup.getByRole('option').click()
    await popup.getByRole('alert').waitFor()
    assert.match(await popup.getByRole('alert').innerText(), /辅助功能/)
    console.log('✓ 未授权时阻止模拟粘贴并提供明确授权入口')
  }
  await popup.screenshot({ path: join(artifacts, 'popup.png') })
  await popup.getByRole('searchbox').press('Escape')
  assert.equal(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((view) => view.webContents.getURL().endsWith('#popup')).isVisible()), false)
  console.log('✓ 370×430 小浮窗、搜索、点击选择、Esc 关闭，主窗口保持隐藏')
  if ((await state()).accessibilityGranted) await verifyNativePaste(popup)
  else console.log('待用户授权辅助功能后，才能验证跨应用自动粘贴。')
  console.log(`桌面验证全部通过，截图位于 ${artifacts}`)
} catch (error) {
  if (page && !page.isClosed()) await page.screenshot({ path: join(artifacts, 'failure.png') }).catch(() => {})
  if (application) {
    console.error('窗口状态：', await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((view) => ({ url: view.webContents.getURL(), visible: view.isVisible(), focused: view.isFocused() }))))
    const popup = application.windows().find((view) => view.url().endsWith('#popup'))
    if (popup) {
      await popup.screenshot({ path: join(artifacts, 'popup-failure.png') }).catch(() => {})
      console.error('浮窗状态：', await popup.locator('body').innerText().catch(() => ''))
    }
    const resultPath = join(directory, 'paste-result.json')
    if (existsSync(resultPath)) console.error('原生输入框：', readFileSync(resultPath, 'utf8'))
  }
  console.error(error)
  process.exitCode = 1
} finally {
  targetProcess?.kill()
  if (application) {
    if (clipboardSaved) {
      await page.evaluate(() => window.clipboardApi.setPaused(true)).catch(() => {})
      await application.evaluate(async ({ clipboard }) => {
        if (globalThis.shitieOriginalClipboard.length > 0) await clipboard.write(globalThis.shitieOriginalClipboard)
        else clipboard.clear()
      }).catch((error) => console.error('恢复原剪贴板失败：', error))
    }
    await application.close().catch(() => {})
  }
  rmSync(directory, { recursive: true, force: true })
}
