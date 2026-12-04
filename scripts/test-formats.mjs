import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright'

// 真实系统剪贴板回归：原始格式、多项目、文件本体和原生文件粘贴。
const root = fileURLToPath(new URL('../', import.meta.url))
const directory = mkdtempSync(join(tmpdir(), 'shitie-formats-'))
const dataDirectory = join(directory, 'data')
const artifacts = join(root, 'artifacts')
mkdirSync(artifacts, { recursive: true })
let application
let page
let originalClipboard
let targetProcess

// 使用原生鼠标点击历史，避免浏览器自动化额外改变 macOS 输入焦点。
async function clickHistory(popup, id, executable) {
  const bounds = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(view => view.webContents.getURL().endsWith('#popup')).getBounds())
  const entry = await popup.locator(`#paste-${id}`).boundingBox()
  assert.ok(entry)
  execFileSync(executable, ['--click', String(bounds.x + entry.x + entry.width / 2), String(bounds.y + entry.y + entry.height / 2)])
}

// 通过原生接收端验证真实 Command+V，文件按 Finder 使用的标准 URL 读取。
async function verifyDirectPaste(richId, filesId, hashes) {
  const permission = (await page.evaluate(() => window.clipboardApi.getState())).accessibilityGranted
  if (!permission) {
    console.log('未授权辅助功能，跳过跨应用事件验证；原始剪贴板还原测试已执行。')
    return
  }
  const bundle = join(directory, 'PasteTarget.app/Contents')
  mkdirSync(join(bundle, 'MacOS'), { recursive: true })
  const executable = join(bundle, 'MacOS/PasteTarget')
  writeFileSync(join(bundle, 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>PasteTarget</string><key>CFBundleIdentifier</key><string>local.shitie.test-target</string><key>CFBundleName</key><string>拾贴粘贴验证</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>')
  execFileSync('xcrun', ['swiftc', '-O', '-module-cache-path', '/private/tmp/shitie-swift-module-cache', join(root, 'tests/paste-target.swift'), '-o', executable])
  const resultPath = join(directory, 'paste-result.json')
  const output = join(directory, 'pasted-files')
  const result = () => { try { return JSON.parse(readFileSync(resultPath, 'utf8')) } catch { return null } }
  await page.evaluate(() => window.clipboardApi.hideWindow())
  await application.evaluate(({ app }) => app.hide())
  targetProcess = spawn(executable, [resultPath, output], { stdio: ['pipe', 'ignore', 'inherit'] })
  await waitUntil(() => result() !== null, '原生接收端就绪')
  const popup = application.windows().find(view => view.url().endsWith('#popup'))
  await waitUntil(() => application.evaluate(({ app }) => {
    const { createRequire } = process.getBuiltinModule('node:module')
    const { join } = process.getBuiltinModule('node:path')
    const bridge = createRequire(join(app.getAppPath(), 'package.json'))(join(app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources'), 'bin/paste-bridge.node'))
    return bridge.getTarget().pid
  }).then(pid => pid === targetProcess.pid), '原生接收端获得焦点')
  execFileSync(executable, ['--show-history'])
  await popup.locator('.paste-popup').waitFor()
  await waitUntil(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(view => view.webContents.getURL().endsWith('#popup')).isVisible()), 'Option+V 打开历史')
  await popup.locator(`#paste-${richId}`).waitFor()
  await popup.waitForFunction(() => document.hasFocus())
  await clickHistory(popup, richId, executable)
  await waitUntil(() => result()?.boldRanges > 0 && result()?.pasteCount > 0, 'RTF 加粗文本粘贴')
  console.log('✓ Option+V 选择后，原生文本框收到保留加粗的真实富文本粘贴')
  await waitUntil(() => application.evaluate(({ globalShortcut }) => globalShortcut.isRegistered('Alt+V')), '快捷键恢复')
  targetProcess.stdin.write('clear\n')
  await waitUntil(() => result()?.text === '', '清空测试输入框')
  execFileSync(executable, ['--show-history'])
  await waitUntil(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(view => view.webContents.getURL().endsWith('#popup')).isVisible()), '再次唤起文件历史')
  await popup.getByRole('searchbox').fill('统计.xlsx')
  await popup.locator(`#paste-${filesId}`).waitFor()
  await popup.waitForFunction(() => document.hasFocus())
  await clickHistory(popup, filesId, executable)
  try {
    await waitUntil(() => result()?.files.length === 3, '文件副本粘贴到目标目录')
  } catch (error) {
    // 保留接收端和浮窗状态，区分文件还原失败与系统焦点切换失败。
    console.error('文件粘贴诊断：', result(), await popup.locator('body').innerText())
    throw error
  }
  assert.equal(result().pasteError, '')
  for (const [index, path] of result().files.entries()) assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), hashes[index])
  console.log('✓ 浮窗点击文件历史后，原生接收端粘贴出 3 个内容完全相同的文件')
  targetProcess.kill()
  targetProcess = undefined
}

