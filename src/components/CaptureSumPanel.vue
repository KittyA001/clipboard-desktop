<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { AppLanguage, CaptureSelection, CaptureSumEntry } from '../../shared/types'
import { calculateCaptureTotal, normalizeDecimal } from '../../shared/capture-sum'
import { translate, translateError, type MessageKey, type MessageValues } from '../../shared/i18n'
import AppIcon from './AppIcon.vue'

// 合计只存在于当前截图会话；关闭或改选区后旧识别结果失效。
const props = defineProps<{ selection: CaptureSelection; language: AppLanguage; maxHeight: number }>()
const emit = defineEmits<{ close: []; highlight: [bounds: CaptureSelection | null]; resize: [height: number] }>()
const api = window.clipboardApi
const panel = ref<HTMLElement | null>(null)
const entries = ref<CaptureSumEntry[]>([])
const recognizing = ref(false)
const recognized = ref(false)
const changed = ref(false)
const failure = ref<string | null>(null)
const copying = ref(false)
const copied = ref(false)
let revision = 0
let observer: ResizeObserver | null = null
const t = (key: MessageKey, values?: MessageValues): string => translate(props.language, key, values)
const total = computed(() => calculateCaptureTotal(entries.value))

// 修改和勾选后同步精确计算，旧的“已复制”提示随结果变化清除。
watch(entries, () => { copied.value = false }, { deep: true, flush: 'sync' })
watch(() => [props.selection.x, props.selection.y, props.selection.width, props.selection.height], () => {
  revision++
  entries.value = []
  recognized.value = false
  changed.value = true
  failure.value = null
  emit('highlight', null)
}, { flush: 'sync' })

// 即使识别在选区变化后才完成，也只释放忙碌状态，不回填过期数字。
async function recognize(): Promise<void> {
  if (recognizing.value) return
  const request = ++revision
  recognizing.value = true
  recognized.value = false
  changed.value = false
  entries.value = []
  failure.value = null
  emit('highlight', null)
  try {
    const result = await api.recognizeCaptureNumbers({ ...props.selection })
    if (request !== revision) return
    entries.value = result
    recognized.value = true
  } catch (reason) {
    if (request !== revision) return
    const message = reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : '数字识别失败，请调整选区后重试。'
    failure.value = translateError(props.language, message)
  } finally { recognizing.value = false }
}

// 复制不关闭截图；只有主动复制才写入剪贴板与历史。
async function copyTotal(): Promise<void> {
  if (copying.value || total.value.total === null || total.value.count === 0) return
  const value = total.value.total
  const request = revision
  copying.value = true
  try {
    await api.copyCaptureTotal(value)
    if (request === revision && value === total.value.total) copied.value = true
  } catch (reason) {
    if (request === revision) failure.value = translateError(props.language, reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : '合计结果复制失败。')
  } finally { copying.value = false }
}

// 手动补入漏识别的数字，空值修正前禁止复制合计。
async function addNumber(): Promise<void> {
  if (entries.value.length >= 500) return
  entries.value.push({ id: crypto.randomUUID(), original: '', value: '', included: true, review: null, bounds: null })
  await nextTick()
  const inputs = panel.value?.querySelectorAll<HTMLInputElement>('.capture-sum-value')
  inputs?.item(inputs.length - 1)?.focus()
}

// 移除整项后由计算属性即时更新合计，同时清除原文高亮。
async function removeNumber(index: number): Promise<void> {
  entries.value.splice(index, 1)
  emit('highlight', null)
  await nextTick()
  const inputs = panel.value?.querySelectorAll<HTMLInputElement>('.capture-sum-value')
  if (entries.value.length > 0) inputs?.item(Math.min(index, entries.value.length - 1))?.focus()
  else panel.value?.querySelector<HTMLButtonElement>('.capture-sum-footer>button')?.focus()
}

onMounted(() => {
  observer = new ResizeObserver(() => { if (panel.value !== null) emit('resize', panel.value.getBoundingClientRect().height) })
  observer.observe(panel.value!)
  void recognize()
})
onBeforeUnmount(() => { revision++; observer?.disconnect(); emit('highlight', null) })
</script>

