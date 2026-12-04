import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

// 用生成画面验证框选和实际视频像素，无须读取真实屏幕。
const root = fileURLToPath(new URL('../', import.meta.url))
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] })
try {
  const page = await browser.newPage({ viewport: { width: 320, height: 200 }, deviceScaleFactor: 2, bypassCSP: true })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('https://shitie.test/**', async route => {
    const path = new URL(route.request().url()).pathname
    const file = path === '/' ? 'index.html' : path.slice(1)
    const contentType = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html'
    await route.fulfill({ body: await readFile(join(root, 'out/renderer', file)), contentType })
  })
  await page.addInitScript(() => {
    window.chunks = []
    window.recordingHeight = 0
    window.microphoneRequests = 0
    window.audioTracks = []
    // 振荡器只接测试音轨，测试不读取真实麦克风或播放声音。
    function generatedAudio(frequency) {
      const context = new AudioContext()
      const output = context.createMediaStreamDestination()
      const tone = context.createOscillator()
      tone.frequency.value = frequency
      tone.connect(output)
      tone.start()
      window.audioTracks.push(output.stream.getAudioTracks()[0])
      return output.stream
    }
    navigator.mediaDevices.getUserMedia = async options => {
      if (!options.audio || options.video !== false) throw new Error('预期仅请求麦克风')
      return generatedAudio(440)
    }
    const directory = '/tmp/recordings'
    const path = directory + '/selection.mp4'
    window.recordingApi = {
      resize: async height => { window.recordingHeight = height },
      state: async () => ({ language: 'zh-CN', displayId: 1, directory: sessionStorage.getItem('recordingDirectory'), displays: [{ id: 1, label: '测试屏幕', width: 320, height: 200 }] }),
      destination: async () => {
        sessionStorage.setItem('recordingDirectory', directory)
        return directory
      },
      regionLanguage: async () => 'zh-CN',
      regionResult: async rect => { window.region = rect },
      pickRegion: async () => JSON.parse(sessionStorage.getItem('region')),
      requestMicrophone: async () => { window.microphoneRequests++; return true },
      chunk: async bytes => { window.chunks.push(bytes) },
      finish: async () => path,
      abort: async () => null,
      onStop: stop => { window.trayStop = stop; return () => {} }
    }
    navigator.mediaDevices.getDisplayMedia = async options => {
      window.audio = options.audio
      const canvas = document.createElement('canvas')
      canvas.width = 640
      canvas.height = 400
      const context = canvas.getContext('2d')
      let frame = 0
      setInterval(() => {
        context.fillStyle = '#f00'
        context.fillRect(0, 0, 640, 400)
        context.fillStyle = '#00f'
        context.fillRect(160, 80, 320, 240)
        context.fillStyle = '#fff'
        context.fillRect(frame++ % 240 + 180, 120, 20, 20)
      }, 33)
      const stream = canvas.captureStream(30)
      if (options.audio) stream.addTrack(generatedAudio(880).getAudioTracks()[0])
      return stream
    }
  })
  await page.goto('https://shitie.test/#recording-region')
  await page.getByText('拖动鼠标框选录制区域，按 Esc 取消').waitFor()
  await page.mouse.move(240, 160)
  await page.mouse.down()
  await page.mouse.move(80, 40, { steps: 4 })
  await page.mouse.up()
  const selection = await page.evaluate(() => window.region)
  assert.deepEqual(Object.values(selection).map(value => Math.round(value * 100)), [25, 20, 50, 60])
  await page.evaluate(() => sessionStorage.setItem('region', JSON.stringify(window.region)))
  await page.keyboard.press('Escape')
  assert.equal(await page.evaluate(() => window.region), null)

  await page.setViewportSize({ width: 480, height: 430 })
  await page.goto('https://shitie.test/#recording')
  await page.reload()
  await page.waitForFunction(() => window.recordingHeight > 0)
  const initialHeight = await page.evaluate(() => window.recordingHeight)
  await page.getByRole('button', { name: '选择保存文件夹' }).click()
  assert.equal(await page.getByRole('button', { name: '开始录屏' }).isDisabled(), true)
  await page.getByRole('button', { name: '框选录制区域' }).click()
  await page.evaluate(() => window.dispatchEvent(new Event('shitie:recording-start')))
  await page.waitForFunction(() => window.chunks.length > 0)
  await page.evaluate(() => window.trayStop())
  const resultNotice = page.getByRole('status').filter({ hasText: '录屏已保存' }).filter({ hasText: '/tmp/recordings/selection.mp4' })
  await resultNotice.waitFor()
  assert.equal(await page.getByText('录屏结束', { exact: true }).count(), 0)
  await page.waitForFunction(initial => window.recordingHeight > initial, initialHeight)
  const completedHeight = await page.evaluate(() => window.recordingHeight)
  await page.setViewportSize({ width: 480, height: completedHeight })
  const folderBounds = await page.getByText('/tmp/recordings', { exact: true }).boundingBox()
  const noticeBounds = await resultNotice.boundingBox()
  const startBounds = await page.getByRole('button', { name: '开始录屏' }).boundingBox()
  assert.ok(folderBounds.y + folderBounds.height < noticeBounds.y && noticeBounds.y + noticeBounds.height < startBounds.y)
  assert.ok(await page.locator('.recording-viewport').evaluate(panel => panel.scrollHeight === panel.clientHeight))
  const result = await page.evaluate(async () => {
    const blob = new Blob(window.chunks, { type: 'video/mp4' })
    const header = new TextDecoder().decode(await blob.arrayBuffer())
    const video = document.createElement('video')
    video.muted = true
    video.src = URL.createObjectURL(blob)
    await video.play()
    const canvas = document.createElement('canvas')
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    const context = canvas.getContext('2d')
    context.drawImage(video, 0, 0)
    const pixel = (x, y) => Array.from(context.getImageData(x, y, 1, 1).data)
    return { width: canvas.width, height: canvas.height, edges: [pixel(5, 5), pixel(canvas.width - 6, canvas.height - 6)], audio: window.audio, chunks: window.chunks.length, mp4: header.slice(4, 8) === 'ftyp', h264: header.includes('avc1'), aac: header.includes('mp4a') }
  })
  assert.equal(result.width, 320)
  assert.equal(result.height, 240)
  assert.ok(result.edges.every(([red, , blue]) => blue > 220 && red < 25), '录像只包含蓝色选区')
  assert.deepEqual([result.audio, result.mp4, result.h264, result.aac], [false, true, true, false])
  assert.ok(result.chunks >= 2)
  assert.equal(await page.getByRole('button', { name: '开始录屏' }).isEnabled(), true)
  await page.reload()
  await page.waitForFunction(completed => window.recordingHeight > 0 && window.recordingHeight < completed, completedHeight)
  await page.getByRole('button', { name: '更换保存文件夹' }).waitFor()
  await page.getByRole('button', { name: '框选录制区域' }).click()
  assert.equal(await page.getByRole('button', { name: '开始录屏' }).isEnabled(), true)
  const audioCheckbox = page.getByRole('checkbox', { name: '录制音频' })
  assert.equal(await audioCheckbox.isChecked(), false)
  assert.equal(await page.evaluate(() => window.microphoneRequests), 0)
  for (const [source, system, microphones] of [['microphone', false, 1], ['system', true, 1], ['both', true, 2]]) {
    await page.evaluate(() => { window.chunks = [] })
    await audioCheckbox.check()
    await page.getByRole('combobox', { name: '音源' }).selectOption(source)
    const regionButton = await page.getByRole('button', { name: '重新框选录制区域' }).boundingBox()
    const audioToggle = await audioCheckbox.boundingBox()
    const audioPicker = await page.getByRole('combobox', { name: '音源' }).boundingBox()
    assert.ok(audioToggle.x > regionButton.x + regionButton.width && audioPicker.x > regionButton.x + regionButton.width)
    assert.ok(audioToggle.y >= regionButton.y && audioToggle.y < regionButton.y + regionButton.height)
    await page.getByRole('button', { name: '开始录屏' }).click()
    await page.waitForFunction(() => window.chunks.length > 0)
    await page.evaluate(() => window.trayStop())
    await page.getByRole('status').filter({ hasText: '录屏已保存' }).waitFor()
    const audio = await page.evaluate(async () => ({
      aac: new TextDecoder().decode(await new Blob(window.chunks).arrayBuffer()).includes('mp4a'),
      system: window.audio,
      microphones: window.microphoneRequests,
      released: window.audioTracks.every(track => track.readyState === 'ended')
    }))
    assert.deepEqual(audio, { aac: true, system, microphones, released: true })
    assert.equal(await audioCheckbox.isChecked(), false)
  }
  assert.deepEqual(errors, [])
  console.log('框选、取消、Retina 裁切、静音和三种音源 MP4、音轨清理及结束提示验证通过')
} finally {
  await browser.close()
}
