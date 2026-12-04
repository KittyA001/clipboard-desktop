import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { chromium } from 'playwright'

// 原生使用生成像素、匹配使用生成页面，界面在无头浏览器运行，不读取真实屏幕。
const root = fileURLToPath(new URL('../', import.meta.url))
const directory = await mkdtemp(join(tmpdir(), 'shitie-scroll-tests-'))
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
await mkdir(join(root, 'artifacts'), { recursive: true })
try {
  const addon = join(directory, 'scroll-test.node')
  const sdk = execFileSync('xcrun', ['--show-sdk-path'], { encoding: 'utf8' }).trim()
  const includeDirectory = [
    resolve(dirname(process.execPath), '../include/node'),
    '/opt/homebrew/include/node', '/usr/local/include/node'
  ].find((candidate) => existsSync(join(candidate, 'node_api.h')))
  if (!includeDirectory) throw new Error('未找到 Node-API 头文件，请使用完整安装的 Node.js 构建。')
  execFileSync('xcrun', ['clang++', '-mmacosx-version-min=13.0', '-std=c++17', '-O2', '-fobjc-arc', '-bundle', '-undefined', 'dynamic_lookup', '-isystem', join(sdk, 'usr/include/c++/v1'),
    '-I', includeDirectory, '-framework', 'AppKit', '-framework', 'ScreenCaptureKit', '-framework', 'CoreGraphics', '-framework', 'CoreMedia', '-framework', 'CoreVideo', join(root, 'tests/scroll-native.mm'), '-o', addon])
  const native = createRequire(import.meta.url)(addon)
  assert.equal(native.frame(0), null)
  for (const value of [undefined, null, {}, { displayId: 1 }]) assert.throws(() => native.start(value), /参数无效/)
  native.verifyClickInterception()
  native.injectGeneratedFrame()
  const first = native.frame(0)
  assert.equal(first.width, 3); assert.equal(first.height, 2); assert.equal(first.sequence, 1)
  assert.deepEqual([...first.pixels], [10,20,30,255,10,21,30,255,10,22,30,255,11,20,30,255,11,21,30,255,11,22,30,255])
  assert.equal(native.frame(1), null)
  native.injectGeneratedFrame(); assert.equal(native.frame(1).sequence, 2)
  native.stop(); native.stop(); assert.equal(native.frame(0), null)
  console.log('✓ 真实原生帧回调、BGRA 顺序、逐行去填充、序号去重、非法输入和停止清理通过；未读屏')

  const fixture = await browser.newPage()
  const generated = await fixture.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = 760; canvas.height = 3000
    const context = canvas.getContext('2d'); context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height)
    context.font = '20px Arial, "PingFang SC"'
    for (let row = 0; row < 70; row++) {
      context.fillStyle = row % 2 === 0 ? '#f5f6f7' : '#fff'; context.fillRect(0, row * 42, 760, 42)
      context.fillStyle = '#444'; context.fillText(`第 ${row + 1} 行  Generated office document  ${row * 137 + 29}.50`, 25, row * 42 + 29)
      context.fillStyle = `hsl(${row * 17 % 360},55%,55%)`; context.fillRect(690, row * 42 + 10, 25, 20)
    }
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
    for (let index = 0; index < pixels.length; index += 4) { const red = pixels[index]; pixels[index] = pixels[index + 2]; pixels[index + 2] = red }
    let binary = ''; for (let offset = 0; offset < pixels.length; offset += 32768) binary += String.fromCharCode(...pixels.subarray(offset, offset + 32768))
    const preview = document.createElement('canvas'); preview.width = 760; preview.height = 2020; preview.getContext('2d').drawImage(canvas, 0, 0); return { pixels: btoa(binary), image: preview.toDataURL() }
  })
  await fixture.close()
  const source = Buffer.from(generated.pixels, 'base64'), width = 760, height = 520
  const worker = new Worker(join(root, 'out/main/scroll-worker.js'))
  let id = 0
  const send = (action, pixels) => new Promise((resolve, reject) => {
    const requestId = ++id
    const listener = message => { if (message.id === requestId) { worker.off('message', listener); if (message.error) reject(new Error(message.error)); else resolve(message) } }
    worker.on('message', listener); worker.postMessage({ id: requestId, action, width, height, pixels })
  })
  try {
    for (const top of [0, 110, 255, 430, 620, 810, 1050, 1270, 1500]) {
      const result = await send('frame', source.subarray(top * width * 4, (top + height) * width * 4))
      assert.equal(result.progress.height, top + height, JSON.stringify(result.progress))
    }
    const result = await send('finish')
    assert.deepEqual(Buffer.from(result.pixels), source.subarray(0, (1500 + height) * width * 4))
  } finally { await worker.terminate() }
  console.log('✓ 实际打包工作线程拼接生成的中英文页面，输出逐像素一致，原始尺寸和颜色不变')

  for (const language of ['zh-CN', 'en']) {
    const page = await browser.newPage({ viewport: { width: 900, height: 720 } })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.route('https://shitie.test/**', async route => {
      const name = new URL(route.request().url()).pathname.slice(1) || 'index.html'
      assert.ok(!name.includes('..'))
      await route.fulfill({ body: await readFile(join(root, 'out/renderer', name)), contentType: name.endsWith('.js') ? 'application/javascript' : name.endsWith('.css') ? 'text/css' : name.endsWith('.png') ? 'image/png' : 'text/html' })
    })
    await page.addInitScript(({ language, image }) => {
      window.scrollState = { language, phase: 'capturing', selection: { x: 50, y: 40, width: 700, height: 500 }, width: 760, height: 2020, frames: 9, status: 'appended', imageUrl: null, busy: false, error: null, escapeEnabled: true }
      window.ready = false; window.scrollCancelled = false; window.outputs = []; window.saveResult = false; window.failSave = false
      let changed = () => {}
      window.clipboardApi = {
        getScrollCaptureState: async () => structuredClone(window.scrollState), scrollCaptureReady: async () => { window.ready = true },
        onScrollCaptureChanged: callback => { changed = callback; return () => {} },
        finishScrollCapture: async () => { window.scrollState.phase = 'preview'; window.scrollState.imageUrl = image; changed() },
        outputScrollCapture: async (output, crop) => { if (window.failSave) throw new Error('Generated save failure'); window.outputs.push({ output, crop }); return window.saveResult },
        cancelScrollCapture: async () => { window.scrollCancelled = true }
      }
    }, { language, image: generated.image })
    await page.goto('https://shitie.test/#scroll'); await page.waitForFunction(() => window.ready)
    const button = (zh, en) => page.getByRole('button', { name: language === 'en' ? en : zh, exact: true })
    await button('完成', 'Done').click()
    const image = page.getByRole('img', { name: language === 'en' ? 'Scrolling screenshot preview' : '长截图预览' })
    await image.waitFor()
    await page.getByRole('spinbutton', { name: language === 'en' ? 'Trim top' : '裁剪上方', exact: true }).fill('30')
    await page.getByRole('spinbutton', { name: language === 'en' ? 'Trim bottom' : '裁剪下方', exact: true }).fill('20')
    await button('另存为…', 'Save as…').click()
    assert.deepEqual(await page.evaluate(() => window.outputs[0]), { output: 'save', crop: { x: 0, y: 30, width: 760, height: 1970 } })
    assert.equal(await image.isVisible(), true, '取消保存保留预览')
    await page.evaluate(() => { window.failSave = true })
    await button('另存为…', 'Save as…').click(); await page.getByRole('alert').waitFor()
    await page.evaluate(() => { window.failSave = false })
    await button('复制图片', 'Copy image').click()
    assert.equal(await page.evaluate(() => window.outputs.at(-1).output), 'copy')
    await page.screenshot({ path: join(root, `artifacts/scroll-capture-preview-${language}.png`) })
    await page.keyboard.press('Escape'); assert.equal(await page.evaluate(() => window.scrollCancelled), true)
    assert.deepEqual(errors, [])
    await page.close()
  }
  console.log('✓ 中英文无头界面：控制条、完成预览、四边裁剪、取消保存/失败保留、复制和 Esc 关闭通过')
} finally { await browser.close(); await rm(directory, { recursive: true, force: true }) }
