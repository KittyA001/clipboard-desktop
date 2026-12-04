import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { _electron as electron } from 'playwright'

// 运行真实主进程和界面，仅模拟登录项接口，不修改系统启动设置。
const root = fileURLToPath(new URL('../', import.meta.url))
const directory = mkdtempSync(join(tmpdir(), 'shitie-login-test-'))
const artifacts = join(root, 'artifacts')
mkdirSync(artifacts, { recursive: true })
let application

async function launch(mode, initial = {}) {
  const bootstrap = join(directory, `${mode}.mjs`)
  writeFileSync(bootstrap, `
    import { createRequire } from 'node:module';
    const require = createRequire(${JSON.stringify(join(root, 'package.json'))});
    const { app, dialog, globalShortcut, shell } = require('electron');
    app.setAppPath(${JSON.stringify(root)});
    Object.defineProperty(app, 'isPackaged', { get: () => ${mode !== 'development'} });
    Object.defineProperty(process, 'resourcesPath', { value: ${JSON.stringify(join(root, 'resources'))} });
    globalThis.loginTest = { openAtLogin: ${mode === 'login'}, status: ${JSON.stringify(mode === 'login' ? 'enabled' : 'not-registered')}, wasOpenedAtLogin: ${mode === 'login'}, writes: [], reads: 0, nextResult: 'success', dialogs: 0, shortcuts: 0, openedUrls: [], ...${JSON.stringify(initial)} };
    app.getLoginItemSettings = () => { globalThis.loginTest.reads++; return { ...globalThis.loginTest }; };
    app.setLoginItemSettings = ({ openAtLogin }) => {
      const test = globalThis.loginTest;
      test.writes.push(openAtLogin);
      if (test.nextResult === 'error') throw new Error('模拟系统拒绝修改');
      if (test.nextResult === 'unchanged') return;
      test.openAtLogin = openAtLogin && test.nextResult !== 'approval';
      test.status = openAtLogin ? (test.nextResult === 'approval' ? 'requires-approval' : 'enabled') : 'not-registered';
    };
    globalShortcut.register = () => { globalThis.loginTest.shortcuts++; return true; };
    globalShortcut.unregister = () => {};
    globalShortcut.unregisterAll = () => {};
    dialog.showMessageBox = async () => { globalThis.loginTest.dialogs++; return { response: 1 }; };
    shell.openExternal = async url => { globalThis.loginTest.openedUrls.push(url); };
    await import(${JSON.stringify(pathToFileURL(join(root, 'out/main/index.js')).href)});
  `)
  application = await electron.launch({
    args: [bootstrap], cwd: root,
    env: { ...process.env, SHITIE_DATA_DIR: join(directory, mode), ELECTRON_RENDERER_URL: '' }
  })
  await application.firstWindow()
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    if (await application.evaluate(() => globalThis.loginTest.shortcuts > 0)) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.ok(await application.evaluate(() => globalThis.loginTest.shortcuts > 0), '启动应完成快捷键注册')
  const page = application.windows().find(view => view.url().includes('index.html') && !view.url().endsWith('#popup'))
  assert.ok(page)
  await page.waitForFunction(() => window.clipboardApi !== undefined)
  return page
}

// 模拟在系统设置中修改登录项，并通过已有状态事件刷新界面。
async function setSystemState(values) {
  await application.evaluate(({ BrowserWindow }, next) => {
    Object.assign(globalThis.loginTest, next)
    for (const view of BrowserWindow.getAllWindows()) view.webContents.send('history:changed')
  }, values)
}

