import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { captureTranslationText } from '../shared/capture-translation.ts'

// 生成图片与无头界面验证截图翻译，不读取真实屏幕、不使用剪贴板、不弹译文或下载窗口。
const root = fileURLToPath(new URL('../', import.meta.url))
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const issues = []
await mkdir(join(root, 'artifacts'), { recursive: true })
try {
  const fixture = await browser.newPage()
  const image = await fixture.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = 960; canvas.height = 240
    const context = canvas.getContext('2d'); context.fillStyle = '#fff'; context.fillRect(0, 0, 960, 240)
    context.font = '44px Arial, "PingFang SC"'; context.fillStyle = '#222'
    context.fillText('Hello world', 60, 85); context.fillText('测试文字', 60, 175)
    return canvas.toDataURL().split(',')[1]
  })
  await fixture.close()
  const bytes = Buffer.from(image, 'base64')
  await writeFile(join(root, 'artifacts/capture-translation-ocr-fixture.png'), bytes)
  const ocr = createRequire(import.meta.url)(join(root, 'resources/bin/capture-ocr.node'))
  for (const invalid of [undefined, {}, 'image', Buffer.alloc(0)]) assert.throws(() => ocr.recognizeText(invalid), /识别图片无效/)
  const readings = await ocr.recognizeText(bytes)
  const text = captureTranslationText(readings)
  assert.match(text, /Hello\s*world/i); assert.match(text, /测试文字/)
  assert.equal(readings.length, 2, '截图翻译按整行返回，保留单词间空格')
  console.log('✓ 真实 Vision OCR 中英文整行识别、行序及文本有效性通过')

  for (const language of ['zh-CN', 'en']) {
    const page = await browser.newPage({ viewport: { width: 960, height: 640 }, deviceScaleFactor: 2 })
    page.on('pageerror', error => issues.push(error.message))
    await page.route('https://shitie.test/**', async route => {
      const pathname = new URL(route.request().url()).pathname
      const file = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1))
      assert.ok(!file.includes('..'))
      await route.fulfill({ body: await readFile(join(root, 'out/renderer', file)), contentType: file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.png') ? 'image/png' : 'text/html' })
    })
    await page.addInitScript(({ language }) => {
      const canvas = document.createElement('canvas'); canvas.width = 1920; canvas.height = 1280
      const context = canvas.getContext('2d'); context.scale(2, 2)
      context.fillStyle = '#fff'; context.fillRect(0, 0, 960, 640)
      context.fillStyle = '#222'; context.font = '22px Arial, "PingFang SC"'
      context.fillText('Hello world', 120, 520); context.fillText('测试文字', 120, 560)
      window.testChangedLabel = language === 'en' ? 'Selection changed' : '选区已改变'; window.testReady = false; window.textCalls = []; window.textShown = []; window.cancelled = false; window.failOcr = false; window.delayOcr = true; window.embedded = false; window.closedTranslations = 0; window.panelLayouts = []; window.desiredTranslationHeight = 230
      window.clipboardApi = {
        getCaptureSession: async () => ({ id: 'translation-test', language, imageUrl: canvas.toDataURL(), width: 1920, height: 1280, displayWidth: 960, displayHeight: 640,
          cursor: { x: 180, y: 520 }, windows: [{ id: 1, x: 90, y: 480, width: 760, height: 110 }] }),
        captureReady: async () => { window.testReady = true }, claimCapture: async () => {}, setCaptureTextInput: async () => {},
        cancelCapture: async () => { window.cancelled = true },
        finishCapture: async () => { throw new Error('翻译不能自动输出截图') },
        recognizeCaptureText: async selection => {
          window.textCalls.push(selection)
          if (window.delayOcr) await new Promise(resolve => { window.finishOcr = resolve })
          if (window.failOcr) throw new Error('未识别到文字，请调整选区后重试。')
          return `token-${window.textCalls.length}`
        },
        translateCaptureText: async (token, bounds) => { window.textShown.push(token); window.embedded = true; window.panelLayouts.push(bounds); return 230 },
        layoutCaptureTranslation: async (token, bounds) => { window.panelLayouts.push(bounds); return window.embedded ? window.desiredTranslationHeight : 0 },
        closeCaptureTranslation: async () => { window.embedded = false; window.closedTranslations++ }
      }
    }, { language })
    await page.goto('https://shitie.test/#capture')
    await page.waitForFunction(() => window.testReady)
    await page.mouse.click(180, 520)
    assert.equal(await page.evaluate(() => window.textCalls.length), 0, '截图选区建立时不自动识别或翻译')
    const button = page.getByRole('button', { name: language === 'en' ? 'Translate selected area' : '翻译选区文字', exact: true })
    await button.click()
    await page.waitForFunction(() => typeof window.finishOcr === 'function')
    assert.equal(await button.isDisabled(), false, '识别期间也可收起译文')
    const status = page.locator('.capture-translation-panel')
    assert.equal(await status.isVisible(), true)
    const bounds = await status.boundingBox()
    assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 640, '底部识别提示向上展开')
    assert.equal(await page.locator('.capture-toolbar').evaluate(element => element.classList.contains('options-above')), true)
    await page.screenshot({ path: join(root, `artifacts/capture-translation-${language}.png`) })
    await page.mouse.move(120, 550); await page.mouse.down(); await page.mouse.move(130, 550); await page.mouse.up()
    await page.evaluate(() => window.finishOcr())
    await page.waitForFunction(() => document.querySelector('.capture-translation-panel').textContent.includes(window.testChangedLabel))
    assert.deepEqual(await page.evaluate(() => window.textShown), [], '选区变化后迟到 OCR 不打开译文')
    await page.evaluate(() => { window.delayOcr = false; window.failOcr = true })
    const retry = page.getByRole('button', { name: language === 'en' ? 'Recognize again' : '重新识别', exact: true })
    await retry.click()
    await page.waitForSelector('.capture-translation-error')
    assert.match(await page.locator('.capture-translation-error').textContent(), language === 'en' ? /No text found/ : /未识别到文字/)
    assert.equal(await page.evaluate(() => window.cancelled), false, '识别失败保留截图供调整')
    await page.evaluate(() => { window.failOcr = false })
    await retry.click()
    await page.waitForFunction(() => window.textShown.length === 1)
    assert.deepEqual(await page.evaluate(() => window.textShown), ['token-3'])
    assert.equal(await page.locator('.capture-translation-error').count(), 0)
    assert.equal(await page.evaluate(() => window.cancelled), false, '显示译文始终保留截图')
    await page.waitForFunction(() => window.panelLayouts.length > 1)
    for (const rectangle of await page.evaluate(() => window.panelLayouts)) {
      assert.ok(rectangle.x >= 0 && rectangle.y >= 0 && rectangle.x + rectangle.width <= 960 && rectangle.y + rectangle.height <= 640)
    }
    await page.mouse.move(160, 550); await page.mouse.down(); await page.mouse.move(160, 270); await page.mouse.up()
    await page.waitForFunction(() => !window.embedded)
    await page.getByRole('button', { name: language === 'en' ? 'Recognize again' : '重新识别', exact: true }).click()
    await page.waitForFunction(() => window.textShown.length === 2)
    assert.equal(await page.locator('.capture-toolbar').evaluate(element => element.classList.contains('options-above')), false, '短面板可在下方显示')
    await page.evaluate(() => { window.desiredTranslationHeight = 320 })
    await page.waitForFunction(() => document.querySelector('.capture-toolbar').classList.contains('options-above'))
    await page.waitForFunction(() => window.panelLayouts.at(-1).height >= 300)
    const grown = await page.locator('.capture-translation-panel').boundingBox()
    assert.ok(grown.y >= 0 && grown.y + grown.height <= 640, '译文变长时先切换展开方向，原生面板始终位于屏幕内')
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('.capture-translation-panel'))
    assert.equal(await page.evaluate(() => window.cancelled), false, 'Esc 优先关闭译文')
    await button.click()
    await page.waitForFunction(() => window.textShown.length === 3)
    await page.getByRole('button', { name: language === 'en' ? 'Sum selected numbers' : '合计选区数字', exact: true }).click()
    assert.equal(await page.locator('.capture-translation-panel').count(), 0, '合计与翻译互斥展开')
    assert.equal(await page.evaluate(() => window.embedded), false)
    await page.close()
  }
  assert.deepEqual(issues, [])
  console.log('✓ 中英文无头界面：按需 OCR、原图选区、忙碌状态、改选区丢弃旧结果、失败保留截图及重试展示译文通过')
} finally { await browser.close() }
