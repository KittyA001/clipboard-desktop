<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { AppLanguage, ImageOutputFormat } from '../../shared/types'
import { translate, translateError, type MessageKey } from '../../shared/i18n'
import { validateImageDimensions } from '../../shared/image-processing'
import { decodeProcessingImage, processImage } from '../utils/image-processing'
import AppIcon from './AppIcon.vue'

// 所有预览和编码均在本地完成，原始历史和导入文件保持独立。
const props = defineProps<{ language: AppLanguage; source: { url: string; name: string } | null }>()
const emit = defineEmits<{ close: []; saved: [] }>()
const api = window.clipboardApi
const picker = ref<HTMLInputElement | null>(null)
const closeButton = ref<HTMLButtonElement | null>(null)
const sourceName = ref('')
const original = ref<{ url: string; width: number; height: number; byteSize: number } | null>(null)
const result = ref<{ blob: Blob; url: string; width: number; height: number; format: ImageOutputFormat; quality: number } | null>(null)
const width = ref('')
const height = ref('')
const locked = ref(true)
const format = ref<ImageOutputFormat>('png')
const quality = ref(80)
const view = ref<'original' | 'result'>('result')
const loading = ref(false)
const processing = ref(false)
const exporting = ref(false)
const failure = ref<string | null>(null)
const status = ref<string | null>(null)
let bitmap: ImageBitmap | null = null
let sourceFormat: ImageOutputFormat = 'png'
let renderRevision = 0
let loadRevision = 0
let timer: ReturnType<typeof setTimeout> | null = null
const sourceRevision = ref(0)
const returnFocus = document.activeElement
const t = (key: MessageKey): string => translate(props.language, key)

// 允许输入过程暂时为空，但只对完整且有效的尺寸进行编码和导出。
const parametersError = computed(() => {
  if (original.value === null) return null
  try { validateImageDimensions(Number(width.value), Number(height.value)); return null }
  catch (reason) { return translateError(props.language, (reason as Error).message) }
})
const canExport = computed(() => original.value !== null && result.value !== null && !loading.value && !processing.value && !exporting.value && parametersError.value === null &&
  result.value.width === Number(width.value) && result.value.height === Number(height.value) && result.value.format === format.value && result.value.quality === quality.value)
const sizeChange = computed(() => {
  if (result.value === null || original.value === null) return ''
  const change = (1 - result.value.blob.size / original.value.byteSize) * 100
  return translate(props.language, change >= 0 ? '减少 {percent}%' : '增加 {percent}%', { percent: Math.abs(change).toFixed(1) })
})
const previewUrl = computed(() => view.value === 'original' ? original.value?.url : result.value?.url)

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}
function showFailure(reason: unknown): void {
  const message = reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : '图片处理失败，请减小尺寸后重试。'
  failure.value = translateError(props.language, message)
}
function close(): void { if (!exporting.value) emit('close') }

