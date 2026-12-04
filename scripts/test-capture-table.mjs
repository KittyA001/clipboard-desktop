import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { captureTable } from '../shared/capture-table.ts'
import { createCaptureWorkbook } from '../electron/main/capture-table-export.ts'

// 生成表格图片并无头验证，不读取屏幕、剪贴板或实际打开系统保存面板。
const root = fileURLToPath(new URL('../', import.meta.url))
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const issues = []
await mkdir(join(root, 'artifacts'), { recursive: true })
try {
  const fixture = await browser.newPage()
  const images = await fixture.evaluate(() => {
    const rows = [['商品', '单价', '数量', '备注'], ['Notebook', '12.50', '10', ''], ['USB Cable', '20.00', '22', '第一行\n第二行'], ['001234', '99.90', '', 'done']]
    return [true, false].map(grid => {
      const canvas = document.createElement('canvas'); canvas.width = 1400; canvas.height = 580
      const context = canvas.getContext('2d'); context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height)
      if (grid) {
        context.strokeStyle = '#ccc'; context.lineWidth = 2
        for (const x of [20, 470, 730, 940, 1380]) { context.beginPath(); context.moveTo(x, 20); context.lineTo(x, 560); context.stroke() }
        for (const y of [20, 120, 250, 430, 560]) { context.beginPath(); context.moveTo(20, y); context.lineTo(1380, y); context.stroke() }
      }
      context.fillStyle = '#222'; context.font = '36px Arial, "PingFang SC"'; context.textBaseline = 'top'
      rows.forEach((row, index) => row.forEach((cell, column) => cell.split('\n').forEach((line, offset) => context.fillText(line, [45, 500, 760, 970][column], [50, 160, 295, 470][index] + offset * 45))))
      return canvas.toDataURL().split(',')[1]
    })
  })
  await fixture.close()
  const ocr = createRequire(import.meta.url)(join(root, 'resources/bin/capture-ocr.node'))
  let result
  for (let index = 0; index < images.length; index++) {
    const bytes = Buffer.from(images[index], 'base64')
    const name = index === 0 ? 'grid' : 'borderless'
    await writeFile(join(root, `artifacts/capture-table-${name}-fixture.png`), bytes)
    const readings = await ocr.recognizeTable(bytes)
    const table = captureTable(readings)
    await writeFile(join(root, `artifacts/capture-table-${name}-readings.json`), JSON.stringify({ ...readings, table }, null, 2))
    assert.ok(table.cells.some(row => row.includes('12.50')), JSON.stringify(table))
    assert.ok(table.cells.some(row => row.includes('USB Cable')), JSON.stringify(table))
    if (index === 0) {
      assert.equal(table.gridDetected, true)
      assert.equal(table.cells.length, 4)
      assert.equal(table.cells[0].length, 4)
      assert.equal(table.cells[1][3], '')
      assert.equal(table.cells[2][3], '第一行\n第二行')
      assert.equal(table.cells[3][0], '001234')
      assert.equal(table.cells[3][2], '')
      result = table
      await writeFile(join(root, 'artifacts/capture-table-sample.xlsx'), await createCaptureWorkbook(table.cells))
    } else assert.equal(table.gridDetected, false)
  }
  console.log('✓ 真实 Vision 本地识别有网格和无边框表格，保留空白单元格、多词、换行及前导零，并生成真实 xlsx')

  for (const language of ['zh-CN', 'en']) {
    const page = await browser.newPage({ viewport: { width: 960, height: 640 }, deviceScaleFactor: 2 })
    page.on('pageerror', error => issues.push(error.message))
    await page.route('https://shitie.test/**', async route => {
      const path = new URL(route.request().url()).pathname
      const file = path === '/' ? 'index.html' : decodeURIComponent(path.slice(1))
      assert.ok(!file.includes('..'))
      await route.fulfill({ body: await readFile(join(root, 'out/renderer', file)), contentType: file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.png') ? 'image/png' : 'text/html' })
    })
    await page.addInitScript(({ language, result, image }) => {
      window.ready = false; window.cancelled = false; window.finished = false; window.copies = []; window.saves = []; window.delay = false; window.saveResult = false; window.failSave = false; window.failOcr = false
      window.clipboardApi = {
        getCaptureSession: async () => ({ id: 'table-test', language, imageUrl: `data:image/png;base64,${image}`, width: 1400, height: 580, displayWidth: 960, displayHeight: 640, cursor: { x: 180, y: 510 }, windows: [{ id: 1, x: 90, y: 440, width: 760, height: 150 }] }),
        captureReady: async () => { window.ready = true }, claimCapture: async () => {}, setCaptureTextInput: async () => {},
        cancelCapture: async () => { window.cancelled = true }, finishCapture: async () => { window.finished = true },
        recognizeCaptureTable: async () => {
          if (window.delay) await new Promise(resolve => { window.finishOcr = resolve })
          if (window.failOcr) throw new Error('未识别到表格文字，请调整选区后重试。')
          return structuredClone(result)
        },
        copyCaptureTable: async cells => { window.copies.push(cells) },
        saveCaptureTable: async cells => { window.saves.push(cells); if (window.failSave) throw new Error('Generated save failure'); return window.saveResult },
        recognizeCaptureNumbers: async () => []
      }
    }, { language, result, image: images[0] })
    await page.goto('https://shitie.test/#capture')
    await page.waitForFunction(() => window.ready)
    await page.mouse.click(180, 510)
    const button = (zh, en) => page.getByRole('button', { name: language === 'en' ? en : zh, exact: true })
    const trigger = button('识别选区表格', 'Convert selected table to Excel')
    await trigger.hover()
    await page.getByRole('tooltip').waitFor()
    await trigger.click()
    const panel = page.getByRole('region', { name: language === 'en' ? 'Table to Excel' : '表格转 Excel' })
    const firstCell = panel.locator('tbody textarea').first()
    await firstCell.waitFor()
    assert.equal(await panel.locator('tbody tr').count(), 4)
    assert.equal(await panel.locator('tbody textarea').count(), 16)
    const bounds = await panel.boundingBox()
    assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 640 && bounds.height <= 340)
    assert.equal(await page.locator('.capture-toolbar').evaluate(element => element.classList.contains('options-above')), true)
    await page.screenshot({ path: join(root, `artifacts/capture-table-${language}.png`) })
    await firstCell.fill('校正后的标题')
    await button('复制表格', 'Copy table').click()
    assert.equal(await page.evaluate(() => window.copies[0][0][0]), '校正后的标题')
    await button('导出 Excel', 'Export Excel').click()
    assert.equal(await firstCell.inputValue(), '校正后的标题', '取消保存保留编辑')
    assert.equal(await panel.isVisible(), true)
    await page.evaluate(() => { window.failSave = true })
    await button('导出 Excel', 'Export Excel').click()
    await panel.getByRole('alert').waitFor()
    assert.equal(await firstCell.inputValue(), '校正后的标题', '写入失败保留编辑')
    await page.evaluate(() => { window.failSave = false; window.saveResult = true })
    await button('导出 Excel', 'Export Excel').click()
    assert.match(await panel.locator('footer').textContent(), language === 'en' ? /Excel saved/ : /Excel 已保存/)
    await firstCell.focus()
    await button('添加行', 'Add row').click()
    assert.equal(await panel.locator('tbody tr').count(), 5)
    await button('添加列', 'Add column').click()
    assert.equal(await panel.locator('tbody textarea').count(), 25)
    await firstCell.focus()
    await button('删除所选行', 'Delete selected row').click()
    await firstCell.focus()
    await button('删除所选列', 'Delete selected column').click()
    assert.equal(await panel.locator('tbody textarea').count(), 16)
    await firstCell.press('Escape')
    await page.waitForFunction(() => !document.querySelector('.capture-table-panel'))
    assert.equal(await page.evaluate(() => window.cancelled || window.finished), false)
    await page.evaluate(() => { window.delay = true })
    await trigger.click()
    await page.waitForFunction(() => typeof window.finishOcr === 'function')
    await page.mouse.move(120, 500); await page.mouse.down(); await page.mouse.move(140, 500); await page.mouse.up()
    await page.evaluate(() => { window.finishOcr(); window.delay = false })
    await page.waitForFunction(() => document.querySelector('.capture-table-panel')?.textContent.includes(document.documentElement.lang === 'en' ? 'Selection changed' : '选区已改变'))
    assert.equal(await panel.locator('textarea').count(), 0, '旧选区识别不回填')
    await page.evaluate(() => { window.failOcr = true })
    await button('重新识别', 'Recognize again').click()
    await panel.getByRole('alert').waitFor()
    await page.evaluate(() => { window.failOcr = false })
    await button('重新识别', 'Recognize again').click()
    await firstCell.waitFor()
    await button('合计选区数字', 'Sum selected numbers').click()
    assert.equal(await panel.count(), 0)
    assert.equal(await page.locator('.capture-sum-panel').count(), 1)
    assert.equal(await page.evaluate(() => window.cancelled || window.finished), false)
    await page.close()
  }
  assert.deepEqual(issues, [])
  console.log('✓ 中英文无头界面：编辑、增删行列、复制、导出反馈、取消/失败保留、向上展开、旧选区隔离、Esc 与工具切换通过')
} finally { await browser.close() }
