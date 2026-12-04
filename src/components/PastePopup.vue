<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import type { AppState, ClipboardEntry } from '../../shared/types'
import AppIcon from './AppIcon.vue'
import { useTranslations } from '../composables/useTranslations'
import { entryLabel, entryTypeLabel, matchesEntry } from '../utils/entries'

// 浮窗只负责搜索、选择和粘贴，历史管理仍使用原主界面。
const api = window.clipboardApi
const state = ref<AppState | null>(null)
const { language, t } = useTranslations(state)
const query = ref('')
const searchInput = ref<HTMLInputElement | null>(null)
// 每次显示浮窗时重置历史列表的滚动位置。
const historyList = ref<HTMLDivElement | null>(null)
const selectedId = ref<string | null>(null)
const busy = ref(false)
const error = ref<string | null>(null)
const visibleCount = ref(60)
const cleanup: (() => void)[] = []
let requestId = 0

const entries = computed(() => {
  if (state.value === null) return []
  const keyword = query.value.trim().toLocaleLowerCase()
  return state.value.entries.filter(entry => matchesEntry(entry, keyword, language.value))
})
const visibleEntries = computed(() => entries.value.slice(0, visibleCount.value))

async function refresh(reset = false): Promise<void> {
  const id = ++requestId
  try {
    const result = await api.getState()
    if (id !== requestId) return
    state.value = result
    if (reset) { query.value = ''; error.value = null; visibleCount.value = 60 }
    if (reset || !entries.value.some((entry) => entry.id === selectedId.value)) selectFirst()
    if (reset) await nextTick(() => {
      // 用户已开始粘贴或浮窗已隐藏时，不再移动列表或抢回输入焦点。
      if (busy.value || document.hidden) return
      if (historyList.value !== null) historyList.value.scrollTop = 0
      searchInput.value?.focus()
    })
  } catch (reason) { showError(reason) }
}

function selectFirst(): void {
  selectedId.value = entries.value.length > 0 ? entries.value[0].id : null
}

function search(): void {
  visibleCount.value = 60
  selectFirst()
}

function showError(reason: unknown): void {
  error.value = (reason instanceof Error ? reason.message : t('粘贴失败，请重试。'))
    .replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
}

async function paste(entry: ClipboardEntry): Promise<void> {
  if (busy.value) return
  busy.value = true
  selectedId.value = entry.id
  error.value = null
  try { await api.pasteEntry(entry.id) }
  catch (reason) { showError(reason) }
  finally { busy.value = false }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.isComposing || busy.value) return
  if (event.key === 'Escape') { event.preventDefault(); void api.hideWindow(); return }
  if (event.key === 'Enter') {
    const entry = entries.value.find((item) => item.id === selectedId.value)
    if (entry) { event.preventDefault(); void paste(entry) }
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  event.preventDefault()
  const current = entries.value.findIndex((entry) => entry.id === selectedId.value)
  const index = Math.min(entries.value.length - 1, Math.max(0, current + (event.key === 'ArrowDown' ? 1 : -1)))
  if (index < 0) return
  selectedId.value = entries.value[index].id
  visibleCount.value = Math.max(visibleCount.value, index + 1)
  void nextTick(() => document.getElementById(`paste-${selectedId.value}`)?.scrollIntoView({ block: 'nearest' }))
}