// 键盘焦点限定在当前弹框内，避免 Tab 进入背后的历史列表。
function onKeydown(event: KeyboardEvent): void {
  event.stopPropagation()
  if (event.isComposing) return
  if (event.key === 'Escape') { event.preventDefault(); close(); return }
  if (event.key !== 'Tab') return
  const controls = Array.from((event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled)')).filter(element => element.getClientRects().length > 0)
  if (controls.length === 0) { event.preventDefault(); return }
  const index = controls.indexOf(document.activeElement as HTMLElement)
  if (event.shiftKey ? index <= 0 : index === controls.length - 1 || index === -1) {
    event.preventDefault()
    controls[event.shiftKey ? controls.length - 1 : 0].focus()
  }
}

// 更换图片时丢弃旧的读取和编码结果，关闭位图并回收预览地址。
async function loadImage(read: () => Promise<Blob>, name: string): Promise<void> {
  if (exporting.value) return
  const request = ++loadRevision
  renderRevision++
  if (timer !== null) clearTimeout(timer)
  loading.value = true; processing.value = false; failure.value = null; status.value = null
  try {
    const blob = await read()
    if (request !== loadRevision) return
    const image = await decodeProcessingImage(blob)
    if (request !== loadRevision) { image.close(); return }
    bitmap?.close()
    if (original.value !== null) URL.revokeObjectURL(original.value.url)
    if (result.value !== null) URL.revokeObjectURL(result.value.url)
    bitmap = image
    original.value = { url: URL.createObjectURL(blob), width: image.width, height: image.height, byteSize: blob.size }
    sourceName.value = name
    result.value = null
    sourceFormat = blob.type === 'image/jpeg' ? 'jpeg' : 'png'
    width.value = String(image.width); height.value = String(image.height)
    format.value = sourceFormat; quality.value = 80; locked.value = true; view.value = 'result'
    sourceRevision.value++
  } catch (reason) { if (request === loadRevision) showFailure(reason) }
  finally { if (request === loadRevision) loading.value = false }
}
function importFile(event: Event): void {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (file !== undefined) void loadImage(async () => file, file.name)
  input.value = ''
}
function dropImage(event: DragEvent): void {
  const file = event.dataTransfer?.files[0]
  if (!loading.value && file !== undefined) void loadImage(async () => file, file.name)
}

// 两个尺寸输入共用原图比例，不通过互相监听累积取整误差。
function changeDimension(key: 'width' | 'height', event: Event): void {
  const value = (event.target as HTMLInputElement).value
  if (key === 'width') width.value = value
  else height.value = value
  if (!locked.value || original.value === null || !Number.isInteger(Number(value)) || Number(value) < 1) return
  if (key === 'width') height.value = String(Math.max(1, Math.round(Number(value) * original.value.height / original.value.width)))
  else width.value = String(Math.max(1, Math.round(Number(value) * original.value.width / original.value.height)))
}
function toggleRatio(): void {
  locked.value = !locked.value
  if (locked.value && original.value !== null && Number(width.value) > 0) height.value = String(Math.max(1, Math.round(Number(width.value) * original.value.height / original.value.width)))
}
function scaleTo(scale: number): void {
  if (original.value === null) return
  width.value = String(Math.max(1, Math.round(original.value.width * scale)))
  height.value = String(Math.max(1, Math.round(original.value.height * scale)))
}
function reset(): void { scaleTo(1); quality.value = 80; format.value = sourceFormat; locked.value = true }

// 连续拖动质量或输入尺寸时合并编码，迟到的结果不能覆盖最后一次设置。
function scheduleRender(): void {
  const request = ++renderRevision
  if (timer !== null) clearTimeout(timer)
  processing.value = false; status.value = null
  if (bitmap === null || loading.value || parametersError.value !== null) return
  failure.value = null; processing.value = true
  timer = setTimeout(() => { void render(request) }, 180)
}
async function render(request: number): Promise<void> {
  if (bitmap === null || request !== renderRevision) return
  const settings = { width: Number(width.value), height: Number(height.value), format: format.value, quality: quality.value }
  try {
    const blob = await processImage(bitmap, settings.width, settings.height, settings.format, settings.quality)
    if (request !== renderRevision) return
    if (result.value !== null) URL.revokeObjectURL(result.value.url)
    result.value = { blob, url: URL.createObjectURL(blob), ...settings }
  } catch (reason) { if (request === renderRevision) showFailure(reason) }
  finally { if (request === renderRevision) processing.value = false }
}
watch([width, height, format, quality, sourceRevision], scheduleRender)

// 复制解码后的处理结果，保证粘贴画面与有损压缩预览一致；PNG 保留透明度。
async function output(action: 'save' | 'copy'): Promise<void> {
  if (!canExport.value || result.value === null) return
  const current = result.value
  exporting.value = true; failure.value = null; status.value = null
  try {
    let blob = current.blob
    let outputFormat = current.format
    if (action === 'copy' && current.format !== 'png') {
      const image = await decodeProcessingImage(blob)
      try { blob = await processImage(image, current.width, current.height, 'png', 100) }
      finally { image.close() }
      outputFormat = 'png'
    }
    const request = { data: new Uint8Array(await blob.arrayBuffer()), format: outputFormat, name: sourceName.value.slice(0, 160) }
    if (action === 'copy') { await api.copyProcessedImage(request); status.value = t('已复制处理后的图片') }
    // 文件写入成功后交给主界面关闭弹框并提示，取消或失败仍留在当前编辑。
    else if (await api.saveProcessedImage(request)) emit('saved')
  } catch (reason) { showFailure(reason) }
  finally { exporting.value = false }
}

onMounted(async () => {
  await nextTick()
  closeButton.value?.focus({ preventScroll: true })
  if (props.source !== null) {
    const source = props.source
    await loadImage(async () => {
      const response = await fetch(source.url)
      if (!response.ok) throw new Error('原图无法读取，请重新选择图片。')
      return response.blob()
    }, source.name)
  }
})
onBeforeUnmount(() => {
  loadRevision++; renderRevision++
  if (timer !== null) clearTimeout(timer)
  bitmap?.close()
  if (original.value !== null) URL.revokeObjectURL(original.value.url)
  if (result.value !== null) URL.revokeObjectURL(result.value.url)
  if (returnFocus instanceof HTMLElement && returnFocus.isConnected) returnFocus.focus({ preventScroll: true })
})
</script>

<template>
  <div class="modal-overlay" @click.self="close" @keydown="onKeydown" @dragover.prevent @drop.prevent="dropImage">
    <section class="image-tools-modal" role="dialog" aria-modal="true" aria-labelledby="image-tools-title">
      <header class="modal-header"><h2 id="image-tools-title">{{ t('图片压缩与尺寸') }}</h2><button ref="closeButton" class="icon-button" :aria-label="t('关闭')" :disabled="exporting" @click="close"><AppIcon name="close" /></button></header>
      <input ref="picker" class="image-file-picker" type="file" accept="image/png,image/jpeg,.png,.jpg,.jpeg" :aria-label="t('导入图片')" @change="importFile" />
      <div v-if="original === null" class="image-tools-empty"><AppIcon name="image" :size="46" /><p>{{ t('选择图片开始处理') }}</p><span>{{ t('支持 PNG、JPEG，可拖入图片') }}</span><button class="primary-button" :disabled="loading" @click="picker?.click()">{{ loading ? t('正在读取图片…') : t('导入图片') }}</button></div>
      <div v-else class="image-tools-body">
        <div class="image-tools-preview-column">
          <div class="image-tools-preview-heading"><div role="group" :aria-label="t('图片预览模式')"><button :class="{ active: view === 'original' }" :aria-pressed="view === 'original'" @click="view = 'original'">{{ t('原图') }}</button><button :class="{ active: view === 'result' }" :aria-pressed="view === 'result'" @click="view = 'result'">{{ t('处理后') }}</button></div><button class="text-button" :disabled="loading || exporting" @click="picker?.click()">{{ t('更换图片') }}</button></div>
          <div class="image-tools-preview"><img v-if="previewUrl !== undefined" :src="previewUrl" :alt="view === 'original' ? t('原图') : t('处理后')" /><span v-if="processing || loading" class="image-tools-processing" role="status">{{ loading ? t('正在读取图片…') : t('正在处理图片…') }}</span></div>
          <p class="image-tools-name" :title="sourceName">{{ sourceName }}</p>
          <div class="image-tools-stats"><div><span>{{ t('原图') }}</span><strong>{{ original.width }} × {{ original.height }}</strong><span>{{ formatBytes(original.byteSize) }}</span></div><div><span>{{ t('处理后') }}</span><strong>{{ result === null ? '—' : `${result.width} × ${result.height}` }}</strong><span>{{ result === null ? '—' : formatBytes(result.blob.size) }}</span></div><b v-if="result !== null" :class="{ increased: result.blob.size > original.byteSize }">{{ sizeChange }}</b></div>
        </div>
        <fieldset class="image-tools-controls" :disabled="loading || exporting">
          <div class="image-tools-control-heading"><h3>{{ t('调整尺寸') }}</h3><button class="text-button" @click="reset">{{ t('重置') }}</button></div>
          <div class="image-tools-dimensions"><label>{{ t('宽度') }}<span><input :value="width" type="number" min="1" max="16384" step="1" :aria-label="t('宽度')" @input="changeDimension('width', $event)" /><i>px</i></span></label><button class="image-tools-ratio" :class="{ active: locked }" :aria-label="t('锁定宽高比')" :aria-pressed="locked" :title="t('锁定宽高比')" @click="toggleRatio"><AppIcon name="link" :size="17" /></button><label>{{ t('高度') }}<span><input :value="height" type="number" min="1" max="16384" step="1" :aria-label="t('高度')" @input="changeDimension('height', $event)" /><i>px</i></span></label></div>
          <div class="image-tools-scales"><button v-for="scale in [.25, .5, .75, 1]" :key="scale" @click="scaleTo(scale)">{{ scale * 100 }}%</button></div>
          <label class="image-tools-format">{{ t('输出格式') }}<select v-model="format"><option value="png">PNG</option><option value="jpeg">JPEG</option></select></label>
          <label class="image-tools-quality"><span>{{ t('压缩质量') }}<strong>{{ format === 'jpeg' ? `${quality}%` : t('无损') }}</strong></span><input v-model.number="quality" type="range" min="10" max="100" step="1" :disabled="format !== 'jpeg'" :aria-label="t('压缩质量')" /></label>
          <p class="image-tools-hint">{{ format === 'png' ? t('PNG 保留透明度；缩小尺寸可进一步减小体积。') : t('质量越低体积越小；透明区域将使用白色背景。') }}</p>
          <p v-if="parametersError !== null" class="image-tools-error" role="alert">{{ parametersError }}</p>
        </fieldset>
      </div>
      <p v-if="failure !== null" class="image-tools-error" role="alert">{{ failure }}</p>
      <footer class="image-tools-footer"><span v-if="status !== null" role="status">{{ status }}</span><span v-else>{{ t('本地处理，原图保留') }}</span><div><button class="secondary-button" :disabled="!canExport" @click="output('copy')"><AppIcon name="copy" :size="16" />{{ t('复制图片') }}</button><button class="primary-button" :disabled="!canExport" @click="output('save')"><AppIcon name="save" :size="16" />{{ t('另存为…') }}</button></div></footer>
    </section>
  </div>
</template>

<style scoped>
.image-tools-modal{width:780px;max-width:calc(100vw - 48px);max-height:calc(100vh - 48px);display:flex;flex-direction:column;padding:20px;background:#fff;border:1px solid #e3e5e8;border-radius:12px;box-shadow:0 16px 48px #0002;overflow:auto}
.image-tools-modal .modal-header{margin-bottom:16px}.image-tools-modal .modal-header h2{font-size:17px}.image-file-picker{display:none}
.image-tools-empty{min-height:310px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;border:1px dashed #ddd;border-radius:7px;color:#8a8f97}.image-tools-empty p{font-size:15px;color:#59616d}.image-tools-empty span{font-size:12px}
.image-tools-body{display:grid;grid-template-columns:minmax(0,1fr) 265px;gap:22px}.image-tools-preview-column{min-width:0}.image-tools-preview-heading{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px}.image-tools-preview-heading [role=group]{display:flex;gap:3px;padding:3px;background:#f2f3f5;border-radius:6px}.image-tools-preview-heading button{font-size:12px;padding:5px 9px;background:transparent;border-radius:4px;color:#858a92}.image-tools-preview-heading button.active{background:#fff;color:#535b68;box-shadow:0 1px 3px #0001}
.image-tools-preview{position:relative;height:250px;display:flex;align-items:center;justify-content:center;border:1px solid #e5e5e5;border-radius:6px;overflow:hidden;background:repeating-conic-gradient(#f0f0f0 0 25%,#fff 0 50%) 0 0/16px 16px}.image-tools-preview img{display:block;max-width:100%;max-height:100%;object-fit:contain}.image-tools-processing{position:absolute;bottom:8px;padding:5px 9px;border-radius:4px;background:#fffE;color:#777;font-size:12px;box-shadow:0 1px 4px #0001}
.image-tools-name{margin-top:8px;color:#8b9098;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.image-tools-stats{display:flex;align-items:center;gap:20px;margin-top:12px;font-size:11px;color:#90959e}.image-tools-stats>div{display:flex;flex-direction:column;gap:4px}.image-tools-stats strong{font-weight:500;font-size:12px;color:#59616d}.image-tools-stats b{margin-left:auto;color:var(--color-accent);font-size:12px;font-weight:500}.image-tools-stats b.increased{color:#90959e}
.image-tools-controls{border:0;padding:0;margin:0;min-width:0;display:flex;flex-direction:column;gap:18px}.image-tools-control-heading{display:flex;align-items:center;justify-content:space-between;height:33px}.image-tools-control-heading h3{font-size:13px;font-weight:600}.image-tools-controls .text-button{font-size:12px;color:#8c929b;background:transparent}.image-tools-dimensions{display:flex;align-items:flex-end;gap:8px}.image-tools-dimensions label{display:flex;flex-direction:column;gap:8px;flex:1;min-width:0;color:#737b87;font-size:12px}.image-tools-dimensions label>span{position:relative}.image-tools-dimensions input{width:100%;height:34px;padding:6px 23px 6px 8px;border:1px solid #dedfe2;border-radius:5px;background:#fff;color:#505864;appearance:textfield}.image-tools-dimensions input::-webkit-inner-spin-button{appearance:none}.image-tools-dimensions i{position:absolute;right:8px;top:9px;font-size:11px;font-style:normal;color:#a0a5ad;pointer-events:none}.image-tools-ratio{width:28px;height:34px;padding:0;display:flex;align-items:center;justify-content:center;border:1px solid #dedfe2;border-radius:5px;background:#fff;color:#a0a5ad}.image-tools-ratio.active{color:var(--color-accent);background:var(--color-accent-muted)}
.image-tools-scales{display:flex;gap:7px}.image-tools-scales button{flex:1;padding:5px 0;border:1px solid #e4e5e7;border-radius:4px;background:#fff;color:#7d8590;font-size:11px}.image-tools-scales button:hover{background:#f5f5f5}.image-tools-format{display:flex;align-items:center;justify-content:space-between;color:#737b87;font-size:12px}.image-tools-format select{width:122px;height:32px;border:1px solid #dedfe2;border-radius:5px;padding:4px 8px;color:#505864;background:#fff}.image-tools-quality>span{display:flex;justify-content:space-between;color:#737b87;font-size:12px}.image-tools-quality strong{font-weight:400}.image-tools-quality input{width:100%;margin:13px 0 0;accent-color:var(--color-accent)}.image-tools-quality input:disabled{opacity:.4}.image-tools-hint{font-size:11px;line-height:1.7;color:#979ca5;min-height:38px}.image-tools-error{margin-top:10px;color:#b55f4d;font-size:12px;line-height:1.6;white-space:normal}
.image-tools-footer{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:20px;padding-top:15px;border-top:1px solid #eee;font-size:11px;color:#959ba5}.image-tools-footer>div{display:flex;gap:9px}.image-tools-footer button{display:flex;align-items:center;gap:6px;font-size:12px;padding:9px 14px}
</style>
