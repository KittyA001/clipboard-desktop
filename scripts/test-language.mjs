import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { _electron as electron } from 'playwright'

// 使用独立数据库和模拟系统设置，不改动日常历史、剪贴板和登录项。
const root = fileURLToPath(new URL('../', import.meta.url))
const directory = mkdtempSync(join(tmpdir(), 'shitie-language-'))
const artifacts = join(root, 'artifacts')
mkdirSync(artifacts, { recursive: true })
const bootstrap = join(directory, 'bootstrap.mjs')
writeFileSync(bootstrap, `
  import { createRequire } from 'node:module';
  const require = createRequire(${JSON.stringify(join(root, 'package.json'))});
  const { app, dialog, globalShortcut, Tray } = require('electron');
  app.setAppPath(${JSON.stringify(root)});
  Object.defineProperty(app, 'isPackaged', { get: () => true });
  Object.defineProperty(process, 'resourcesPath', { value: ${JSON.stringify(join(root, 'resources'))} });
  globalThis.languageTest = { approval: false, dialogs: [], trayLabels: [], shortcuts: 0 };
  app.setLoginItemSettings = () => {};
  app.getLoginItemSettings = () => ({ openAtLogin: false, status: globalThis.languageTest.approval ? 'requires-approval' : 'not-registered', wasOpenedAtLogin: false });
  globalShortcut.register = () => { globalThis.languageTest.shortcuts++; return true; };
  globalShortcut.unregister = () => {};
  globalShortcut.unregisterAll = () => {};
  dialog.showMessageBox = async (_, options) => { globalThis.languageTest.dialogs.push(options); return { response: 1 }; };
  const originalSetMenu = Tray.prototype.setContextMenu;
  Tray.prototype.setContextMenu = function(menu) { globalThis.languageTest.trayLabels = menu.items.map(item => item.label); originalSetMenu.call(this, menu); };
  require.cache[${JSON.stringify(join(root, 'resources/bin/paste-bridge.node'))}] = { exports: { isTrusted: () => false } };
  require.cache[${JSON.stringify(join(root, 'resources/bin/clipboard-bridge.node'))}] = { exports: { changeCount: () => 0, read: () => ({ concealed: true, changeCount: 0 }) } };
  await import(${JSON.stringify(pathToFileURL(join(root, 'out/main/index.js')).href)});
`)
let application
const issues = []

// 等待真实渲染页面和主进程初始化完成。
async function launch() {
  application = await electron.launch({ args: [bootstrap], cwd: root, timeout: 15000, env: { ...process.env, SHITIE_DATA_DIR: join(directory, 'data'), ELECTRON_RENDERER_URL: '' } })
  await application.firstWindow()
  await application.evaluate(async () => {
    const deadline = Date.now() + 12000;
    while (globalThis.languageTest.shortcuts === 0) {
      if (Date.now() >= deadline) throw new Error('应用初始化超时');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  })
  const page = application.windows().find(view => !view.url().endsWith('#popup'))
  const popup = application.windows().find(view => view.url().endsWith('#popup'))
  for (const view of [page, popup]) view.on('pageerror', error => issues.push(error.message))
  await page.waitForFunction(() => window.clipboardApi !== undefined)
  return { page, popup }
}

// 常规窗口、最小窗口和系统待批准状态均应完整显示设置内容。
async function verifyLayout(page, language) {
  for (const [width, height] of [[1080, 750], [900, 620]]) {
    await application.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows().find(view => !view.webContents.getURL().endsWith('#popup')).setSize(...size), [width, height])
    await page.waitForFunction(size => innerWidth === size[0] && innerHeight === size[1], [width, height])
    for (const approval of [false, true]) {
      await application.evaluate(({ BrowserWindow }, next) => {
        globalThis.languageTest.approval = next
        BrowserWindow.getAllWindows().forEach(view => view.webContents.send('history:changed'))
      }, approval)
      await page.locator('.login-item-settings').waitFor({ state: approval ? 'visible' : 'hidden' })
      const layout = await page.locator('.settings-modal').evaluate(element => {
        const rect = element.getBoundingClientRect()
        const style = getComputedStyle(element)
        return { top: rect.top, bottom: rect.bottom, height: innerHeight, widthOverflow: element.scrollWidth > element.clientWidth, heightOverflow: element.scrollHeight > element.clientHeight, padding: [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft] }
      })
      assert.deepEqual(layout.padding, ['18px', '18px', '18px', '18px'])
      assert.equal(layout.widthOverflow || layout.heightOverflow, false)
      assert.ok(layout.top >= 0 && layout.bottom <= layout.height, JSON.stringify({ language, width, height, approval, ...layout }))
    }
  }
  await page.getByRole('dialog').screenshot({ path: join(artifacts, `settings-${language}.png`) })
  await page.getByRole('tab', { name: language === 'en' ? 'Screenshots & pins' : '截图与贴图' }).click()
  assert.equal(await page.locator('.settings-modal').evaluate(element => {
    const rect = element.getBoundingClientRect()
    return rect.top >= 0 && rect.bottom <= innerHeight && element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight
  }), true)
  await page.getByRole('dialog').screenshot({ path: join(artifacts, `settings-capture-${language}.png`) })
  await page.getByRole('tab', { name: language === 'en' ? 'General' : '通用', exact: true }).click()

}

