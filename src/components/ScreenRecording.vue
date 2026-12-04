<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import type { AppLanguage, CaptureSelection, RecordingApi } from '../../shared/types'
import { translate, type MessageKey } from '../../shared/i18n'
import { pixelRect } from '../utils/capture'

const api = window.recordingApi
const panel = ref<HTMLElement | null>(null)
let layoutObserver: ResizeObserver | undefined
const language = ref<AppLanguage>('zh-CN')
const displays = ref<Awaited<ReturnType<RecordingApi['state']>>['displays']>([])
const displayId = ref(0)
const region = ref<CaptureSelection | null>(null)
const destination = ref<string | null>(null)
const saved = ref<string | null>(null)
const error = ref<string | null>(null)
const phase = ref<'idle' | 'preparing' | 'recording' | 'saving'>('idle')
const choosing = ref(false)
// 每次新录制默认静音，只有勾选后才请求音频。
const includeAudio = ref(false)
const audioSource = ref<'microphone' | 'system' | 'both'>('microphone')
const audioFailed = ref(false)
let recorder: MediaRecorder | null = null
let stream: MediaStream | null = null
let audioStream: MediaStream | null = null
let audioMixer: AudioContext | null = null
let mixedTrack: MediaStreamTrack | null = null
let releaseCrop: (() => void) | null = null
let stopRequested = false
let unsubscribe: (() => void) | undefined

const t = (key: MessageKey): string => translate(language.value, key)

function showError(reason: unknown): void {
  error.value = reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : t('录屏失败，请检查屏幕录制权限后重试。')
}

async function selectDisplay(event: Event): Promise<void> {
  choosing.value = true
  try {
    const id = Number((event.target as HTMLSelectElement).value)
    await api.select(id)
    displayId.value = id
    region.value = null
  } catch (reason) { showError(reason) }
  finally { choosing.value = false }
}

async function chooseRegion(): Promise<void> {
  choosing.value = true
  try {
    const selection = await api.pickRegion()
    if (selection !== null) region.value = selection
  } catch (reason) { showError(reason) }
  finally { choosing.value = false }
}

async function chooseDestination(): Promise<void> {
  choosing.value = true
  try {
    const path = await api.destination()
    if (path !== null) destination.value = path
  } catch (reason) { showError(reason) }
  finally { choosing.value = false }
}

function stop(): void {
  stopRequested = true
  if (recorder !== null && recorder.state !== 'inactive') recorder.stop()
}

function releaseStream(): void {
  releaseCrop?.()
  releaseCrop = null
  stream?.getTracks().forEach(track => track.stop())
  stream = null
  audioStream?.getTracks().forEach(track => track.stop())
  audioStream = null
  mixedTrack?.stop()
  mixedTrack = null
  if (audioMixer !== null) {
    void audioMixer.close().catch(console.error)
    audioMixer = null
  }
}

// 每秒产出一个视频块，按顺序写入磁盘，停止时等待最后一块写完。
function record(media: MediaStream, mimeType: string): void {
  const video = new MediaRecorder(media, { mimeType, videoBitsPerSecond: 6_000_000 })
  recorder = video
  let writes = Promise.resolve()
  let pendingBytes = 0
  let failure: unknown = null
  video.ondataavailable = ({ data }) => {
    if (data.size === 0 || failure !== null) return
    pendingBytes += data.size
    if (pendingBytes > 128 * 1024 * 1024) {
      failure = new Error('磁盘写入速度不足，录屏已停止。')
      stop()
      return
    }
    writes = writes.then(async () => {
      if (failure === null) await api.chunk(new Uint8Array(await data.arrayBuffer()))
    }).catch(reason => { failure = reason; stop() }).finally(() => { pendingBytes -= data.size })
  }
  video.onerror = () => { failure = new Error(t('录屏失败，请检查屏幕录制权限后重试。')); stop() }
  video.onstop = async () => {
    phase.value = 'saving'
    releaseStream()
    try {
      await writes
      if (failure !== null) throw failure
      saved.value = await api.finish()
      includeAudio.value = false
    } catch (reason) {
      showError(reason)
      const partial = await api.abort().catch(() => null)
      if (partial !== null) error.value = `${error.value}\n临时录像保留在 ${partial}`
    } finally {
      recorder = null
      phase.value = 'idle'
    }
  }
  video.start(1000)
  phase.value = 'recording'
}

