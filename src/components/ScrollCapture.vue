<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import type { CaptureSelection, ScrollCaptureState } from '../../shared/types'
import { validateScrollCrop } from '../../shared/scroll-capture'
import { translate, translateError, type MessageKey, type MessageValues } from '../../shared/i18n'
import AppIcon from './AppIcon.vue'

// 范围框展示采集边界，原生事件层处理自动滚动与选区点击。
const api = window.clipboardApi
const outline = location.hash === '#scroll-outline'
const state = ref<ScrollCaptureState | null>(null)
const preview = ref<HTMLElement | null>(null)
const previewWidth = ref(800)
const failure = ref<string | null>(null)
const trim = reactive({ top: 0, bottom: 0, left: 0, right: 0 })
let observer: ResizeObserver | null = null
let unsubscribe: (() => void) | null = null
let revision = 0
const t = (key: MessageKey, values?: MessageValues): string => translate(state.value === null ? 'zh-CN' : state.value.language, key, values)
const message = computed(() => {
  if (state.value === null || state.value.phase === 'starting') return t('正在准备长截图…')
  return state.value.busy ? t('正在拼接…') : t('正在自动滚动，点击选区内任意位置结束')
})
const crop = computed<CaptureSelection | null>(() => {
  if (state.value === null) return null
  try {
    return validateScrollCrop({ x: trim.left, y: trim.top, width: state.value.width - trim.left - trim.right, height: state.value.height - trim.top - trim.bottom }, state.value.width, state.value.height)
  } catch { return null }
})
const scale = computed(() => crop.value === null ? 1 : Math.min(1, Math.max(1, previewWidth.value - 24) / crop.value.width))
const outlineStyle = computed(() => state.value === null ? {} : { left: `${state.value.selection.x}px`, top: `${state.value.selection.y}px`, width: `${state.value.selection.width}px`, height: `${state.value.selection.height}px` })
const cropFields = [{ field: 'top', label: '裁剪上方' }, { field: 'bottom', label: '裁剪下方' }, { field: 'left', label: '裁剪左侧' }, { field: 'right', label: '裁剪右侧' }] as const

function showError(reason: unknown): void {
  const message = reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : '操作失败，请重试。'
  failure.value = translateError(state.value === null ? 'zh-CN' : state.value.language, message)
}
async function refresh(): Promise<void> {
  const request = ++revision
  try {
    const result = await api.getScrollCaptureState()
    if (request !== revision) return
    state.value = result
    document.documentElement.lang = result.language
  } catch (reason) { if (request === revision) showError(reason) }
}

async function finish(): Promise<void> {
  failure.value = null
  try { await api.finishScrollCapture() } catch (reason) { showError(reason) }
}
async function cancel(): Promise<void> {
  try { await api.cancelScrollCapture() } catch (reason) { showError(reason) }
}
async function output(value: 'copy' | 'save'): Promise<void> {
  if (crop.value === null || state.value?.busy) return
  failure.value = null
  try { await api.outputScrollCapture(value, { ...crop.value }) } catch (reason) { showError(reason) }
}
function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') { event.preventDefault(); void cancel() }
}

watch(() => state.value?.phase, async phase => {
  if (phase !== 'preview') return
  await nextTick()
  if (preview.value !== null) {
    observer = new ResizeObserver(() => { if (preview.value !== null) previewWidth.value = preview.value.clientWidth })
    observer.observe(preview.value)
  }
})
onMounted(async () => {
  document.documentElement.classList.add('scroll-document')
  document.addEventListener('keydown', onKeydown)
  unsubscribe = api.onScrollCaptureChanged(() => { void refresh() })
  await refresh()
  await nextTick()
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  try { await api.scrollCaptureReady() } catch (reason) { showError(reason) }
})
onBeforeUnmount(() => { revision++; observer?.disconnect(); unsubscribe?.(); document.removeEventListener('keydown', onKeydown); document.documentElement.classList.remove('scroll-document') })
</script>