try {
  let { page, popup } = await launch()
  assert.equal((await page.evaluate(() => window.clipboardApi.getState())).settings.language, 'zh-CN')
  await page.getByRole('button', { name: '偏好设置', exact: true }).click()
  assert.deepEqual(await page.locator('#language option').evaluateAll(options => options.map(option => [option.value, option.textContent])), [['zh-CN', '简体中文'], ['en', 'English']])
  await verifyLayout(page, 'zh-CN')
  await page.getByLabel('语言', { exact: true }).selectOption('en')
  await page.getByRole('button', { name: '取消', exact: true }).click()
  assert.equal((await page.evaluate(() => window.clipboardApi.getState())).settings.language, 'zh-CN')
  await page.getByRole('button', { name: '偏好设置', exact: true }).click()
  assert.equal(await page.locator('#language').inputValue(), 'zh-CN')
  await page.locator('#language').selectOption('en')
  await page.getByRole('button', { name: '保存设置', exact: true }).click()
  await page.getByRole('heading', { name: 'All history' }).waitFor()
  await page.getByRole('status').filter({ hasText: 'Preferences saved' }).waitFor()
  await popup.getByText('Paste history', { exact: true }).waitFor({ state: 'attached' })
  assert.equal(await page.locator('html').getAttribute('lang'), 'en')
  assert.equal(await popup.locator('html').getAttribute('lang'), 'en')
  const menus = await application.evaluate(({ Menu }) => ({ labels: Menu.getApplicationMenu().items.map(item => item.label), tray: globalThis.languageTest.trayLabels }))
  assert.deepEqual(menus.labels, ['Shitie', 'Edit', 'Window'])
  assert.ok(menus.tray.includes('Preferences…') && menus.tray.includes('Quit Shitie'))
  await assert.rejects(page.evaluate(async () => { const state = await window.clipboardApi.getState(); await window.clipboardApi.updateSettings({ ...state.settings, historyLimit: 9 }) }), /integer from 10 to 5000/)
  await page.getByRole('button', { name: 'Preferences', exact: true }).click()
  await verifyLayout(page, 'en')
  const englishUi = await page.getByRole('dialog').innerText()
  assert.equal(/[\u4e00-\u9fff]/u.test(englishUi.replace('简体中文', '')), false, englishUi)
  await page.getByRole('button', { name: 'Close preferences', exact: true }).click()
  await application.evaluate(({ app }) => app.emit('activate', {}, false))
  const permission = await application.evaluate(() => globalThis.languageTest.dialogs.at(-1))
  assert.equal(permission.message, '允许拾贴粘贴到原输入框')
  assert.deepEqual(permission.buttons, ['去授权', '稍后'])
  assert.equal(await application.evaluate(() => globalThis.languageTest.dialogs.length), 1, '自动授权引导只展示一次')
  await application.close()
  application = undefined
  ;({ page, popup } = await launch())
  assert.equal(await application.evaluate(() => globalThis.languageTest.dialogs.length), 1, '重启后未授权会重新引导')
  await page.getByRole('heading', { name: 'All history' }).waitFor()
  assert.equal((await page.evaluate(() => window.clipboardApi.getState())).settings.language, 'en')
  await page.getByRole('button', { name: 'Preferences', exact: true }).click()
  await page.locator('#language').selectOption('zh-CN')
  await page.getByRole('button', { name: 'Save settings', exact: true }).click()
  await page.getByRole('heading', { name: '全部历史' }).waitFor()
  await popup.getByText('粘贴历史', { exact: true }).waitFor({ state: 'attached' })
  assert.deepEqual(issues, [])
  console.log('✓ 默认中文、两种语言、取消、保存、主界面和浮窗同步、菜单和错误翻译、授权引导、重启保留、两种语言最小窗口布局均通过')
} finally {
  await application?.close()
  rmSync(directory, { recursive: true, force: true })
}