async function launch() {
  application = await electron.launch({
    executablePath: process.env.SHITIE_EXECUTABLE_PATH,
    args: process.env.SHITIE_EXECUTABLE_PATH ? [] : [root], cwd: root,
    env: { ...process.env, SHITIE_DATA_DIR: dataDirectory, ELECTRON_RENDERER_URL: '' }
  })
  await application.firstWindow()
  await waitUntil(() => application.windows().some(view => view.url().includes('index.html') && !view.url().endsWith('#popup')), '管理页面加载')
  page = application.windows().find(view => view.url().includes('index.html') && !view.url().endsWith('#popup'))
  await page.waitForFunction(() => window.clipboardApi !== undefined)
  await page.evaluate(() => window.clipboardApi.setPaused(true))
  await application.evaluate(({ app }) => {
    const { createRequire } = process.getBuiltinModule('node:module')
    const { join } = process.getBuiltinModule('node:path')
    const require = createRequire(join(app.getAppPath(), 'package.json'))
    const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
    globalThis.formatBridge = require(join(resources, 'bin/clipboard-bridge.node'))
  })
}

async function waitUntil(check, description) {
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`等待超时：${description}`)
}

async function waitEntry(check) {
  return waitUntil(async () => (await page.evaluate(() => window.clipboardApi.getState())).entries.find(check), '内容入库')
}

// 跨测试进程用 base64 传输，实际应用内部使用 Buffer。
async function readItems() {
  return application.evaluate(() => globalThis.formatBridge.read().items.map(item => ({
    representations: item.representations.map(({ type, data }) => ({ type, data: data.toString('base64') }))
  })))
}

async function writeItems(items) {
  await application.evaluate((_, value) => globalThis.formatBridge.write(value.map(item => ({
    representations: item.representations.map(({ type, data }) => ({ type, data: Buffer.from(data, 'base64') }))
  }))), items)
}

function representation(type, value) {
  return { type, data: Buffer.from(value).toString('base64') }
}

function compareItems(actual, expected) {
  assert.equal(actual.length, expected.length)
  for (const [index, item] of expected.entries()) {
    for (const rep of item.representations) assert.equal(actual[index].representations.find(value => value.type === rep.type)?.data, rep.data, rep.type)
  }
}