// 使用视频帧的实际像素映射选区，兼容 Retina 和不同缩放设置。
async function cropStream(source: MediaStream, selection: CaptureSelection): Promise<MediaStream> {
  const video = document.createElement('video')
  video.muted = true
  video.srcObject = source
  let frameId: number | undefined
  let track: CanvasCaptureMediaStreamTrack | undefined
  releaseCrop = () => {
    if (frameId !== undefined) video.cancelVideoFrameCallback(frameId)
    video.pause()
    video.srcObject = null
    track?.stop()
  }
  await video.play()
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { alpha: false })!
  const initial = pixelRect(selection, video.videoWidth, video.videoHeight)
  canvas.width = initial.width
  canvas.height = initial.height
  const output = canvas.captureStream(0)
  track = output.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack
  const draw = (): void => {
    const { x, y, width, height } = pixelRect(selection, video.videoWidth, video.videoHeight)
    context.drawImage(video, x, y, width, height, 0, 0, canvas.width, canvas.height)
    track?.requestFrame()
    frameId = video.requestVideoFrameCallback(draw)
  }
  frameId = video.requestVideoFrameCallback(draw)
  return output
}

// 同时录制时将两个来源混成一条音轨，并降低各自增益避免叠加削波。
function mixAudio(context: AudioContext, tracks: MediaStreamTrack[]): MediaStreamTrack {
  const output = context.createMediaStreamDestination()
  for (const track of tracks) {
    const gain = context.createGain()
    gain.gain.value = 0.5
    context.createMediaStreamSource(new MediaStream([track])).connect(gain).connect(output)
  }
  return output.stream.getAudioTracks()[0]
}

async function start(): Promise<void> {
  const selection = region.value
  if (phase.value !== 'idle' || choosing.value || destination.value === null || selection === null) return
  error.value = null
  saved.value = null
  audioFailed.value = false
  // H.264 与 AAC 直接封装为 MP4，分段写入时无需二次转码。
  const mimeType = includeAudio.value ? 'video/mp4;codecs=avc1,mp4a.40.2' : 'video/mp4;codecs=avc1'
  if (!MediaRecorder.isTypeSupported(mimeType)) {
    error.value = t('当前环境无法编码 MP4 录像。')
    return
  }
  phase.value = 'preparing'
  stopRequested = false
  const systemAudio = includeAudio.value && audioSource.value !== 'microphone'
  const microphone = includeAudio.value && audioSource.value !== 'system'
  try {
    // 必须在点击或快捷键提供的用户手势内请求屏幕，勾选系统声音时一并请求。
    if (systemAudio && microphone) {
      audioMixer = new AudioContext()
      void audioMixer.resume().catch(console.error)
    }
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30, max: 30 } }, audio: systemAudio })
    const sourceTrack = stream.getVideoTracks()[0]
    sourceTrack.addEventListener('ended', stop, { once: true })
    const cropped = stopRequested || sourceTrack.readyState === 'ended' ? null : await cropStream(stream, selection)
    if (cropped !== null && !stopRequested && (systemAudio || microphone)) {
      const tracks: MediaStreamTrack[] = []
      if (systemAudio) {
        const track = stream.getAudioTracks().find(item => item.readyState === 'live')
        if (track === undefined) {
          audioFailed.value = true
          throw new Error(t('无法录制系统声音，请检查系统录音权限或切换音源。'))
        }
        tracks.push(track)
      }
      if (microphone) {
        try {
          if (await api.requestMicrophone() && !stopRequested) {
            audioStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false })
          }
        } catch { /* 在下方统一显示麦克风不可用。 */ }
        const track = audioStream?.getAudioTracks().find(item => item.readyState === 'live')
        if (track !== undefined) tracks.push(track)
        else if (!stopRequested) {
          audioFailed.value = true
          throw new Error(t('无法录制麦克风，请检查麦克风权限或取消勾选录制音频。'))
        }
      }
      if (!stopRequested) {
        if (tracks.some(track => track.readyState !== 'live')) {
          audioFailed.value = true
          throw new Error(t('录制音源已断开，请重试。'))
        }
        for (const track of tracks) track.addEventListener('ended', stop, { once: true })
        if (audioMixer !== null) {
          if (audioMixer.state !== 'running') {
            audioFailed.value = true
            throw new Error(t('录制音源已断开，请重试。'))
          }
          mixedTrack = mixAudio(audioMixer, tracks)
        }
        cropped.addTrack(mixedTrack ?? tracks[0])
      }
    }
    if (stopRequested || cropped === null) {
      releaseStream()
      await api.abort()
      phase.value = 'idle'
      return
    }
    record(cropped, mimeType)
  } catch (reason) {
    releaseStream()
    await api.abort().catch(() => {})
    recorder = null
    if (!stopRequested && audioFailed.value) showError(reason)
    else if (!stopRequested) {
      const state = await api.state().catch(() => null)
      if (state !== null) destination.value = state.directory
      error.value = destination.value === null ? t('录屏保存文件夹不可用，请重新选择。') : t('录屏失败，请检查屏幕录制权限后重试。')
    }
    phase.value = 'idle'
  }
}