<template>
  <section ref="panel" class="capture-tool-options capture-sum-panel" :style="{ maxHeight: `${maxHeight}px` }" :aria-label="t('数字合计')" @pointerdown.stop @dblclick.stop @keydown.stop @keydown.esc.prevent="emit('close')">
    <header class="capture-sum-header">
      <span><AppIcon name="sum" :size="16" />{{ t('数字合计') }}</span>
      <div><button :disabled="recognizing" @click="recognize">{{ t('重新识别') }}</button><button :aria-label="t('关闭合计')" :title="t('关闭')" @click="emit('close')"><AppIcon name="close" :size="16" /></button></div>
    </header>
    <div v-if="recognizing" class="capture-sum-status" role="status"><span class="capture-sum-spinner"></span>{{ t('正在识别选区数字…') }}</div>
    <p v-else-if="failure !== null" class="capture-sum-status capture-sum-error" role="alert">{{ failure }}</p>
    <p v-else-if="changed" class="capture-sum-status">{{ t('选区已改变，请重新识别。') }}</p>
    <template v-else-if="recognized">
      <div class="capture-sum-summary" aria-live="polite">
        <div><strong :title="total.total === null ? '' : total.total">{{ total.total === null ? '—' : total.total }}</strong><small>{{ t('已计入 {count} 个数字', { count: total.count }) }}</small></div>
        <button :disabled="copying || total.total === null || total.count === 0" @click="copyTotal"><AppIcon :name="copied ? 'check' : 'copy'" :size="15" />{{ copied ? t('已复制') : t('复制合计') }}</button>
      </div>
      <p v-if="entries.length === 0" class="capture-sum-note">{{ t('未识别到数字，可调整选区或手动添加。') }}</p>
      <p v-if="total.total === null" class="capture-sum-note capture-sum-error">{{ t('请修正已勾选项中的无效数字。') }}</p>
      <div class="capture-sum-list" @mouseleave="emit('highlight', null)">
        <div v-for="(entry, index) in entries" :key="entry.id" class="capture-sum-entry" @mouseenter="emit('highlight', entry.bounds)" @focusin="emit('highlight', entry.bounds)">
          <input v-model="entry.included" type="checkbox" :aria-label="t('计入第 {index} 项', { index: index + 1 })" />
          <span class="capture-sum-original" :title="entry.original">{{ entry.original }}</span>
          <input v-model="entry.value" class="capture-sum-value" :class="{ invalid: normalizeDecimal(entry.value) === null }" type="text" inputmode="decimal" maxlength="120" :aria-label="t('第 {index} 项数值', { index: index + 1 })" :aria-invalid="normalizeDecimal(entry.value) === null" spellcheck="false" />
          <button class="capture-sum-remove" :title="t('移除数字')" :aria-label="t('移除第 {index} 项', { index: index + 1 })" @click="removeNumber(index)"><AppIcon name="trash" :size="14" /></button>
        </div>
      </div>
      <footer class="capture-sum-footer"><button :aria-label="t('添加数字')" :disabled="entries.length >= 500" @click="addNumber">＋ {{ t('添加数字') }}</button><span>{{ t('识别可能遗漏，请核对数字。') }}</span></footer>
    </template>
  </section>
</template>

<style scoped>
.capture-sum-panel{display:flex;flex-direction:column;gap:10px;padding:12px!important;min-height:0;overflow:hidden;background:#fff!important;color:#373737;cursor:default;font-size:12px;user-select:text}
.capture-sum-header,.capture-sum-header>span,.capture-sum-header>div,.capture-sum-summary,.capture-sum-summary>button,.capture-sum-footer{display:flex;align-items:center}
.capture-sum-header{justify-content:space-between;gap:10px;flex-shrink:0}.capture-sum-header>span{gap:5px;font-weight:600}.capture-sum-header>div{gap:7px}.capture-sum-panel button{border:0;border-radius:4px;padding:4px 6px;background:transparent;color:#666;font-size:12px;white-space:nowrap}.capture-sum-panel button:hover{background:#eee}.capture-sum-panel button:disabled{opacity:.4;cursor:default}
.capture-sum-status{display:flex;align-items:center;justify-content:center;gap:9px;margin:16px 0;color:#777;font-size:13px;line-height:1.7;white-space:normal}.capture-sum-spinner{width:14px;height:14px;border:2px solid #e2e2e2;border-top-color:#888;border-radius:50%;animation:sum-spin .8s linear infinite;flex-shrink:0}@keyframes sum-spin{to{transform:rotate(360deg)}}
.capture-sum-summary{justify-content:space-between;gap:12px;flex-shrink:0}.capture-sum-summary>div{display:grid;gap:4px;min-width:0}.capture-sum-summary strong{font-size:25px;font-weight:600;line-height:1.2;font-variant-numeric:tabular-nums;overflow-wrap:anywhere;max-height:66px;overflow:auto}.capture-sum-summary small{color:#888;font-size:11px}.capture-sum-summary>button{gap:5px;background:#f2f2f2;color:#444;flex-shrink:0}
.capture-sum-note{margin:0;color:#888;line-height:1.6;white-space:normal;font-size:12px;flex-shrink:0}.capture-sum-error{color:#b55a4d}
.capture-sum-list{overflow:auto;min-height:0;border-top:1px solid #eee;overscroll-behavior:contain}.capture-sum-list::-webkit-scrollbar{width:3px}.capture-sum-list::-webkit-scrollbar-thumb{background:#dee0e1;border-radius:3px}.capture-sum-entry{display:grid;grid-template-columns:15px minmax(50px,1fr) minmax(80px,1fr) 24px;gap:6px;align-items:center;padding:6px 0;border-bottom:1px solid #f1f1f1}.capture-sum-panel .capture-sum-remove{display:flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;color:#888}.capture-sum-entry>input[type=checkbox]{width:13px;height:13px;margin:0;accent-color:#888}.capture-sum-original{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#777;font-size:12px}.capture-sum-value{width:100%;min-width:0;border:1px solid #dedede;border-radius:4px;padding:4px 6px;background:#fff;color:#444;font-size:12px;outline:none;box-shadow:none;font-variant-numeric:tabular-nums}.capture-sum-value:focus{border-color:#dedede;outline:none;box-shadow:none}.capture-sum-value.invalid{border-color:#d4a298}.capture-sum-footer{gap:8px;justify-content:space-between;flex-shrink:0}.capture-sum-footer>span{font-size:10px;line-height:1.5;color:#999;white-space:normal;text-align:right}
</style>
