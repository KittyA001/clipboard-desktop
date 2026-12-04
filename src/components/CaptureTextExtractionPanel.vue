<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { AppLanguage, CaptureSelection } from '../../shared/types'
import { translate, translateError, type MessageKey } from '../../shared/i18n'
import AppIcon from './AppIcon.vue'

// 提取结果仅保留在当前面板，用户编辑后可主动复制。
const props = defineProps<{ selection: CaptureSelection; language: AppLanguage; maxHeight: number }>()
const emit = defineEmits<{ close: []; resize: [height: number] }>()
const api = window.clipboardApi
const panel = ref<HTMLElement | null>(null)
const editor = ref<HTMLTextAreaElement | null>(null)
const text = ref('')
const recognizing = ref(false)
const recognized = ref(false)
const changed = ref(false)
const failure = ref<string | null>(null)
const copying = ref(false)
const copied = ref(false)
const canCopy = computed(() => recognized.value && !recognizing.value && !copying.value && text.value.trim().length > 0)
let revision = 0
let observer: ResizeObserver | null = null
const t = (key: MessageKey): string => translate(props.language, key)

function showFailure(reason: unknown): void {
  const message = reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : '截图失败'
  failure.value = translateError(props.language, message)
}

// 选区变化立即使旧 OCR 失效，避免把原区域文字当作新区域结果复制。
watch(() => [props.selection.x, props.selection.y, props.selection.width, props.selection.height], () => {
  revision++
  text.value = ''
  recognized.value = false
  changed.value = true
  failure.value = null
}, { flush: 'sync' })
watch(text, () => { copied.value = false }, { flush: 'sync' })

async function recognize(): Promise<void> {
  if (recognizing.value) return
  const request = ++revision
  recognizing.value = true
  recognized.value = false
  changed.value = false
  failure.value = null
  text.value = ''
  try {
    const result = await api.extractCaptureText({ ...props.selection })
    if (request !== revision) return
    text.value = result
    recognized.value = true
    await nextTick()
    if (request === revision) editor.value?.focus({ preventScroll: true })
  } catch (reason) {
    if (request === revision) showFailure(reason)
  } finally { recognizing.value = false }
}

// 复制保留编辑后的原始换行和空白，只有此操作才写入历史。
async function copyText(): Promise<void> {
  if (!canCopy.value) return
  const value = text.value
  const request = revision
  copying.value = true
  failure.value = null
  try {
    await api.copyExtractedCaptureText(value)
    if (request === revision && value === text.value) copied.value = true
  } catch (reason) {
    if (request === revision) showFailure(reason)
  } finally { copying.value = false }
}

onMounted(() => {
  observer = new ResizeObserver(() => { if (panel.value !== null) emit('resize', panel.value.getBoundingClientRect().height) })
  observer.observe(panel.value!)
  void recognize()
})
onBeforeUnmount(() => { revision++; observer?.disconnect() })
</script>

<template>
  <section ref="panel" class="capture-tool-options capture-extraction-panel" :style="{ maxHeight: `${maxHeight}px` }" :aria-label="t('提取文字')" @pointerdown.stop @dblclick.stop @keydown.stop @keydown.esc.prevent="emit('close')">
    <header class="capture-extraction-header">
      <span><AppIcon name="text-extract" :size="16" />{{ t('提取文字') }}</span>
      <div><button :disabled="recognizing" @click="recognize">{{ t('重新识别') }}</button><button :aria-label="t('关闭')" :title="t('关闭')" @click="emit('close')"><AppIcon name="close" :size="16" /></button></div>
    </header>
    <p v-if="recognizing && !changed" class="capture-extraction-status" role="status">{{ t('正在识别选区文字…') }}</p>
    <p v-else-if="changed" class="capture-extraction-status">{{ t('选区已改变，请重新识别。') }}</p>
    <p v-if="failure !== null" class="capture-extraction-error" role="alert">{{ failure }}</p>
    <template v-if="recognized">
      <textarea ref="editor" v-model="text" class="capture-extraction-editor" rows="1" :aria-label="t('提取的文字')" maxlength="20000" spellcheck="false"></textarea>
      <footer class="capture-extraction-footer"><span>{{ t('可编辑后复制') }}</span><button :disabled="!canCopy" @click="copyText"><AppIcon :name="copied ? 'check' : 'copy'" :size="15" />{{ copied ? t('已复制') : t('复制文字') }}</button></footer>
    </template>
  </section>
</template>

<style scoped>
.capture-extraction-panel{display:flex;flex-direction:column;gap:10px;padding:12px!important;min-height:0;overflow:hidden;background:#fff!important;color:#373737;cursor:default;font-size:12px;user-select:text}
.capture-extraction-header,.capture-extraction-header>span,.capture-extraction-header>div,.capture-extraction-footer,.capture-extraction-footer>button{display:flex;align-items:center}
.capture-extraction-header{justify-content:space-between;gap:10px;flex-shrink:0}.capture-extraction-header>span{gap:5px;font-weight:600}.capture-extraction-header>div{gap:7px}
.capture-extraction-panel button{border:0;border-radius:4px;padding:4px 6px;background:transparent;color:#666;font-size:12px;white-space:nowrap}.capture-extraction-panel button:hover{background:#eee}.capture-extraction-panel button:disabled{opacity:.4;cursor:default}
.capture-extraction-status{margin:12px 0;color:#777;line-height:1.7;white-space:normal;text-align:center}.capture-extraction-error{margin:0;color:#b55a4d;line-height:1.6;white-space:normal;flex-shrink:0}
/* Electron 内置 Chromium 支持按内容测量，同时覆盖手动换行与自动折行。 */
.capture-extraction-editor{display:block;width:100%;height:auto;min-height:40px;max-height:240px;field-sizing:content;flex:1 1 auto;resize:none;padding:8px 10px;border:1px solid #dedede;border-radius:4px;background:#fff;color:#444;font:13px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;white-space:pre-wrap;overflow-wrap:anywhere;overflow:auto;outline:none;box-shadow:none;user-select:text}.capture-extraction-editor:focus{border-color:#dedede;outline:none;box-shadow:none}.capture-extraction-editor::-webkit-scrollbar{width:3px}.capture-extraction-editor::-webkit-scrollbar-thumb{background:#dee0e1;border-radius:3px}
.capture-extraction-footer{justify-content:space-between;gap:10px;flex-shrink:0}.capture-extraction-footer>span{color:#888;font-size:11px}.capture-extraction-footer>button{gap:5px;background:#f2f2f2;color:#444}
</style>
