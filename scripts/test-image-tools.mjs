import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

// 只处理生成图片，导出和复制接口使用内存模拟，不打开系统窗口或读写真实剪贴板。
const root = fileURLToPath(new URL('../', import.meta.url))
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const issues = []
await mkdir(join(root, 'artifacts'), { recursive: true })
try {
  const fixture = await browser.newPage()
  const images = await fixture.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 400
    const context = canvas.getContext('2d')
    const pixels = context.createImageData(640, 400)
    let seed = 42
    for (let y = 0; y < 400; y++) for (let x = 0; x < 640; x++) {
      const index = (y * 640 + x) * 4
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      pixels.data[index] = seed & 255; pixels.data[index + 1] = seed >>> 8 & 255; pixels.data[index + 2] = seed >>> 16 & 255
      pixels.data[index + 3] = x < 100 && y < 100 ? 0 : 255
    }
    context.putImageData(pixels, 0, 0)
    return { png: canvas.toDataURL('image/png').split(',')[1], jpeg: canvas.toDataURL('image/jpeg', .98).split(',')[1] }
  })
  await fixture.close()
  const png = Buffer.from(images.png, 'base64'), jpeg = Buffer.from(images.jpeg, 'base64')
  await writeFile(join(root, 'artifacts/image-tools-original.png'), png)
  for (const language of ['zh-CN', 'en']) {
    const page = await browser.newPage({ viewport: { width: 1080, height: 750 }, deviceScaleFactor: 2 })
    page.on('pageerror', error => issues.push(error.message))
    await page.route('https://shitie.test/**', async route => {
      const pathname = new URL(route.request().url()).pathname
      if (pathname === '/original.png') { await route.fulfill({ body: png, contentType: 'image/png' }); return }
      const file = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1))
      assert.ok(!file.includes('..'))
      await route.fulfill({ body: await readFile(join(root, 'out/renderer', file)), contentType: file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.png') ? 'image/png' : 'text/html' })
    })
    await page.addInitScript(({ language, size }) => {
      window.savedImages = []; window.copiedImages = []; window.failSave = false; window.failCopy = false; window.cancelSave = true; window.delaySave = false; window.managerHidden = false
      window.clipboardApi = {
        getState: async () => ({ entries: [{ id: 'a0000000-0000-4000-8000-000000000001', kind: 'image', text: '', imageUrl: 'https://shitie.test/original.png', width: 640, height: 400, byteSize: size, files: [], formats: ['public.png'], pinned: false, createdAt: 1700000000000, lastUsedAt: 1700000000000 }],
          settings: { language, historyLimit: 100, shortcut: 'Alt+V', screenshotShortcut: 'Alt+A', recordingStartShortcut: 'Alt+Shift+R', recordingStopShortcut: 'Alt+Shift+S', screenshotDirectory: '/generated' }, paused: false, monitorError: null, platform: 'darwin', accessibilityGranted: true, screenCaptureGranted: true, loginItem: { supported: true, openAtLogin: true, requiresApproval: false } }),
        onStateChanged: () => () => {}, onWindowShown: () => () => {}, onOpenSettings: () => () => {},
        hideWindow: async () => { window.managerHidden = true },
        saveProcessedImage: async request => {
          if (window.failSave) throw new Error('Generated save failure')
          window.savedImages.push({ ...request, data: Array.from(request.data) })
          if (window.delaySave) await new Promise(resolve => { window.finishSave = resolve })
          return !window.cancelSave
        },
        copyProcessedImage: async request => {
          if (window.failCopy) throw new Error('Generated copy failure')
          window.copiedImages.push({ ...request, data: Array.from(request.data) })
        }
      }
    }, { language, size: png.length })
    await page.goto('https://shitie.test/')
    const button = (zh, en) => page.getByRole('button', { name: language === 'en' ? en : zh, exact: true })
    const field = (zh, en) => page.getByRole('spinbutton', { name: language === 'en' ? en : zh, exact: true })
    const ready = () => page.waitForFunction(() => document.querySelector('.image-tools-footer .primary-button')?.disabled === false)
    const dimensions = async (bytes, expected, transparent) => {
      const value = await page.evaluate(async bytes => {
        const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]))
        const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height
        const context = canvas.getContext('2d'); context.drawImage(bitmap, 0, 0); bitmap.close()
        return { width: canvas.width, height: canvas.height, pixel: Array.from(context.getImageData(0, 0, 1, 1).data) }
      }, bytes)
      assert.deepEqual([value.width, value.height], expected)
      if (transparent) assert.equal(value.pixel[3], 0, 'PNG 保留透明区域')
      else assert.deepEqual(value.pixel, [255, 255, 255, 255], 'JPEG 透明区域使用白色背景')
    }
    await button('图片压缩与尺寸', 'Compress & resize').click()
    await ready()
    const modal = page.getByRole('dialog')
    assert.equal(await field('宽度', 'Width').inputValue(), '640')
    assert.equal(await field('高度', 'Height').inputValue(), '400')
    assert.deepEqual(await page.evaluate(() => [window.savedImages.length, window.copiedImages.length]), [0, 0], '打开和预览不触发导出')
    await button('50%', '50%').click(); await ready()
    assert.equal(await field('宽度', 'Width').inputValue(), '320')
    assert.equal(await field('高度', 'Height').inputValue(), '200')
    await button('另存为…', 'Save as…').click(); await ready()
    assert.equal(await modal.isVisible(), true, '取消保存保留工具和原图')
    const first = await page.evaluate(() => window.savedImages[0])
    assert.equal(first.format, 'png')
    await dimensions(first.data, [320, 200], true)
    await writeFile(join(root, 'artifacts/image-tools-resized.png'), Buffer.from(first.data))
    await field('宽度', 'Width').fill('160'); await ready()
    assert.equal(await field('高度', 'Height').inputValue(), '100', '锁定比例时自动更新另一个尺寸')
    await field('宽度', 'Width').fill('0')
    assert.equal(await button('另存为…', 'Save as…').isDisabled(), true)
    await modal.getByRole('alert').waitFor()
    await field('宽度', 'Width').fill('160'); await ready()
    await field('宽度', 'Width').press('Enter')
    assert.equal(await page.evaluate(() => window.copiedImages.length), 0, '输入尺寸时回车不触发历史复制')
    await button('锁定宽高比', 'Lock aspect ratio').click()
    await field('高度', 'Height').fill('90'); await ready()
    assert.equal(await field('宽度', 'Width').inputValue(), '160', '解除比例后支持独立修改尺寸')
    await modal.getByRole('combobox').selectOption('jpeg'); await ready()
    const quality = modal.getByRole('slider')
    await quality.focus(); await quality.press('End'); await ready()
    await button('另存为…', 'Save as…').click(); await ready()
    const highQuality = await page.evaluate(() => window.savedImages.at(-1))
    await quality.focus(); await quality.press('Home'); await ready()
    await button('另存为…', 'Save as…').click(); await ready()
    const lowQuality = await page.evaluate(() => window.savedImages.at(-1))
    assert.ok(lowQuality.data.length < highQuality.data.length, '降低 JPEG 质量确实减小导出字节数')
    assert.deepEqual(lowQuality.data.slice(0, 3), [255, 216, 255])
    await dimensions(lowQuality.data, [160, 90], false)
    await writeFile(join(root, `artifacts/image-tools-result-${language}.jpg`), Buffer.from(lowQuality.data))
    await page.evaluate(() => { window.failSave = true })
    await button('另存为…', 'Save as…').click(); await ready()
    assert.match(await modal.getByRole('alert').textContent(), /Generated save failure/)
    await page.evaluate(() => { window.failSave = false; window.failCopy = true })
    await button('复制图片', 'Copy image').click(); await ready()
    assert.match(await modal.getByRole('alert').textContent(), /Generated copy failure/)
    await page.evaluate(() => { window.failCopy = false })
    await button('复制图片', 'Copy image').click(); await ready()
    const copied = await page.evaluate(() => window.copiedImages[0])
    assert.equal(copied.format, 'png')
    await dimensions(copied.data, [160, 90], false)
    const samePixels = await page.evaluate(async ({ saved, copied }) => {
      const read = async bytes => {
        const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]))
        const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height
        const context = canvas.getContext('2d'); context.drawImage(bitmap, 0, 0); bitmap.close()
        return context.getImageData(0, 0, canvas.width, canvas.height).data
      }
      const first = await read(saved), second = await read(copied)
      return first.every((value, index) => value === second[index])
    }, { saved: lowQuality.data, copied: copied.data })
    assert.equal(samePixels, true, '复制画面和 JPEG 压缩预览逐像素一致')
    await button('重置', 'Reset').click(); await ready()
    assert.equal(await field('宽度', 'Width').inputValue(), '640')
    assert.equal(await modal.getByRole('combobox').inputValue(), 'png')
    const sourceBytes = await page.evaluate(async () => Array.from(new Uint8Array(await (await fetch(document.querySelector('.image-tools-preview img').src)).arrayBuffer())))
    assert.equal(sourceBytes.length > 0, true)
    await button('原图', 'Original').click()
    const originalBytes = await page.evaluate(async () => Array.from(new Uint8Array(await (await fetch(document.querySelector('.image-tools-preview img').src)).arrayBuffer())))
    assert.deepEqual(Buffer.from(originalBytes), png, '处理及复制后原图字节保持不变')
    await button('处理后', 'Result').click()
    await button('关闭', 'Close').focus()
    await page.keyboard.press('Shift+Tab')
    assert.equal(await button('另存为…', 'Save as…').evaluate(element => element === document.activeElement), true, '弹框键盘焦点循环，不进入背景列表')
    for (const viewport of [{ width: 1080, height: 750 }, { width: 900, height: 620 }]) {
      await page.setViewportSize(viewport)
      const bounds = await modal.boundingBox()
      assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= viewport.width && bounds.y + bounds.height <= viewport.height)
      assert.equal(await modal.evaluate(element => element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight), false, '最小窗口下工具完整显示，无额外滚动条')
    }
    await modal.screenshot({ path: join(root, `artifacts/image-tools-${language}.png`) })
    await modal.press('Escape')
    assert.equal(await modal.count(), 0)
    assert.equal(await page.evaluate(() => window.managerHidden), false, 'Esc 仅关闭图片工具')
    await button('图片处理', 'Image tools').click()
    await modal.getByText(language === 'en' ? 'Choose an image to get started' : '选择图片开始处理').waitFor()
    await modal.locator('input[type=file]').setInputFiles({ name: '测试照片.jpg', mimeType: 'image/jpeg', buffer: jpeg })
    await ready()
    assert.equal(await modal.getByRole('combobox').inputValue(), 'jpeg')
    await button('另存为…', 'Save as…').click(); await ready()
    assert.equal(await page.evaluate(() => window.savedImages.at(-1).name), '测试照片.jpg', '中文文件名保持原始字符')
    await modal.locator('input[type=file]').setInputFiles({ name: 'invalid.png', mimeType: 'image/png', buffer: Buffer.from('invalid image') })
    await modal.getByRole('alert').waitFor()
    assert.equal(await field('宽度', 'Width').inputValue(), '640', '无效导入保留上一次有效原图')
    await field('宽度', 'Width').fill('16385')
    assert.equal(await button('复制图片', 'Copy image').isDisabled(), true)
    // 确认真正保存成功后关闭弹框，主界面提示不会随着弹框卸载消失。
    await button('重置', 'Reset').click(); await ready()
    await page.evaluate(() => { window.cancelSave = false; window.delaySave = true })
    await button('另存为…', 'Save as…').click()
    await page.waitForFunction(() => typeof window.finishSave === 'function')
    assert.equal(await modal.isVisible(), true, '写入完成前保持弹框，不提前显示保存成功')
    assert.equal(await page.locator('.toast-message').count(), 0)
    await page.evaluate(() => window.finishSave())
    await modal.waitFor({ state: 'detached' })
    const toast = page.locator('.toast-message')
    await toast.waitFor()
    assert.equal(await toast.textContent(), language === 'en' ? 'Image saved' : '图片已保存')
    assert.equal(await page.evaluate(() => window.managerHidden), false, '保存成功只关闭工具，不隐藏主界面')
    await button('图片压缩与尺寸', 'Compress & resize').click()
    await modal.getByText(language === 'en' ? 'Choose an image to get started' : '选择图片开始处理').waitFor()
    await button('关闭', 'Close').click()
    await page.close()
  }
  assert.deepEqual(issues, [])
  console.log('✓ 中英文无头图片工具：历史与导入入口、等比及独立尺寸、PNG 透明度、JPEG 实际压缩、前后预览、复制像素一致、原图保留、成功关闭并提示、取消与失败保留、最小窗口和 Esc 通过')
} finally { await browser.close() }