try {
  await launch()
  originalClipboard = await readItems()
  await page.evaluate(() => window.clipboardApi.clearHistory())
  const richItems = [{ representations: [
    representation('public.utf8-plain-text', '表格内容\n保留加粗和单元格'),
    representation('public.html', '<table><tr><td><b>表格内容</b></td><td>123.45</td></tr></table>'),
    representation('public.rtf', '{\\rtf1\\ansi\\b table\\b0\\tab 123.45}'),
    representation('com.microsoft.Excel.biff12', [0, 255, 128, 13, 10, 0]),
    representation('com.microsoft.Word.Document.12', [80, 75, 0, 128, 255, 1])
  ] }]
  await writeItems(richItems)
  await page.evaluate(() => window.clipboardApi.setPaused(false))
  const rich = await waitEntry(entry => entry.kind === 'rich' && entry.text.includes('保留加粗'))
  await writeItems([{ representations: [representation('public.utf8-plain-text', '临时覆盖')] }])
  await page.evaluate(id => window.clipboardApi.copyEntry(id), rich.id)
  compareItems(await readItems(), richItems)
  console.log('✓ HTML 表格、RTF 排版、Word / Excel 私有二进制逐字节还原')

  const multiItems = [
    { representations: [representation('public.pdf', '%PDF-1.7\nfirst\n%%EOF')] },
    { representations: [representation('public.pdf', '%PDF-1.7\nsecond\n%%EOF')] }
  ]
  await writeItems(multiItems)
  await page.evaluate(() => window.clipboardApi.setPaused(false))
  const pdf = await waitEntry(entry => entry.kind === 'rich' && entry.formats.includes('public.pdf'))
  await page.evaluate(id => window.clipboardApi.copyEntry(id), pdf.id)
  compareItems(await readItems(), multiItems)
  console.log('✓ PDF 原始数据和多项目边界保留')

  const originals = join(directory, 'originals')
  mkdirSync(originals)
  const names = ['报告.docx', '统计.xlsx', '附件.pdf']
  const paths = names.map(name => join(originals, name))
  // 文件内容故意包含 NUL、高位字节和中文，确认不发生文本转码。
  for (const [index, path] of paths.entries()) writeFileSync(path, Buffer.concat([Buffer.from([80, 75, 0, 255, 128, index]), Buffer.from(`完整文件 ${names[index]}`)]))
  const hashes = paths.map(path => createHash('sha256').update(readFileSync(path)).digest('hex'))
  await application.evaluate((_, value) => globalThis.formatBridge.writeFiles(value), paths)
  const files = await waitEntry(entry => entry.kind === 'file' && entry.files.length === 3)
  assert.deepEqual(files.files.map(file => file.name), names)
  await page.getByRole('navigation').getByRole('button', { name: '文件', exact: false }).click()
  await page.getByRole('searchbox').fill('统计.xlsx')
  assert.equal(await page.locator('.entry-card').count(), 1)
  await page.locator('.entry-card').first().click()
  await page.locator('.file-preview-item').first().waitFor()
  await page.screenshot({ path: join(artifacts, 'file-history.png') })
  rmSync(originals, { recursive: true })
  await page.evaluate(id => window.clipboardApi.copyEntry(id), files.id)
  let restoredPaths = await application.evaluate(() => globalThis.formatBridge.read().filePaths)
  assert.equal(restoredPaths.length, 3)
  for (const [index, path] of restoredPaths.entries()) {
    assert.ok(path.startsWith(dataDirectory))
    assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), hashes[index])
  }
  console.log('✓ 多个 Word / Excel / PDF 文件保存独立副本，删除源文件后仍可还原全部字节')

  // 重启前把剪贴板改回已有内容，避免把缓存路径作为新复制再次入库。
  await page.evaluate(() => window.clipboardApi.setPaused(true))
  await writeItems(richItems)
  await application.close()
  application = undefined
  await launch()
  await page.evaluate(id => window.clipboardApi.copyEntry(id), files.id)
  restoredPaths = await application.evaluate(() => globalThis.formatBridge.read().filePaths)
  for (const [index, path] of restoredPaths.entries()) assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), hashes[index])
  await page.evaluate(id => window.clipboardApi.copyEntry(id), rich.id)
  compareItems(await readItems(), richItems)
  console.log('✓ 应用退出重启后，文件和复杂格式仍可还原')
  await verifyDirectPaste(rich.id, files.id, hashes)

  const before = (await page.evaluate(() => window.clipboardApi.getState())).entries.length
  await writeItems([{ representations: [representation('public.utf8-plain-text', '敏感内容不记录'), representation('org.nspasteboard.Concealed', '')] }])
  await page.evaluate(() => window.clipboardApi.setPaused(false))
  await new Promise(resolve => setTimeout(resolve, 900))
  assert.equal((await page.evaluate(() => window.clipboardApi.getState())).entries.length, before)
  await page.evaluate(() => window.clipboardApi.setPaused(true))
  await page.evaluate(() => window.clipboardApi.clearHistory())
  for (const folder of ['files', 'payloads', 'images']) assert.equal(readdirSync(join(dataDirectory, folder)).length, 0)
  console.log('✓ 隐藏标记不记录，清空同步移除原始格式及文件副本')
} finally {
  targetProcess?.kill()
  if (application) {
    await page?.evaluate(() => window.clipboardApi.setPaused(true)).catch(() => {})
    if (originalClipboard !== undefined) await writeItems(originalClipboard).catch(error => console.error('恢复原剪贴板失败：', error))
    await application.close()
  }
  rmSync(directory, { recursive: true, force: true })
}