try {
  let page = await launch('development')
  await page.getByRole('button', { name: '偏好设置', exact: true }).click()
  assert.equal(await page.getByRole('switch', { name: '开机启动' }).isDisabled(), true)
  await assert.rejects(page.evaluate(() => window.clipboardApi.setOpenAtLogin(true)), /打包后/)
  assert.equal(await application.evaluate(() => globalThis.loginTest.reads), 0)
  assert.deepEqual(await application.evaluate(() => globalThis.loginTest.writes), [])
  console.log('✓ 开发版禁用开关，IPC 同样阻止注册 Electron')
  await application.close()
  application = undefined

  // 首次默认开启；用户关闭后再次启动不会被默认逻辑重新开启。
  page = await launch('fresh')
  assert.deepEqual(await application.evaluate(() => globalThis.loginTest.writes), [true])
  assert.equal((await page.evaluate(() => window.clipboardApi.getState())).loginItem.openAtLogin, true)
  await page.getByRole('button', { name: '偏好设置', exact: true }).click()
  await page.getByRole('switch', { name: '开机启动' }).click()
  await page.waitForFunction(() => document.querySelector('[role="switch"]').getAttribute('aria-checked') === 'false')
  await application.close()
  application = undefined
  page = await launch('fresh')
  assert.deepEqual(await application.evaluate(() => globalThis.loginTest.writes), [])
  assert.equal((await page.evaluate(() => window.clipboardApi.getState())).loginItem.openAtLogin, false)
  await application.close()
  application = undefined
  console.log('✓ 首次默认开启；应用内关闭后重启保持关闭')

  page = await launch('system-disabled')
  assert.deepEqual(await application.evaluate(() => globalThis.loginTest.writes), [true])
  await application.close()
  application = undefined
  page = await launch('system-disabled', { openAtLogin: false, status: 'not-registered' })
  assert.deepEqual(await application.evaluate(() => globalThis.loginTest.writes), [])
  assert.equal((await page.evaluate(() => window.clipboardApi.getState())).loginItem.openAtLogin, false)
  await application.close()
  application = undefined
  console.log('✓ 系统设置中关闭后，重启也不会重新注册')

  for (const mode of ['already-enabled', 'already-pending', 'approval', 'error', 'unchanged']) {
    const initial = mode === 'already-enabled' ? { openAtLogin: true, status: 'enabled' }
      : mode === 'already-pending' ? { status: 'requires-approval' }
      : { nextResult: mode }
    page = await launch(mode, initial)
    const expectedWrites = mode.startsWith('already-') ? [] : [true]
    assert.deepEqual(await application.evaluate(() => globalThis.loginTest.writes), expectedWrites)
    const state = await page.evaluate(() => window.clipboardApi.getState())
    assert.equal(state.loginItem.openAtLogin, mode === 'already-enabled')
    assert.equal(state.loginItem.requiresApproval, mode === 'approval' || mode === 'already-pending')
    if (state.loginItem.requiresApproval) {
      await page.getByRole('button', { name: '偏好设置', exact: true }).click()
      await page.getByRole('button', { name: '打开登录项设置' }).waitFor()
    }
    await application.close()
    application = undefined
    page = await launch(mode, initial)
    assert.deepEqual(await application.evaluate(() => globalThis.loginTest.writes), [])
    await application.close()
    application = undefined
  }
  console.log('✓ 已开启和待批准不重复注册；首次需批准或系统拒绝时状态真实且正常启动，重启不重复请求')

  page = await launch('login')
  const background = await application.evaluate(({ app, BrowserWindow }) => ({
    visible: BrowserWindow.getAllWindows().some(view => view.isVisible()),
    dockVisible: app.dock.isVisible(), dialogs: globalThis.loginTest.dialogs
  }))
  assert.deepEqual(background, { visible: false, dockVisible: false, dialogs: 0 })
  await application.evaluate(({ app }) => app.emit('activate', {}, false))
  assert.equal(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some(view => view.isVisible())), false)
  await page.evaluate(() => window.clipboardApi.openManager())
  assert.equal(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some(view => view.isVisible())), true)
  assert.equal(await application.evaluate(({ app }) => app.dock.isVisible()), false)
  console.log('✓ 登录和系统激活均保持后台；显式打开管理界面也不显示 Dock 图标')

  assert.deepEqual(await application.evaluate(() => globalThis.loginTest.writes), [])
  await setSystemState({ openAtLogin: false, status: 'not-registered' })
  await page.getByRole('button', { name: '偏好设置', exact: true }).click()
  const toggle = page.getByRole('switch', { name: '开机启动' })
  await toggle.click()
  await page.waitForFunction(() => document.querySelector('[role="switch"]').getAttribute('aria-checked') === 'true')
  await toggle.click()
  await page.waitForFunction(() => document.querySelector('[role="switch"]').getAttribute('aria-checked') === 'false')
  assert.deepEqual(await application.evaluate(() => globalThis.loginTest.writes), [true, false])
  await setSystemState({ openAtLogin: true, status: 'enabled' })
  await page.waitForFunction(() => document.querySelector('[role="switch"]').getAttribute('aria-checked') === 'true')
  await toggle.click()
  await page.waitForFunction(() => document.querySelector('[role="switch"]').getAttribute('aria-checked') === 'false')
  console.log('✓ 开关即时开启和关闭，系统外部修改后界面同步真实状态')

  await setSystemState({ nextResult: 'approval' })
  await toggle.click()
  await page.getByRole('button', { name: '打开登录项设置' }).waitFor()
  assert.equal(await toggle.getAttribute('aria-checked'), 'false')
  await page.getByRole('button', { name: '打开登录项设置' }).click()
  assert.match((await application.evaluate(() => globalThis.loginTest.openedUrls))[0], /LoginItems/)
  console.log('✓ 待系统批准时不误报已开启，并提供系统设置入口')

  await setSystemState({ openAtLogin: false, status: 'not-registered', nextResult: 'unchanged' })
  await page.getByRole('button', { name: '打开登录项设置' }).waitFor({ state: 'hidden' })
  await toggle.click()
  await page.getByRole('status').filter({ hasText: '开机启动设置未生效' }).waitFor()
  assert.equal(await toggle.getAttribute('aria-checked'), 'false')
  await setSystemState({ nextResult: 'error' })
  await toggle.click()
  await page.getByRole('status').filter({ hasText: '模拟系统拒绝修改' }).waitFor()
  assert.equal(await toggle.getAttribute('aria-checked'), 'false')
  await assert.rejects(page.evaluate(() => window.clipboardApi.setOpenAtLogin('invalid')), /状态无效/)
  console.log('✓ 系统拒绝或未应用设置时显示错误，开关保持实际状态；IPC 校验参数')

  await setSystemState({ nextResult: 'success' })
  await toggle.click()
  await page.waitForFunction(() => document.querySelector('[role="switch"]').getAttribute('aria-checked') === 'true')
  await page.waitForFunction(() => !document.querySelector('[role="switch"]').disabled && getComputedStyle(document.querySelector('[role="switch"] span')).transform === 'matrix(1, 0, 0, 1, 16, 0)')
  await page.getByRole('status').waitFor({ state: 'hidden', timeout: 10000 })
  await page.getByRole('dialog').screenshot({ path: join(artifacts, 'settings-login-item.png') })
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(view => !view.webContents.getURL().endsWith('#popup')).setSize(900, 620))
  await page.getByRole('button', { name: '保存设置' }).scrollIntoViewIfNeeded()
  assert.equal(await page.locator('.settings-modal').evaluate(element => element.scrollWidth > element.clientWidth), false)
  await application.close()
  application = undefined

  page = await launch('manual')
  assert.equal(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some(view => view.isVisible())), true)
  console.log('✓ 首次手动启动显示管理界面；新增设置在最小窗口尺寸可操作，无横向溢出')
} finally {
  await application?.close()
  rmSync(directory, { recursive: true, force: true })
}
