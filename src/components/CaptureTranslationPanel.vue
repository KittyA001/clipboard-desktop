<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { AppLanguage, CaptureSelection } from '../../shared/types'
import { translate, translateError, type MessageKey } from '../../shared/i18n'
import AppIcon from './AppIcon.vue'

// Vue 负责工具栏布局，原生视图负责系统翻译、语言选择及默认语言包下载窗口。
const props = defineProps<{ selection: CaptureSelection; language: AppLanguage; maxHeight: number }>()
const emit = defineEmits<{ close: []; resize: [height: number] }>()
const api = window.clipboardApi
const panel = ref<HTMLElement | null>(null)
const token = ref<string | null>(null)
const recognizing = ref(false)
const changed = ref(false)
const failure = ref<string | null>(null)
const desiredHeight = ref(200)
const height = computed(() => token.value === null ? 100 : Math.min(desiredHeight.value, props.maxHeight))
let revision = 0
let embedded = false
let disposed = false
let syncing = false
let observer: ResizeObserver | null = null
let timer: ReturnType<typeof setInterval> | null = null
const t = (key: MessageKey): string => translate(props.language, key)

function bounds(): CaptureSelection {
  const rectangle = panel.value!.getBoundingClientRect()
  return { x: rectangle.x, y: rectangle.y, width: rectangle.width, height: rectangle.height }
}
function showFailure(reason: unknown): void {
  const message = reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : '截图失败'
  failure.value = translateError(props.language, message)
}

// 关闭或修改选区立即释放原生视图，迟到的 OCR 和尺寸回调不能重新打开。
function clearTranslation(): void {
  revision++
  token.value = null
  embedded = false
  void api.closeCaptureTranslation().catch(() => {})
}
watch(() => [props.selection.x, props.selection.y, props.selection.width, props.selection.height], () => {
  clearTranslation()
  changed.value = true
  failure.value = null
}, { flush: 'sync' })

async function recognize(): Promise<void> {
  if (recognizing.value) return
  clearTranslation()
  const request = revision
  recognizing.value = true
  changed.value = false
  failure.value = null
  try {
    const result = await api.recognizeCaptureText({ ...props.selection })
    if (disposed || request !== revision) return
    token.value = result
    desiredHeight.value = 200
    await nextTick()
    if (disposed || request !== revision) return
    const size = await api.translateCaptureText(result, bounds())
    if (disposed || request !== revision) return
    embedded = true
    desiredHeight.value = size
    await nextTick()
    void syncLayout()
  } catch (reason) {
    if (!disposed && request === revision) { token.value = null; showFailure(reason) }
  } finally { recognizing.value = false }
}

// 只在面板打开时同步所需高度和原生关闭状态，不读取屏幕、选区或历史。
async function syncLayout(): Promise<void> {
  if (syncing || disposed || !embedded || token.value === null || panel.value === null) return
  const request = revision
  syncing = true
  try {
    const size = await api.layoutCaptureTranslation(token.value, bounds())
    if (disposed || request !== revision) return
    if (size === 0) { emit('close'); return }
    desiredHeight.value = size
  } catch (reason) {
    if (!disposed && request === revision) { clearTranslation(); showFailure(reason) }
  } finally { syncing = false }
}
// 高度变化先通知父工具栏计算展开方向，再更新原生位置，避免长译文短暂越界。
watch(height, async value => { emit('resize', value); await nextTick(); void syncLayout() }, { immediate: true, flush: 'sync' })

onMounted(() => {
  observer = new ResizeObserver(() => { if (panel.value !== null) emit('resize', panel.value.getBoundingClientRect().height) })
  observer.observe(panel.value!)
  timer = setInterval(() => { void syncLayout() }, 150)
  void recognize()
})
onBeforeUnmount(() => {
  disposed = true
  clearTranslation()
  observer?.disconnect()
  if (timer !== null) clearInterval(timer)
})
</script>

<template>
  <section ref="panel" class="capture-tool-options capture-translation-panel" :class="{ native: token !== null }" :style="{ height: `${height}px` }" :aria-label="t('翻译选区文字')" @pointerdown.stop @dblclick.stop @keydown.stop @keydown.esc.prevent="emit('close')">
    <template v-if="token === null">
      <header><span><AppIcon name="translate" :size="16" />{{ t('翻译选区文字') }}</span><div><button :disabled="recognizing" @click="recognize">{{ t('重新识别') }}</button><button :aria-label="t('关闭')" @click="emit('close')"><AppIcon name="close" :size="16" /></button></div></header>
      <p v-if="recognizing && !changed" class="capture-translation-status" role="status">{{ t('正在识别选区文字…') }}</p>
      <p v-else-if="failure !== null" class="capture-translation-error" role="alert">{{ failure }}</p>
      <p v-else-if="changed">{{ t('选区已改变，请重新识别。') }}</p>
    </template>
  </section>
</template>

<style scoped>
.capture-translation-panel{padding:0!important;border:0!important;background:#fff!important;color:#373737;cursor:default;font-size:12px;overflow:hidden;min-height:0}
.capture-translation-panel.native{background:transparent!important;box-shadow:none!important}
.capture-translation-panel header,.capture-translation-panel header>span,.capture-translation-panel header>div{display:flex;align-items:center;gap:6px}
.capture-translation-panel header{justify-content:space-between;padding:10px 12px 0}.capture-translation-panel header>span{font-weight:600}
.capture-translation-panel button{padding:4px 6px;border:0;border-radius:4px;background:transparent;color:#666;font-size:12px}.capture-translation-panel button:hover{background:#eee}.capture-translation-panel button:disabled{opacity:.4}
.capture-translation-panel p{margin:10px 12px;color:#777;line-height:1.6;white-space:normal}.capture-translation-panel .capture-translation-error{color:#a15e50}
</style>