onMounted(async () => {
  window.addEventListener('shitie:recording-start', start)
  unsubscribe = api.onStop(stop)
  try {
    const state = await api.state()
    language.value = state.language
    displays.value = state.displays
    displayId.value = state.displayId
    destination.value = state.directory
  } catch (reason) { showError(reason) }
  await nextTick()
  if (panel.value === null) return
  // 监听内容本身，避免调整窗口后再次把视口高度当作内容高度。
  let lastHeight = 0
  const fit = () => {
    if (panel.value === null) return
    const height = Math.ceil(panel.value.getBoundingClientRect().height)
    if (height === lastHeight) return
    lastHeight = height
    void api.resize(height).catch(console.error)
  }
  layoutObserver = new ResizeObserver(fit)
  layoutObserver.observe(panel.value)
  fit()
})
onBeforeUnmount(() => {
  layoutObserver?.disconnect()
  window.removeEventListener('shitie:recording-start', start)
  unsubscribe?.()
  releaseStream()
})
</script>

<template>
  <main class="recording-viewport">
    <div ref="panel" class="recording-panel">
      <h1>{{ t('屏幕录制') }}</h1>
      <p>{{ t('录制选区并保存为 MP4。') }}</p>
      <label>
        {{ t('选择屏幕') }}
        <select :value="displayId" :disabled="phase !== 'idle' || choosing" @change="selectDisplay">
          <option v-for="(display, index) in displays" :key="display.id" :value="display.id">
            {{ display.label || index + 1 }} · {{ display.width }} × {{ display.height }}
          </option>
        </select>
      </label>
      <div class="recording-options">
        <div class="recording-option-column">
          <button :disabled="phase !== 'idle' || choosing || displays.length === 0" @click="chooseRegion">
            {{ t(region === null ? '框选录制区域' : '重新框选录制区域') }}
          </button>
          <button :disabled="phase !== 'idle' || choosing" @click="chooseDestination">{{ t(destination === null ? '选择保存文件夹' : '更换保存文件夹') }}</button>
        </div>
        <div class="recording-option-column">
          <label><input v-model="includeAudio" type="checkbox" :disabled="phase !== 'idle' || choosing" />{{ t('录制音频') }}</label>
          <label v-if="includeAudio">
            {{ t('音源') }}
            <select v-model="audioSource" :disabled="phase !== 'idle' || choosing">
              <option value="microphone">{{ t('麦克风') }}</option>
              <option value="system">{{ t('系统声音') }}</option>
              <option value="both">{{ t('麦克风和系统声音') }}</option>
            </select>
          </label>
        </div>
      </div>
      <p v-if="region" class="recording-path" role="status">{{ t('已选择录制区域') }}</p>
      <p v-if="destination" class="recording-path">{{ destination }}</p>
      <p v-if="saved" class="recording-path" role="status">{{ t('录屏已保存') }}<br />{{ saved }}</p>
      <div class="recording-actions">
        <button v-if="phase === 'idle'" class="recording-primary" :disabled="destination === null || region === null || choosing" @click="start">{{ t('开始录屏') }}</button>
        <button v-else-if="phase !== 'saving'" class="recording-primary" @click="stop">{{ t('停止录屏') }}</button>
        <span v-if="phase === 'preparing'" role="status">{{ t('正在准备录屏…') }}</span>
        <span v-if="phase === 'recording'" role="status">{{ t('正在录屏') }}</span>
        <span v-if="phase === 'saving'" role="status">{{ t('正在保存录屏…') }}</span>
      </div>
      <template v-if="error">
        <p class="recording-error" role="alert">{{ error }}</p>
        <button v-if="!audioFailed && error !== t('当前环境无法编码 MP4 录像。')" @click="api.permissions().catch(showError)">{{ t('打开屏幕录制权限') }}</button>
      </template>
    </div>
  </main>
</template>

<style scoped>
.recording-viewport { max-height: 100vh; overflow: auto; }
.recording-panel { display: grid; align-content: start; gap: 12px; padding: 20px; box-sizing: border-box; color: #30343b; }
.recording-panel h1, .recording-panel p { margin: 0; }
.recording-panel h1 { font-size: 20px; }
.recording-panel label, .recording-actions { display: flex; align-items: center; gap: 8px; }
/* 音频设置与左侧两个录屏操作并排，路径独占整行。 */
.recording-options { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); gap: 12px; }
.recording-option-column { display: grid; align-content: start; gap: 12px; }
.recording-option-column label { min-height: 30px; }
.recording-option-column select { min-width: 0; }
.recording-panel button, .recording-panel select { justify-self: start; padding: 5px 10px; border: 1px solid #cfd4dc; border-radius: 5px; background: #fff; color: #30343b; font: inherit; }
.recording-panel .recording-primary { background: #2360cc; border-color: #2360cc; color: #fff; }
.recording-panel button:disabled { opacity: .5; }
.recording-path, .recording-error { overflow-wrap: anywhere; white-space: pre-wrap; font-size: 12px; }
.recording-error { color: #a42121; }
</style>
