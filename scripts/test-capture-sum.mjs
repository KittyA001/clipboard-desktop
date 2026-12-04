import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { calculateCaptureTotal, captureNumberEntries } from '../shared/capture-sum.ts'

// 使用生成表格和无头浏览器，不读取真实屏幕、选区或剪贴板，不运行正式应用。
const root = fileURLToPath(new URL('../', import.meta.url))
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const issues = []
await mkdir(join(root, 'artifacts'), { recursive: true })
try {
  const fixturePage = await browser.newPage()
  // 真实 OCR 校验常见金额；孤立单字符是已知识别局限，不用自动猜字来补齐测试。
  const image = await fixturePage.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 1600; canvas.height = 180
    const context = canvas.getContext('2d')
    context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height)
    context.fillStyle = '#222'; context.font = '52px Arial'
    for (const [value, x] of [['10', 70], ['0.2', 460], ['20', 860], ['30', 1250]]) context.fillText(value, x, 110)
    return canvas.toDataURL('image/png')
  })
  if (process.platform === 'darwin') {
    await writeFile(join(root, 'artifacts/capture-sum-ocr-fixture.png'), Buffer.from(image.split(',')[1], 'base64'))
    const ocr = createRequire(import.meta.url)(join(root, 'resources/bin/capture-ocr.node'))
    for (const invalid of [undefined, {}, 'image', Buffer.alloc(0)]) assert.throws(() => ocr.recognizeNumbers(invalid), /识别图片无效/)
    await assert.rejects(ocr.recognizeNumbers(Buffer.from('invalid image')), /识别图片无效/)
    let ticks = 0
    const timer = setInterval(() => ticks++, 5)
    let readings
    try { readings = await ocr.recognizeNumbers(Buffer.from(image.split(',')[1], 'base64')) }
    finally { clearInterval(timer) }
    const entries = captureNumberEntries(readings)
    assert.deepEqual(entries.map(entry => entry.value), ['10', '0.2', '20', '30'], JSON.stringify(readings))
    assert.deepEqual(calculateCaptureTotal(entries), { total: '60.2', count: 4 })
    assert.ok(ticks > 0, '原生 OCR 在后台工作期间 JS 事件循环保持响应')
    assert.ok(readings.every(reading => reading.bounds.x >= 0 && reading.bounds.y >= 0 && reading.bounds.x + reading.bounds.width <= 1.00001 && reading.bounds.y + reading.bounds.height <= 1.00001))
    console.log('✓ 真实 Vision OCR 识别生成表格 10、0.2、20、30，合计 60.2；位置、非法图片与后台执行通过')
  }
  await fixturePage.close()

  for (const language of ['zh-CN', 'en']) {
    const page = await browser.newPage({ viewport: { width: 960, height: 640 }, deviceScaleFactor: 2 })
    page.on('pageerror', error => issues.push(error.message))
    await page.route('https://shitie.test/**', async route => {
      const pathname = new URL(route.request().url()).pathname
      const file = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1))
      assert.ok(!file.includes('..'))
      await route.fulfill({ body: await readFile(join(root, 'out/renderer', file)), contentType: file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.png') ? 'image/png' : 'text/html' })
    })
    const initialEntries = captureNumberEntries(['10', '0.2', '0', '0', '25%', '‡.1Ž', '#4‡##', '10kg', '￥20'].map((text, index) => ({ text, line: text, confidence: 1, bounds: { x: 120 + index * 120, y: 410, width: 35, height: 22 } })))
    await page.addInitScript(({ language, initialEntries }) => {
      const canvas = document.createElement('canvas')
      canvas.width = 1920; canvas.height = 1280
      const context = canvas.getContext('2d')
      context.scale(2, 2); context.fillStyle = '#fff'; context.fillRect(0, 0, 960, 640)
      context.fillStyle = '#333'; context.font = '20px Arial'
      for (const [value, x] of [['10', 120], ['0.2', 310], ['0', 510], ['0', 720]]) context.fillText(value, x, 430)
      window.testReady = false; window.sumCalls = []; window.sumCopied = []; window.captureCancelled = false; window.delaySum = false
      window.clipboardApi = {
        getCaptureSession: async () => ({ id: 'sum-test', language, imageUrl: canvas.toDataURL(), width: 1920, height: 1280, displayWidth: 960, displayHeight: 640, cursor: { x: 180, y: 420 }, windows: [{ id: 1, x: 90, y: 380, width: 760, height: 110 }] }),
        captureReady: async () => { window.testReady = true }, claimCapture: async () => {}, setCaptureTextInput: async () => {},
        cancelCapture: async () => { window.captureCancelled = true },
        finishCapture: async () => { throw new Error('合计不能自动输出截图') },
        recognizeCaptureNumbers: async selection => { window.sumCalls.push(selection); if (window.delaySum) await new Promise(resolve => { window.resolveSum = resolve }); return structuredClone(initialEntries) },
        copyCaptureTotal: async value => { window.sumCopied.push(value) }
      }
    }, { language, initialEntries })
    await page.goto('https://shitie.test/#capture')
    await page.waitForFunction(() => window.testReady)
    const button = (zh, en) => page.getByRole('button', { name: language === 'en' ? en : zh, exact: true })
    await page.mouse.click(180, 420)
    assert.equal(await page.evaluate(() => window.sumCalls.length), 0, '选区建立不自动执行 OCR')
    await button('合计选区数字', 'Sum selected numbers').click()
    const panel = page.getByRole('region', { name: language === 'en' ? 'Number total' : '数字合计' })
    await page.waitForFunction(() => document.querySelector('.capture-sum-summary strong')?.textContent === '10.2')
    assert.equal(await page.evaluate(() => window.sumCalls.length), 1)
    assert.equal(await page.locator('.capture-sum-entry').count(), 4, '只显示完整数字，混杂字符和非数字项目被过滤')
    assert.equal(await page.locator('.capture-sum-detail-bar').count(), 0, '移除明细切换及待确认提示')
    assert.equal(await page.locator('.capture-sum-summary span').count(), 0, '移除合计结果上方的重复标签')
    assert.deepEqual(await page.locator('.capture-sum-original').allTextContents(), ['10', '0.2', '0', '0'])
    await page.screenshot({ path: join(root, `artifacts/capture-sum-${language}.png`) })
    assert.equal(await page.locator('.capture-toolbar').evaluate(element => element.classList.contains('options-above')), true, '明细在底部空间不足时向上展开')
    const bounds = await panel.boundingBox()
    assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 640 && bounds.x >= 0 && bounds.x + bounds.width <= 960)
    const row = page.locator('.capture-sum-entry').nth(1)
    await row.hover()
    assert.equal(await page.locator('.capture-sum-highlight').count(), 1)
    await row.locator('input[type=text]').fill('0.3')
    assert.equal(await page.locator('.capture-sum-summary strong').textContent(), '10.3')
    await page.locator('.capture-sum-entry').first().locator('input[type=checkbox]').uncheck()
    assert.equal(await page.locator('.capture-sum-summary strong').textContent(), '0.3')
    await row.locator('input[type=text]').fill('oops')
    assert.equal(await button('复制合计', 'Copy total').isDisabled(), true)
    await row.locator('input[type=text]').fill('0.1')
    await button('复制合计', 'Copy total').click()
    assert.deepEqual(await page.evaluate(() => window.sumCopied), ['0.1'])
    assert.equal(await page.evaluate(() => window.captureCancelled), false, '复制合计保持截图打开')
    await button('添加数字', 'Add number').click()
    const added = page.locator('.capture-sum-entry').last().locator('input[type=text]')
    await added.fill('0.2')
    assert.equal(await page.locator('.capture-sum-summary strong').textContent(), '0.3')

    // 移除已计入、未计入和无效数值均立即更新；清空后仍可手动补入。
    await page.locator('.capture-sum-entry').last().locator('.capture-sum-remove').click()
    assert.equal(await page.locator('.capture-sum-entry').count(), 4)
    assert.equal(await page.locator('.capture-sum-summary strong').textContent(), '0.1')
    assert.equal(await page.locator('.capture-sum-highlight').count(), 1, '移除后输入焦点转到相邻数字')
    await page.locator('.capture-sum-entry').first().locator('.capture-sum-remove').click()
    assert.equal(await page.locator('.capture-sum-summary strong').textContent(), '0.1', '移除未勾选数字不改变合计')
    await page.locator('.capture-sum-entry').first().locator('input[type=text]').fill('oops')
    assert.equal(await button('复制合计', 'Copy total').isDisabled(), true)
    await page.locator('.capture-sum-entry').first().locator('.capture-sum-remove').click()
    assert.equal(await page.locator('.capture-sum-summary strong').textContent(), '0')
    assert.equal(await button('复制合计', 'Copy total').isDisabled(), false, '移除无效数字后解除复制限制')
    while (await page.locator('.capture-sum-entry').count() > 0) await page.locator('.capture-sum-entry').first().locator('.capture-sum-remove').click()
    assert.equal(await button('复制合计', 'Copy total').isDisabled(), true, '全部移除后不复制空合计')
    assert.equal(await page.locator('.capture-sum-highlight').count(), 0)
    assert.equal(await button('添加数字', 'Add number').evaluate(element => element === document.activeElement), true)
    await button('添加数字', 'Add number').click()
    await page.locator('.capture-sum-value').fill('8')
    assert.equal(await page.locator('.capture-sum-summary strong').textContent(), '8')
    assert.equal(await page.evaluate(() => window.captureCancelled), false, '移除数字保持截图打开')

    // 移动选区清空结果；旧 OCR 迟到时也不能回填或允许复制旧合计。
    await page.mouse.move(120, 450); await page.mouse.down(); await page.mouse.move(130, 450); await page.mouse.up()
    await page.waitForFunction(() => document.querySelector('.capture-sum-summary') === null)
    assert.equal(await page.locator('.capture-sum-highlight').count(), 0)
    await page.evaluate(() => { window.delaySum = true })
    await button('重新识别', 'Recognize again').click()
    await page.waitForFunction(() => typeof window.resolveSum === 'function')
    await page.mouse.move(130, 450); await page.mouse.down(); await page.mouse.move(140, 450); await page.mouse.up()
    await page.evaluate(() => window.resolveSum())
    await page.waitForFunction(() => !document.querySelector('.capture-sum-spinner'))
    assert.equal(await page.locator('.capture-sum-summary').count(), 0)
    await page.keyboard.press('Escape')
    assert.equal(await panel.count(), 0)
    assert.equal(await page.evaluate(() => window.captureCancelled), false)
    await page.close()
  }
  assert.deepEqual(issues, [])
  console.log('✓ 无头真实界面：中英文、按需识别、上方展开、数字编辑与排除、精确合计、复制、手动补数、逐项移除和清空恢复及选区变化与迟到结果隔离通过')
} finally { await browser.close() }