<template>
  <div v-if="outline" class="scroll-outline" :style="outlineStyle" aria-hidden="true"></div>
  <main v-else class="scroll-panel" :class="{ preview: state?.phase === 'preview' }" :aria-label="t('长截图')">
    <template v-if="state?.phase !== 'preview'">
      <header class="scroll-header drag-region"><strong><AppIcon name="scroll-capture" :size="17" />{{ t('长截图') }}</strong><div><button :disabled="state === null || state.phase !== 'capturing' || state.busy" @click="finish">{{ state?.busy ? t('正在拼接…') : t('完成') }}</button><button :aria-label="t('取消')" @click="cancel"><AppIcon name="close" :size="16" /></button></div></header>
      <p v-if="state !== null" class="scroll-dimensions">{{ state.width }} × {{ state.height }} px <span>{{ t('已拼接 {count} 帧', { count: state.frames }) }}</span><span v-if="state.escapeEnabled">Esc {{ t('取消') }}</span></p>
      <p class="scroll-message" :class="{ warning: state?.status === 'unmatched' || state?.status === 'reverse' || state?.status === 'limit' }" role="status">{{ failure !== null ? failure : state?.error !== null && state?.error !== undefined ? translateError(state.language, state.error) : message }}</p>
    </template>
    <template v-else>
      <header class="scroll-header drag-region"><strong><AppIcon name="scroll-capture" :size="18" />{{ t('长截图预览') }} <small>{{ state.width }} × {{ state.height }} px</small></strong><button :disabled="state.busy" :aria-label="t('关闭')" @click="cancel"><AppIcon name="close" :size="18" /></button></header>
      <div class="scroll-crop-controls"><label v-for="item in cropFields" :key="item.field">{{ t(item.label) }}<input v-model.number="trim[item.field]" type="number" min="0" :max="item.field === 'left' || item.field === 'right' ? state.width - 1 : state.height - 1" :disabled="state.busy" :aria-label="t(item.label)" /><span>px</span></label><button :disabled="state.busy" @click="Object.assign(trim, { top: 0, bottom: 0, left: 0, right: 0 })">{{ t('重置') }}</button></div>
      <p v-if="failure !== null || state.error !== null" class="scroll-preview-error" role="alert">{{ failure !== null ? failure : translateError(state.language, state.error!) }}</p>
      <div ref="preview" class="scroll-preview">
        <div v-if="crop !== null" class="scroll-cropped-image" :style="{ width: `${crop.width * scale}px`, height: `${crop.height * scale}px` }"><img :src="state.imageUrl!" crossorigin="anonymous" :style="{ width: `${state.width * scale}px`, height: `${state.height * scale}px`, left: `${-crop.x * scale}px`, top: `${-crop.y * scale}px` }" :alt="t('长截图预览')" draggable="false" @error="failure = t('截图图片无效。')" /></div>
        <p v-else class="scroll-preview-error">{{ t('长截图裁剪范围无效。') }}</p>
      </div>
      <footer><span>{{ crop === null ? '' : `${crop.width} × ${crop.height} px` }}</span><div><button :disabled="state.busy || crop === null" @click="output('copy')"><AppIcon name="copy" :size="16" />{{ t('复制图片') }}</button><button :disabled="state.busy || crop === null" @click="output('save')"><AppIcon name="save" :size="16" />{{ t('另存为…') }}</button></div></footer>
    </template>
  </main>
</template>

<style scoped>
:global(html.scroll-document),:global(.scroll-document body),:global(.scroll-document #app){background:transparent!important}
.scroll-outline{position:absolute;border:2px solid #4387ff;box-shadow:0 0 0 1px #fff8;pointer-events:none;box-sizing:border-box}
.scroll-panel{margin:5px;height:calc(100vh - 10px);padding:10px 12px;background:#fff;color:#444;border:1px solid #e5e5e5;border-radius:8px;box-shadow:0 2px 8px #0001;font:12px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;overflow:hidden}.scroll-panel.preview{display:flex;flex-direction:column;padding:0}
.scroll-header,.scroll-header strong,.scroll-header>div,footer,footer>div,footer button{display:flex;align-items:center}.scroll-header{justify-content:space-between;gap:8px;min-height:26px}.scroll-header strong{gap:6px;font-size:12px;font-weight:600}.scroll-header>div{gap:5px}.scroll-header small{font-size:11px;color:#888;font-weight:400;margin-left:8px}.scroll-header button{display:flex;align-items:center;justify-content:center}
.scroll-panel button{padding:4px 8px;background:#f2f2f2;color:#555;border:0;border-radius:4px;font:inherit;white-space:nowrap}.scroll-panel button:hover{background:#e9e9e9}.scroll-panel button:focus-visible{outline:none}.scroll-panel button:disabled{opacity:.4}.scroll-dimensions{display:flex;gap:12px;margin-top:5px;color:#888;font-size:11px;font-variant-numeric:tabular-nums}.scroll-message{margin-top:4px;font-size:11px;line-height:1.5;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#777}.scroll-message.warning{color:#aa713d}
.preview .scroll-header{padding:10px 14px;border-bottom:1px solid #eee;flex-shrink:0}.preview .scroll-header strong{font-size:14px}.scroll-crop-controls{display:flex;gap:10px;flex-wrap:wrap;padding:10px 14px;background:#fafafa;flex-shrink:0}.scroll-crop-controls label{display:flex;align-items:center;gap:5px;font-size:11px;color:#777}.scroll-crop-controls input{width:64px;min-width:0;border:1px solid #ddd;border-radius:4px;background:#fff;color:#444;padding:4px 5px;font:inherit}.scroll-crop-controls input:focus{outline:none;border-color:#ddd;box-shadow:none}
.scroll-preview{min-height:0;flex:1;overflow:auto;background:#eceeef;padding:12px;overscroll-behavior:contain}.scroll-preview::-webkit-scrollbar{width:4px;height:4px}.scroll-preview::-webkit-scrollbar-thumb{background:#dee0e1;border-radius:3px}.scroll-cropped-image{position:relative;overflow:hidden;margin:0 auto;background:#fff;box-shadow:0 2px 8px #0001}.scroll-cropped-image img{display:block;position:absolute;max-width:none;user-select:none}.scroll-preview-error{padding:8px 14px;color:#ae6355;font-size:12px;flex-shrink:0}
footer{justify-content:space-between;padding:10px 14px;gap:8px;flex-shrink:0;border-top:1px solid #eee}footer>span{color:#888;font-size:11px}footer>div{gap:8px}footer button{gap:5px}
</style>
