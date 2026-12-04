import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

// 使用无头 Chrome 和生成图片验证贴图交互，不显示应用或读取真实屏幕。
const root = fileURLToPath(new URL('../', import.meta.url))
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const issues = []
try {
  const page = await browser.newPage({ viewport: { width: 285, height: 223 }, deviceScaleFactor: 2 })
  page.on('pageerror', error => issues.push(error.message))
  await page.route('https://shitie.test/**', async route => {
    const path = new URL(route.request().url()).pathname
    const file = path === '/' ? 'index.html' : decodeURIComponent(path.slice(1))
    assert.ok(!file.includes('..'))
    await route.fulfill({ body: await readFile(join(root, 'out/renderer', file)), contentType: file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.png') ? 'image/png' : 'text/html' })
  })
  await page.addInitScript(() => {
    // 模拟底部扁选区在 Retina 截图中产生半个逻辑像素的高度差。
    const thinPin = location.search.includes('thin-pin')
    const canvas = document.createElement('canvas')
    canvas.width = thinPin ? 880 : 442; canvas.height = thinPin ? 39 : 318
    canvas.getContext('2d').fillRect(0, 0, canvas.width, canvas.height)
    const imageUrl = canvas.toDataURL()
    const state = { imageUrl, language: 'zh-CN', zoom: 1, opacity: 1, shadow: !thinPin }
    window.pinCalls = []; window.zoomCalls = []; window.zoomPhases = []; window.pinReady = false
    window.clipboardApi = {
      getPinnedImage: async () => state,
      pinnedImageReady: async loaded => { window.pinReady = loaded },
      dragPinnedImage: async values => { window.pinCalls.push(values) },
      updatePinnedImage: async ({ zoom }) => { state.zoom = zoom; window.zoomCalls.push(zoom); return zoom },
      zoomPinnedImage: async ({ phase, zoom }) => {
        window.zoomPhases.push(phase)
        if (phase === 'start') {
          const image = document.querySelector('.pinned-image.zooming')
          if (window.pinReady && (image === null || image.style.width !== '221px' || image.style.height !== '159px')) throw new Error('扩大原生画布前必须先固定原图布局')
          window.previewPrepared = true
        }
        if (phase === 'move') { state.zoom = zoom; window.zoomCalls.push(zoom) }
        return { zoom: state.zoom, maxZoom: 4, originalWidth: thinPin ? 440 : 221, originalHeight: thinPin ? 20 : 159,
          center: { x: screenX + (thinPin ? 252 : 142.5), y: screenY + (thinPin ? innerHeight - 42 : 111.5) },
          area: { x: screenX - 1000, y: screenY - 1000, width: 3000, height: 2000 },
          windowBounds: { x: screenX, y: screenY, width: innerWidth, height: innerHeight } }
      },
      onStateChanged: callback => { window.refreshPin = callback; return () => {} }, closePinnedImage: async () => {}
    }
  })
  await page.goto('https://shitie.test/#pin')
  await page.waitForFunction(() => window.pinReady)
  assert.deepEqual(await page.locator('.pinned-content').boundingBox(), { x: 32, y: 32, width: 221, height: 159 }, 'Retina 奇数选区保持原逻辑尺寸，透明阴影留白不扩大图像')
  const style = await page.locator('.pinned-image').evaluate(element => { const style = getComputedStyle(element); return [style.borderWidth, style.borderRadius, style.backgroundColor] })
  assert.deepEqual(style, ['0px', '0px', 'rgba(0, 0, 0, 0)'])
  assert.equal(await page.evaluate(() => window.zoomPhases.filter(phase => phase === 'start').length), 1, '显示之前已经准备画布')
  const menuTransform = await page.locator('.pinned-image').evaluate(element => element.style.transform)
  await page.mouse.click(140, 110, { button: 'right' })
  await page.waitForTimeout(100)
  assert.equal(await page.locator('.pinned-image').evaluate(element => element.style.transform), menuTransform)
  assert.equal(await page.evaluate(() => window.zoomPhases.includes('end')), false, '首次右键不收拢画布')

  await page.waitForTimeout(1500)
  await page.mouse.move(140, 110)
  await page.mouse.wheel(0, -30)
  await page.waitForFunction(() => window.zoomCalls.length > 3)
  const indicator = page.locator('.pin-zoom-indicator')
  await indicator.waitFor()
  assert.match(await indicator.innerText(), /^大小: \d+%$/)
  const offset = await indicator.evaluate(element => {
    const label = element.getBoundingClientRect(), image = document.querySelector('.pinned-image').getBoundingClientRect()
    return { x: label.x - image.x, y: label.y - image.y }
  })
  assert.ok(Math.abs(offset.x) < 0.1 && Math.abs(offset.y) < 0.1, '比例提示紧贴贴图左上角，无外边距')
  assert.equal(await indicator.evaluate(element => getComputedStyle(element).fontSize), '11px', '提示字号固定，不随图片缩放')
  assert.equal(await indicator.evaluate(element => getComputedStyle(element).pointerEvents), 'none', '比例提示不拦截鼠标')
  await page.waitForTimeout(400)
  assert.equal(await page.evaluate(() => window.zoomPhases.filter(phase => phase === 'start').length), 1, '闲置后第一次缩放不再扩大或重建画布')
  await page.mouse.move(140, 110)
  const heldTransform = await page.locator('.pinned-image').evaluate(element => element.style.transform)
  await page.mouse.down()
  await page.waitForTimeout(200)
  assert.equal(await page.locator('.pinned-image').evaluate(element => element.style.transform), heldTransform, '按下并长按期间不改变图层变换')
  assert.equal(await page.locator('.pinned-image.zooming').count(), 1, '长按不收拢窗口或退出缩放图层')
  await page.mouse.move(150, 120, { steps: 2 })
  await page.waitForFunction(() => window.pinCalls.some(call => call.phase === 'move'))
  assert.equal(await page.locator('.pinned-image').evaluate(element => element.style.transform), heldTransform, '首次拖动也保持图层位置和尺寸')
  assert.equal(await page.evaluate(() => window.zoomPhases.includes('end')), false, '中央拖动不收拢画布')
  await page.mouse.up()
  await page.evaluate(async () => { await window.clipboardApi.updatePinnedImage({ zoom: 1 }); window.zoomCalls = []; window.zoomPhases = [] })
  await indicator.waitFor({ state: 'detached' })
  for (const [handle, cursor] of [['n', 'ns-resize'], ['s', 'ns-resize'], ['e', 'ew-resize'], ['w', 'ew-resize'], ['nw', 'nwse-resize'], ['ne', 'nesw-resize'], ['sw', 'nesw-resize'], ['se', 'nwse-resize']]) {
    const hit = page.locator(`[data-handle="${handle}"]`)
    assert.equal(await hit.evaluate(element => getComputedStyle(element).cursor), cursor)
    const box = await hit.boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 5, box.y + box.height / 2 + 5)
    await page.waitForFunction(handle => window.pinCalls.filter(call => call.phase === 'start').at(-1)?.handle === handle, handle)
    await page.mouse.up()
    assert.equal(await page.evaluate(() => window.pinCalls.filter(call => call.phase === 'start').at(-1).handle), handle, '四边与四角真实命中缩放入口')
  }
  await page.mouse.move(140, 110)
  await page.mouse.down(); await page.mouse.move(150, 120); await page.mouse.up()
  assert.equal(await page.evaluate(() => window.pinCalls.filter(call => call.phase === 'start').at(-1).handle), undefined, '图片中央保持移动')
  await page.evaluate(() => { window.zoomPhases = [] })
  await page.mouse.wheel(30, 0)
  await page.waitForTimeout(40)
  assert.equal(await page.evaluate(() => window.zoomCalls.length), 0)
  await page.evaluate(() => {
    window.zoomLayers = []
    const sample = () => {
      const element = document.querySelector('.pinned-image.zooming')
      if (element !== null) {
        const bounds = element.getBoundingClientRect()
        const style = getComputedStyle(element)
        const scale = Math.hypot(new DOMMatrix(style.transform).a, new DOMMatrix(style.transform).b)
        const shadow = getComputedStyle(document.querySelector('.pinned-shadow')).boxShadow
        window.zoomLayers.push({ width: element.style.width, height: element.style.height, transform: element.style.transform,
          centerX: bounds.x + bounds.width / 2, centerY: bounds.y + bounds.height / 2,
          shadowFilter: shadow })
      }
      requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
  })
  await page.mouse.wheel(0, -30)
  try {
    await page.waitForFunction(() => window.zoomCalls.length > 1)
  } catch (error) {
    console.error('缩放诊断：', await page.evaluate(() => ({ calls: window.zoomCalls, error: document.querySelector('.pin-error')?.textContent })), issues)
    throw error
  }
  assert.ok(await page.evaluate(() => window.zoomCalls[0] > 1))
  // Retina 环境会换算滚轮像素，界面测试验证平滑与收敛，不硬编码设备相关的最终比例。
  await page.waitForTimeout(250)
  const zoomSteps = await page.evaluate(() => window.zoomCalls)
  assert.ok(zoomSteps.length >= 3, '一次滚轮步进平滑分散到多帧')
  assert.ok(zoomSteps.every((value, index) => index === 0 || value > zoomSteps[index - 1]), '缩放逐帧单调前进，不反向抖动')
  await page.waitForTimeout(80)
  assert.equal(await page.evaluate(() => window.zoomCalls.length), zoomSteps.length, '达到目标后停止缩放帧')
  const layers = await page.evaluate(() => window.zoomLayers)
  assert.equal(await page.evaluate(() => window.previewPrepared), true, '扩大画布前已经固定图层，不会突然拉满窗口')
  assert.ok(layers.length > 2)
  assert.equal(new Set(layers.map(layer => `${layer.width}/${layer.height}`)).size, 1, '缩放中图层布局尺寸保持固定，只改变合成变换')
  assert.ok(new Set(layers.map(layer => layer.transform)).size > 2, '图片通过连续变换完成缩放')
  assert.ok(layers.every(layer => Math.abs(layer.centerX - layers[0].centerX) < 0.05 && Math.abs(layer.centerY - layers[0].centerY) < 0.05), '渲染后的图片中心稳定，不逐帧抖动')
  assert.ok(layers.every(layer => layer.shadowFilter === layers[0].shadowFilter), '缩放期间阴影的屏幕半径保持不变')
  const beforeIdle = await page.locator('.pinned-image').evaluate(element => {
    const bounds = element.getBoundingClientRect(), style = getComputedStyle(element)
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, transform: style.transform, shadow: style.boxShadow }
  })
  await page.waitForTimeout(300)
  const afterIdle = await page.locator('.pinned-image').evaluate(element => {
    const bounds = element.getBoundingClientRect(), style = getComputedStyle(element)
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, transform: style.transform, shadow: style.boxShadow }
  })
  assert.deepEqual(afterIdle, beforeIdle, '停止后画面位置、尺寸、图层和阴影完全保持最后一帧')
  assert.equal(await page.evaluate(() => window.zoomPhases.includes('end')), false, '停止滚动不触发窗口收拢')
  const settledShadow = await page.locator('.pinned-shadow').evaluate(element => getComputedStyle(element).boxShadow)
  assert.equal(settledShadow, layers[0].shadowFilter)
  const beforeShrink = await page.evaluate(() => { window.zoomLayers = []; return window.zoomCalls.length })
  await page.mouse.wheel(0, 60)
  await page.waitForFunction(count => window.zoomCalls.length > count + 2, beforeShrink)
  await page.waitForTimeout(350)
  const shrinkingShadows = await page.evaluate(() => window.zoomLayers)
  assert.ok(shrinkingShadows.length > 2)
  assert.ok(shrinkingShadows.every(layer => layer.shadowFilter === layers[0].shadowFilter), '缩小时也保持相同阴影范围')
  assert.equal(await page.evaluate(() => window.zoomPhases.filter(phase => phase === 'start').length), 1, '再次缩放继续复用画布，不重新移动或重建窗口')
  assert.equal(await page.evaluate(() => window.zoomPhases.includes('end')), false)
  // 缩放停止后拖动中央也沿用同一画布。
  await page.mouse.move(140, 110)
  const heldTransformAfterShrink = await page.locator('.pinned-image').evaluate(element => element.style.transform)
  await page.mouse.down()
  await page.waitForTimeout(200)
  assert.equal(await page.locator('.pinned-image').evaluate(element => element.style.transform), heldTransformAfterShrink, '按下并长按期间不改变图层变换')
  assert.equal(await page.locator('.pinned-image.zooming').count(), 1, '长按不收拢窗口或退出缩放图层')
  await page.mouse.move(150, 120, { steps: 2 })
  assert.equal(await page.locator('.pinned-image').evaluate(element => element.style.transform), heldTransformAfterShrink)
  assert.equal(await page.evaluate(() => window.zoomPhases.includes('end')), false, '缩放后首次移动也不收拢画布')
  await page.mouse.up()
  const shrunkShadow = await page.locator('.pinned-shadow').evaluate(element => getComputedStyle(element).boxShadow)
  assert.equal(shrunkShadow, settledShadow, '拖动后阴影参数保持不变')
  // 突然连续改变滚轮方向，同时刷新状态，原图节点和解码结果均应保持复用。
  await page.evaluate(() => {
    window.originalPinImage = document.querySelector('.pinned-content')
    window.reloadedImages = 0
    window.originalPinImage.addEventListener('load', () => window.reloadedImages++)
  })
  await page.mouse.move(140, 110)
  for (let index = 0; index < 8; index++) {
    await page.mouse.wheel(0, index % 2 === 0 ? -60 : 60)
    await page.evaluate(() => window.refreshPin())
  }
  await page.waitForTimeout(500)
  assert.equal(await page.evaluate(() => document.querySelector('.pinned-content') === window.originalPinImage), true, '快速缩放不重建图片节点')
  assert.equal(await page.evaluate(() => window.reloadedImages), 0, '快速缩放及状态回填不重新加载图片')
  assert.equal(await page.locator('.pinned-stage').evaluate(element => getComputedStyle(element).filter), 'none', '整块画布不再参与滤镜离屏重绘')
  // 输入框聚焦前后均保留默认边框；按钮与选择器复用正式 CSS。
  const focused = await page.evaluate(() => {
    const section = document.createElement('section')
    section.innerHTML = '<label class="search-box"><input type="search"></label><div class="setting-row"><input type="number"><select><option>简体中文</option></select><button class="shortcut-recorder">⌥ V</button></div><button class="copy-button">复制内容</button>'
    document.body.append(section)
    const values = [...section.querySelectorAll('input,select,.shortcut-recorder')].map(element => {
      const target = element.closest('.search-box') ?? element
      const read = () => { const style = getComputedStyle(target); return [style.borderColor, style.boxShadow, getComputedStyle(element).outlineStyle] }
      const before = read(); element.focus(); const after = read()
      return { before, after }
    })
    return { values, copy: getComputedStyle(section.querySelector('.copy-button')).backgroundColor }
  })
  for (const { before, after } of focused.values) { assert.deepEqual(after.slice(0, 2), before.slice(0, 2)); assert.equal(after[2], 'none') }
  assert.equal(focused.copy, 'rgb(255, 255, 255)')
  assert.deepEqual(issues, [])
  // 读取实际渲染截图的透明度，确保完整宽度均有图片像素，而不只检查 DOM 边框。
  await page.setViewportSize({ width: 504, height: 223 })
  await page.goto('https://shitie.test/?thin-pin#pin')
  await page.waitForFunction(() => window.pinReady)
  const thinImage = page.locator('.pinned-content')
  assert.deepEqual(await thinImage.boundingBox(), { x: 32, y: 171, width: 440, height: 20 })
  const renderedImage = await thinImage.screenshot({ omitBackground: true })
  const edgeAlpha = await page.evaluate(async encoded => {
    const image = new Image()
    image.src = `data:image/png;base64,${encoded}`
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = image.naturalWidth; canvas.height = image.naturalHeight
    const context = canvas.getContext('2d')
    context.drawImage(image, 0, 0)
    return [0, 1, canvas.width - 2, canvas.width - 1].map(x => context.getImageData(x, Math.floor(canvas.height / 2), 1, 1).data[3])
  }, renderedImage.toString('base64'))
  assert.deepEqual(edgeAlpha, [255, 255, 255, 255], 'Retina 扁选区贴图左右内容完整，不出现透明条')
  assert.deepEqual(issues, [])
  console.log('✓ 底部扁选区像素比例取整后，贴图左右边缘仍完全不透明')
  console.log('✓ 无头渲染验证：Retina 原尺寸、八方向缩放命中、中央拖动、连续滚动缩放、输入与选择器默认边框、复制按钮白底')
} finally { await browser.close() }