onMounted(() => {
  cleanup.push(api.onStateChanged(() => { void refresh() }))
  cleanup.push(api.onWindowShown(() => { void refresh(true) }))
  document.addEventListener('keydown', onKeydown)
  void refresh(true)
})
onBeforeUnmount(() => {
  cleanup.forEach((unsubscribe) => unsubscribe())
  document.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <div class="paste-popup">
    <header class="popup-heading"><div><AppIcon name="clipboard" :size="16" /><strong>{{ t('粘贴历史') }}</strong><span>{{ t('拾贴') }}</span></div><button class="icon-button" :title="t('管理历史')" :aria-label="t('管理历史')" @click="api.openManager()"><AppIcon name="settings" :size="16" /></button></header>
    <label class="popup-search"><AppIcon name="search" :size="16" /><input ref="searchInput" v-model="query" type="search" :placeholder="t('搜索文本或文件名…')" :aria-label="t('搜索粘贴历史')" @input="search" /><kbd>esc</kbd></label>
    <div v-if="state !== null && !state.accessibilityGranted" class="popup-permission"><span>{{ t('允许辅助功能后，即可直接粘贴到原输入框。') }}</span><button @click="api.openAccessibility()">{{ t('开启直接粘贴') }}<AppIcon name="arrow" :size="12" /></button></div>
    <div v-if="error !== null" class="popup-error" role="alert">{{ error }}</div>
    <div ref="historyList" class="popup-list" role="listbox" :aria-label="t('可粘贴历史')" :aria-activedescendant="selectedId === null ? undefined : `paste-${selectedId}`">
      <button v-for="entry in visibleEntries" :id="`paste-${entry.id}`" :key="entry.id" :class="['popup-entry', { selected: selectedId === entry.id }]" role="option" :aria-selected="selectedId === entry.id" :disabled="busy" @mousemove="selectedId = entry.id" @click="paste(entry)">
        <img v-if="entry.kind === 'image'" class="popup-thumbnail" :src="entry.imageUrl!" :alt="t('图片缩略图')" loading="lazy" />
        <span v-else class="popup-type"><AppIcon :name="entry.kind" :size="17" /></span>
        <span class="popup-entry-body"><span class="popup-entry-text">{{ entryLabel(entry, language) }}</span><span class="popup-entry-meta">{{ entry.kind === 'image' ? `${entry.width} × ${entry.height}` : entry.kind === 'text' ? t('{count} 字符', { count: entry.text.length.toLocaleString(language) }) : entryTypeLabel(entry, language) }}<span v-if="entry.pinned"> · {{ t('已置顶') }}</span></span></span>
        <AppIcon v-if="entry.pinned" class="popup-pin" name="pin" :size="12" /><kbd v-if="selectedId === entry.id">↵</kbd>
      </button>
      <button v-if="visibleEntries.length < entries.length" class="popup-more" @click="visibleCount += 60">{{ t('显示更多历史') }}</button>
      <div v-if="entries.length === 0" class="popup-empty"><AppIcon :name="query.length > 0 ? 'search' : 'clipboard'" :size="28" /><p>{{ query.length > 0 ? t('没有匹配的历史内容') : t('复制文本、图片或文件后会出现在这里') }}</p></div>
    </div>
    <footer class="popup-footer"><span><kbd>↑ ↓</kbd> {{ t('选择') }} <kbd>↵</kbd> {{ t('直接粘贴') }}</span><span>{{ t('点击即可粘贴') }}</span></footer>
  </div>
</template>

<style scoped>
.paste-popup{height:100vh;display:flex;flex-direction:column;background:#fbfcfd;border:1px solid var(--color-accent-border);border-radius:12px;overflow:hidden;min-width:0}
.popup-heading{display:flex;align-items:center;justify-content:space-between;flex-shrink:0;padding:9px 12px 6px 16px;height:43px;color:var(--color-accent)}
.popup-heading>div{display:flex;align-items:center;gap:8px}.popup-heading strong{font-size:12px;font-weight:600}.popup-heading span{font-size:9px;color:var(--color-accent-subtle);margin-left:3px}
.popup-search{display:flex;align-items:center;gap:8px;flex-shrink:0;background:#fff;border:1px solid var(--color-accent-border);border-radius:7px;padding:0 9px;margin:2px 12px 8px;height:34px;color:var(--color-accent-icon)}.popup-search input{background:transparent;border:0;outline:none!important;min-width:0;flex:1;height:100%;font-size:11px;color:#5c493d}.popup-search input::placeholder{color:#b2a79f}.popup-search kbd{font-size:9px;color:#bbb0a8}
.popup-list{overflow-y:auto;min-height:0;flex:1;padding:2px 7px 7px}.popup-entry{width:100%;padding:10px 8px;min-height:58px;background:transparent;display:flex;align-items:center;gap:10px;text-align:left;border:1px solid transparent;border-radius:7px;margin-bottom:3px}.popup-entry.selected{background:rgb(255 241 229 / 50%);border-color:var(--color-accent-border)}.popup-type{width:31px;height:33px;background:#fff;border:1px solid var(--color-accent-border);display:flex;align-items:center;justify-content:center;border-radius:6px;color:var(--color-accent-icon);flex-shrink:0}.popup-thumbnail{width:37px;height:37px;object-fit:cover;border:1px solid var(--color-accent-border);border-radius:5px;flex-shrink:0}.popup-entry-body{display:flex;flex:1;min-width:0;flex-direction:column;gap:5px}.popup-entry-text{font-size:11px;line-height:17px;color:#5c493d;white-space:pre-wrap;word-break:break-word;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.popup-entry-meta{font-size:9px;color:#aca197}.popup-entry>kbd{font-size:12px;color:var(--color-accent-icon)}.popup-pin{color:#b8a579}.popup-empty{height:100%;min-height:100px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:15px;color:#d3b69f}.popup-empty p{font-size:11px;color:#b2a79f}.popup-footer{height:29px;flex-shrink:0;display:flex;align-items:center;justify-content:space-between;padding:0 13px;border-top:1px solid #f0e6de;font-size:9px;color:#aca197}.popup-footer kbd{font-size:9px;color:var(--color-accent-subtle);margin-right:2px}.popup-footer kbd:nth-child(2){margin-left:7px}.popup-permission{margin:0 12px 8px;padding:9px 10px;border:1px solid #e9dfc7;border-radius:6px;background:#fbf8ef;font-size:10px;color:#a29370;flex-shrink:0;line-height:1.7}.popup-permission button{display:flex;align-items:center;gap:4px;margin-top:5px;padding:0;background:transparent;color:#8e7c4d;font-size:10px;font-weight:500}.popup-error{margin:0 12px 8px;padding:8px 10px;line-height:1.6;background:#fff0eb;color:#b27e6e;border-radius:6px;font-size:10px;flex-shrink:0}.popup-more{width:100%;background:var(--color-accent-muted);padding:10px;color:var(--color-accent-subtle);font-size:10px;border-radius:6px}
</style>
