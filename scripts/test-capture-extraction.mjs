import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { captureTranslationText } from '../shared/capture-translation.ts'

// 只使用生成图片和无头界面，复制接口被模拟，不读取真实屏幕或系统剪贴板。
const root = fileURLToPath(new URL('../', import.meta.url))
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const issues = []
await mkdir(join(root, 'artifacts'), { recursive: true })
try {
  const fixture = await browser.newPage()
  const image = await fixture.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = 960; canvas.height = 240
    const context = canvas.getContext('2d'); context.fillStyle = '#fff'; context.fillRect(0, 0, 960, 240)
    context.fillStyle = '#222'; context.font = '44px Arial, "PingFang SC"'
    context.fillText('Hello world', 60, 85); context.fillText('测试文字', 60, 175)
    return canvas.toDataURL().split(',')[1]
  })
  await fixture.close()
  const bytes = Buffer.from(image, 'base64')
  await writeFile(join(root, 'artifacts/capture-extraction-ocr-fixture.png'), bytes)
  const ocr = createRequire(import.meta.url)(join(root, 'resources/bin/capture-ocr.node'))
  const result = captureTranslationText(await ocr.recognizeText(bytes))
  assert.match(result, /Hello\s*world\n测试文字/i)
  console.log('✓ 生成图片的真实中英文 OCR 和换行结果通过，无需系统翻译或语言包')

  for (const language of ['zh-CN', 'en']) {
    const page = await browser.newPage({ viewport: { width: 960, height: 640 }, deviceScaleFactor: 2 })
    page.on('pageerror', error => issues.push(error.message))
    await page.route('https://shitie.test/**', async route => {
      const path = new URL(route.request().url()).pathname
      const file = path === '/' ? 'index.html' : decodeURIComponent(path.slice(1))
      assert.ok(!file.includes('..'))
      await route.fulfill({ body: await readFile(join(root, 'out/renderer', file)), contentType: file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.png') ? 'image/png' : 'text/html' })
    })
    await page.addInitScript(({ language, result }) => {
      const canvas = document.createElement('canvas'); canvas.width = 1920; canvas.height = 1280
      const context = canvas.getContext('2d'); context.scale(2, 2); context.fillStyle = '#fff'; context.fillRect(0, 0, 960, 640)
      context.fillStyle = '#222'; context.font = '22px Arial, "PingFang SC"'; context.fillText('Hello world', 120, 520); context.fillText('测试文字', 120, 560)
      window.testReady = false; window.extractions = []; window.copies = []; window.cancelled = false; window.finished = false; window.delay = true; window.failOcr = false; window.failCopy = false
      window.clipboardApi = {
        getCaptureSession: async () => ({ id: 'extraction-test', language, imageUrl: canvas.toDataURL(), width: 1920, height: 1280, displayWidth: 960, displayHeight: 640,
          cursor: { x: 180, y: 520 }, windows: [{ id: 1, x: 90, y: 480, width: 760, height: 110 }] }),
        captureReady: async () => { window.testReady = true }, claimCapture: async () => {}, setCaptureTextInput: async () => {},
        cancelCapture: async () => { window.cancelled = true }, finishCapture: async () => { window.finished = true },
        extractCaptureText: async selection => {
          window.extractions.push(selection)
          if (window.delay) await new Promise(resolve => { window.finishOcr = resolve })
          if (window.failOcr) throw new Error('未识别到文字，请调整选区后重试。')
          return result
        },
        copyExtractedCaptureText: async text => { if (window.failCopy) throw new Error('Generated copy failure'); window.copies.push(text) },
        recognizeCaptureNumbers: async () => []
      }
    }, { language, result })
    await page.goto('https://shitie.test/#capture')
    await page.waitForFunction(() => window.testReady)
    await page.mouse.click(180, 520)
    assert.equal(await page.evaluate(() => window.extractions.length), 0)
    const button = (zh, en) => page.getByRole('button', { name: language === 'en' ? en : zh, exact: true })
    const extract = button('提取选区文字', 'Extract text from selected area')
    const panel = page.getByRole('region', { name: language === 'en' ? 'Extract text' : '提取文字' })
    await extract.click()
    await page.waitForFunction(() => typeof window.finishOcr === 'function')
    assert.equal(await panel.getByRole('status').isVisible(), true)
    assert.deepEqual(await page.evaluate(() => window.copies), [])
    await page.mouse.move(120, 550); await page.mouse.down(); await page.mouse.move(130, 550); await page.mouse.up()
    await page.evaluate(() => window.finishOcr())
    await page.waitForFunction(() => !document.querySelector('.capture-extraction-panel [role=status]')?.textContent.includes('…'))
    assert.equal(await panel.locator('textarea').count(), 0, '改选区后丢弃旧 OCR')
    await page.evaluate(() => { window.delay = false; window.failOcr = true })
    await button('重新识别', 'Recognize again').click()
    await panel.getByRole('alert').waitFor()
    assert.match(await panel.getByRole('alert').textContent(), language === 'en' ? /No text found/ : /未识别到文字/)
    await page.evaluate(() => { window.failOcr = false })
    await button('重新识别', 'Recognize again').click()
    const editor = panel.getByRole('textbox', { name: language === 'en' ? 'Extracted text' : '提取的文字' })
    await editor.waitFor()
    assert.equal(await editor.inputValue(), result)
    // 原始换行、自动折行和编辑删减均参与高度测量，短文不保留固定空白。
    const editorSize = () => editor.evaluate(element => ({ height: element.getBoundingClientRect().height, scroll: element.scrollHeight > element.clientHeight }))
    const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await paint()
    const initialSize = await editorSize()
    assert.ok(initialSize.height < 100 && !initialSize.scroll, '短篇识别结果按内容收紧')
    await editor.fill('Single line'); await paint()
    const shortSize = await editorSize()
    assert.ok(shortSize.height < initialSize.height && shortSize.height <= 45, '单行结果收紧到最小高度')
    await editor.fill('Generated line\n'.repeat(4)); await paint()
    const multilineSize = await editorSize()
    assert.ok(multilineSize.height > initialSize.height && !multilineSize.scroll, '手动换行撑高且未到上限时不滚动')
    await editor.fill('Generated wrapped text '.repeat(20)); await paint()
    assert.ok((await editorSize()).height > shortSize.height, '自动折行也能撑高')
    await editor.fill(result); await paint()
    assert.equal(await page.locator('.capture-toolbar').evaluate(element => element.classList.contains('options-above')), true)
    const rectangle = await panel.boundingBox()
    assert.ok(rectangle.y >= 0 && rectangle.y + rectangle.height <= 640)
    await page.screenshot({ path: join(root, `artifacts/capture-extraction-${language}.png`) })
    await editor.fill(' 校正后的文字\nEdited line ')
    await button('复制文字', 'Copy text').click()
    assert.deepEqual(await page.evaluate(() => window.copies), [' 校正后的文字\nEdited line '])
    await editor.press('End'); await editor.press('Enter')
    assert.equal((await editor.inputValue()).endsWith('\n'), true, '编辑器 Enter 正常换行')
    assert.equal(await page.evaluate(() => window.finished || window.cancelled), false)
    await editor.fill('')
    assert.equal(await button('复制文字', 'Copy text').isDisabled(), true)
    await editor.fill('Generated edited text')
    await page.evaluate(() => { window.failCopy = true })
    await button('复制文字', 'Copy text').click()
    await panel.getByRole('alert').waitFor()
    assert.equal(await editor.inputValue(), 'Generated edited text', '复制失败保留编辑内容')
    await page.evaluate(() => { window.failCopy = false })
    await button('复制文字', 'Copy text').click()
    assert.deepEqual(await page.evaluate(() => window.copies), [' 校正后的文字\nEdited line ', 'Generated edited text'])
    await editor.fill('Long generated text\n'.repeat(200))
    await paint()
    assert.equal(await editor.evaluate(element => element.scrollHeight > element.clientHeight), true)
    assert.ok((await editorSize()).height <= 240, '长篇结果限制文字框最大高度')
    assert.ok((await panel.boundingBox()).height <= 340)
    await editor.fill('Short again'); await paint()
    assert.deepEqual(await editorSize(), shortSize, '删除长文后自动恢复紧凑高度')
    await editor.press('Escape')
    await page.waitForFunction(() => !document.querySelector('.capture-extraction-panel'))
    assert.equal(await page.evaluate(() => window.cancelled), false, 'Esc 仅关闭提取面板')
    await page.evaluate(() => { window.delay = true; window.finishOcr = null })
    await extract.click()
    await page.waitForFunction(() => typeof window.finishOcr === 'function')
    await extract.click()
    await page.evaluate(() => window.finishOcr())
    assert.equal(await panel.count(), 0, '收起后迟到 OCR 不再打开面板')
    await page.evaluate(() => { window.delay = false })
    await extract.click()
    await editor.waitFor()
    await button('合计选区数字', 'Sum selected numbers').click()
    assert.equal(await panel.count(), 0, '切换合计关闭提取面板')
    assert.equal(await page.locator('.capture-sum-panel').count(), 1)
    assert.equal(await page.evaluate(() => window.finished || window.cancelled), false)
    await page.close()
  }
  assert.deepEqual(issues, [])
  console.log('✓ 中英文无头界面：本地提取、编辑换行、复制、失败重试、内容自适应高度及上限、底部展开、旧结果隔离、Esc 和工具切换通过')
} finally { await browser.close() }
