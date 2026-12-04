<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { AppSettings, AppState, ClipboardEntry, HistoryFilter } from '../shared/types'
import AppIcon from './components/AppIcon.vue'
import ImageToolsModal from './components/ImageToolsModal.vue'
import { translate } from '../shared/i18n'
import { useTranslations } from './composables/useTranslations'
import { entryLabel, entryTypeLabel, matchesEntry } from './utils/entries'
// 侧边栏与 macOS 应用图标复用同一图片。
import appLogo from '../resources/icon.png'

// 页面状态直接使用主进程返回的数据结构。
const api = window.clipboardApi
const state = ref<AppState | null>(null)
const { language, t } = useTranslations(state)
const query = ref('')
const filter = ref<HistoryFilter>('all')
const selectedId = ref<string | null>(null)
const searchInput = ref<HTMLInputElement | null>(null)
const settingsOpen = ref(false)
const clearOpen = ref(false)
// 图片工具独立保留当前原图，刷新或复制历史不会覆盖正在编辑的内容。
const imageToolsOpen = ref(false)
const imageSource = ref<{ url: string; name: string } | null>(null)
// 各快捷键共用按键录制流程。
const recordingShortcut = ref<'shortcut' | 'screenshotShortcut' | 'recordingStartShortcut' | 'recordingStopShortcut' | null>(null)
const settingsTab = ref<'general' | 'capture' | 'recording'>('general')
const recordingShortcutRows = [
  { key: 'recordingStartShortcut', label: '开始录屏快捷键', description: '打开录屏窗口，选好区域和保存文件夹后再次按下即可录制' },
  { key: 'recordingStopShortcut', label: '结束录屏快捷键', description: '录制时按下即可停止并保存' }
] as const
const draftSettings = ref<AppSettings | null>(null)
const busy = ref(false)
const toast = ref<{ text: string; error: boolean } | null>(null)
const visibleCount = ref(100)
let toastTimer: ReturnType<typeof setTimeout> | null = null
let refreshId = 0
const cleanup: (() => void)[] = []

// 统一导航数据与记录统计。
const tabs = computed(() => {
  const entries = state.value?.entries ?? []
  return [
    { id: 'all' as const, icon: 'grid', label: t('全部历史'), count: entries.length },
    { id: 'text' as const, icon: 'text', label: t('文本'), count: entries.filter((item) => item.kind === 'text' || item.kind === 'rich').length },
    { id: 'image' as const, icon: 'image', label: t('图片'), count: entries.filter((item) => item.kind === 'image').length },
    { id: 'file' as const, icon: 'file', label: t('文件'), count: entries.filter((item) => item.kind === 'file').length },
    { id: 'pinned' as const, icon: 'pin', label: t('已置顶'), count: entries.filter((item) => item.pinned).length }
  ]
})
const activeTab = computed(() => tabs.value.find((tab) => tab.id === filter.value)!)
const filteredEntries = computed(() => {
  if (state.value === null) return []
  const keyword = query.value.trim().toLocaleLowerCase()
  return state.value.entries.filter((entry) => {
    const matchesType = filter.value === 'all' || (filter.value === 'pinned' ? entry.pinned : filter.value === 'text' ? entry.kind === 'text' || entry.kind === 'rich' : entry.kind === filter.value)
    const matchesText = matchesEntry(entry, keyword, language.value)
    return matchesType && matchesText
  })
})
const visibleEntries = computed(() => filteredEntries.value.slice(0, visibleCount.value))
const selectedEntry = computed(() => filteredEntries.value.find((entry) => entry.id === selectedId.value) ?? null)
const pinnedCount = computed(() => state.value === null ? 0 : state.value.entries.filter((entry) => entry.pinned).length)
const shortcutLabel = computed(() => state.value === null ? '' : formatShortcut(state.value.settings.shortcut))

watch(filteredEntries, (entries) => {
  if (!entries.some((entry) => entry.id === selectedId.value)) selectedId.value = entries.length > 0 ? entries[0].id : null
})
watch([query, filter], () => { visibleCount.value = 100 })

async function refresh(): Promise<void> {
  const id = ++refreshId
  try {
    const result = await api.getState()
    if (id === refreshId) state.value = result
  } catch (error) {
    showError(error)
  }
}

function notify(text: string, error = false): void {
  if (toastTimer !== null) clearTimeout(toastTimer)
  toast.value = { text, error }
  toastTimer = setTimeout(() => { toast.value = null }, error ? 6500 : 2800)
}

function showError(error: unknown): void {
  const message = error instanceof Error ? error.message : t('操作失败，请重试。')
  notify(message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''), true)
}

async function runAction(action: () => Promise<void>, success?: string): Promise<void> {
  if (busy.value) return
  busy.value = true
  try {
    await action()
    await refresh()
    if (success !== undefined) notify(success)
  } catch (error) {
    showError(error)
  } finally {
    busy.value = false
  }
}

async function copyEntry(entry: ClipboardEntry): Promise<void> {
  await runAction(() => api.copyEntry(entry.id))
}

function openImageTools(entry: ClipboardEntry | null): void {
  if (entry !== null && entry.imageUrl === null) return
  imageSource.value = entry === null ? null : { url: entry.imageUrl!, name: `shitie-${entry.createdAt}.png` }
  imageToolsOpen.value = true
}

// 成功提示由主界面展示，图片弹框关闭后仍可见。
function onImageSaved(): void {
  imageToolsOpen.value = false
  notify(t('图片已保存'))
}

function openSettings(): void {
  if (state.value === null) return
  draftSettings.value = { ...state.value.settings }
  recordingShortcut.value = null
  settingsTab.value = 'general'
  settingsOpen.value = true
}

async function saveSettings(): Promise<void> {
  if (draftSettings.value === null) return
  const settings = { ...draftSettings.value }
  await runAction(async () => {
    await api.updateSettings(settings)
    recordingShortcut.value = null
    settingsOpen.value = false
  }, translate(settings.language, '偏好设置已保存'))
}

// 登录项由系统即时保存，开关只展示系统读回的结果。
async function toggleOpenAtLogin(): Promise<void> {
  if (state.value === null || !state.value.loginItem.supported) return
  const enabled = !state.value.loginItem.openAtLogin
  await runAction(() => api.setOpenAtLogin(enabled))
}

async function clearHistory(): Promise<void> {
  await runAction(async () => {
    await api.clearHistory()
    clearOpen.value = false
  }, t('全部历史已清空'))
}

// 使用物理按键代码录制，避免中文输入法改变快捷键字母。
function recordShortcut(event: KeyboardEvent): void {
  event.preventDefault()
  event.stopPropagation()
  if (event.code === 'Escape') { recordingShortcut.value = null; return }
  if (/^(Meta|Control|Alt|Shift)/.test(event.code)) return
  if (!event.metaKey && !event.ctrlKey && !event.altKey) {
    notify(t('请同时按住 ⌘、⌃ 或 ⌥，再按一个字母或数字。'), true)
    return
  }
  if (!/^(Key[A-Z]|Digit[0-9])$/.test(event.code)) {
    notify(t('快捷键主键请选择字母或数字。'), true)
    return
  }
  const keys: string[] = []
  if (event.metaKey) keys.push('Command')
  if (event.ctrlKey) keys.push('Control')
  if (event.altKey) keys.push('Alt')
  if (event.shiftKey) keys.push('Shift')
  keys.push(event.code.replace(/^(Key|Digit)/, ''))
  if (draftSettings.value !== null && recordingShortcut.value !== null) draftSettings.value[recordingShortcut.value] = keys.join('+')
  recordingShortcut.value = null
}

function onKeydown(event: KeyboardEvent): void {
  if (event.isComposing) return
  if (imageToolsOpen.value) return
  if (recordingShortcut.value) { recordShortcut(event); return }
  if (event.key === 'Escape') {
    event.preventDefault()
    if (clearOpen.value) clearOpen.value = false
    else if (settingsOpen.value) settingsOpen.value = false
    else if (query.value.length > 0) query.value = ''
    else void api.hideWindow()
    return
  }
  if (settingsOpen.value || clearOpen.value) return
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
    event.preventDefault(); searchInput.value?.focus(); return
  }
  if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault()
    const entries = filteredEntries.value
    if (entries.length === 0) return
    const current = entries.findIndex((entry) => entry.id === selectedId.value)
    const index = Math.max(0, Math.min(entries.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1)))
    selectedId.value = entries[index].id
    visibleCount.value = Math.max(visibleCount.value, index + 1)
    void nextTick(() => document.getElementById(`entry-${selectedId.value}`)?.scrollIntoView({ block: 'nearest' }))
  }
  if (event.key === 'Enter' && selectedEntry.value !== null && !(event.target instanceof HTMLButtonElement)) {
    event.preventDefault()
    void copyEntry(selectedEntry.value)
  }
}

function formatShortcut(shortcut: string): string {
  return shortcut.replaceAll('CommandOrControl', '⌘').replaceAll('Command', '⌘').replaceAll('Control', '⌃')
    .replaceAll('Alt', '⌥').replaceAll('Shift', '⇧').replaceAll('+', ' ')
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}

function formatTime(value: number): string {
  const date = new Date(value)
  if (date.toDateString() === new Date().toDateString()) return t('今天 {time}', { time: date.toLocaleTimeString(language.value, { hour: '2-digit', minute: '2-digit', hour12: false }) })
  return date.toLocaleString(language.value, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}

onMounted(() => {
  cleanup.push(api.onStateChanged(() => { void refresh() }))
  cleanup.push(api.onWindowShown(() => { void refresh(); searchInput.value?.focus() }))
  cleanup.push(api.onOpenSettings(openSettings))
  document.addEventListener('keydown', onKeydown)
  void refresh().then(() => searchInput.value?.focus())
})

onBeforeUnmount(() => {
  cleanup.forEach((unsubscribe) => unsubscribe())
  document.removeEventListener('keydown', onKeydown)
  if (toastTimer !== null) clearTimeout(toastTimer)
})
</script>

<template>
  <div class="app-shell">
    <aside class="sidebar">
      <div class="traffic-space drag-region"></div>
      <div class="brand drag-region">
        <img class="brand-mark" :src="appLogo" :alt="t('拾贴应用图标')" draggable="false" />
        <div><h1>{{ t('拾贴') }}</h1></div>
      </div>
      <div class="nav-caption">{{ t('我的剪贴板') }}</div>
      <nav class="navigation" :aria-label="t('历史分类')">
        <button v-for="tab in tabs" :key="tab.id" :class="['nav-item', { active: filter === tab.id }]" :aria-current="filter === tab.id ? 'page' : undefined" @click="filter = tab.id">
          <AppIcon :name="tab.icon" :size="18" /><span>{{ tab.label }}</span><span class="nav-count">{{ tab.count }}</span>
        </button>
      </nav>
      <div class="sidebar-bottom">
        <button class="nav-item secondary-nav" @click="openSettings"><AppIcon name="settings" :size="18" /><span>{{ t('偏好设置') }}</span></button>
        <div class="sidebar-footer"><span>{{ t('拾贴') }} 1.3.68</span><span>{{ t('为专注而生') }}</span></div>
      </div>
    </aside>

    <main class="workspace">
      <header class="page-header drag-region">
        <div><h2>{{ t('全部历史') }}<span class="heading-count">{{ activeTab.count }}</span></h2></div><div class="header-actions"><button class="header-screenshot" @click="openImageTools(null)"><AppIcon name="image" :size="18" />{{ t('图片处理') }}</button><button class="header-screenshot" @click="runAction(() => api.startScreenshot())"><AppIcon name="capture" :size="18" />{{ t('截图') }}</button></div>
      </header>

      <div class="toolbar">
        <label class="search-box"><AppIcon name="search" :size="22" /><input ref="searchInput" v-model="query" type="search" :placeholder="t('搜索文本或文件名…')" :aria-label="t('搜索历史内容')" /><kbd>⌘ F</kbd></label>
        <button class="icon-button clear-trigger" :title="t('清空全部历史')" :aria-label="t('清空全部历史')" :disabled="state === null || state.entries.length === 0 || busy" @click="clearOpen = true"><AppIcon name="trash" :size="19" /></button>
      </div>

      <div v-if="state?.monitorError" class="error-banner" role="alert"><strong>{{ t('暂时无法记录剪贴板') }}</strong><span>{{ state.monitorError }}</span></div>
      <div v-if="state !== null && pinnedCount >= state.settings.historyLimit" class="capacity-banner">{{ t('置顶记录已占满历史上限。取消部分置顶或调高上限后，才能保存新内容。') }}</div>

      <div class="content-area">
        <section class="history-panel" :aria-label="t('剪贴板历史列表')">
          <div class="list-heading"><span>{{ query.length > 0 ? t('找到 {count} 条记录', { count: filteredEntries.length }) : t('置顶优先 · 最近复制在前') }}</span><span>{{ query.length > 0 ? t('内容匹配') : t('自动保存') }}</span></div>
          <div v-if="state === null" class="empty-state"><AppIcon name="clock" :size="32" /><h3>{{ t('正在读取本地历史') }}</h3><p>{{ t('马上就好…') }}</p></div>
          <div v-else-if="filteredEntries.length === 0" class="empty-state">
            <div class="empty-icon"><AppIcon :name="query.length > 0 ? 'search' : activeTab.icon" :size="31" /></div>
            <h3>{{ query.length > 0 ? t('没有找到相关内容') : filter === 'pinned' ? t('把常用内容留在这里') : t('从一次复制开始') }}</h3>
            <p>{{ query.length > 0 ? t('试试其他关键词，或者切换历史分类。') : filter === 'pinned' ? t('点击记录上的图钉，随时找回常用内容。') : t('在任意应用中复制文本、图片或文件，\n拾贴会为你保存在这里。') }}</p>
            <div v-if="query.length === 0 && filter !== 'pinned'" class="empty-shortcut"><kbd>⌘</kbd><kbd>C</kbd><span>{{ t('复制，就会留下记录') }}</span></div>
          </div>
          <div v-else class="entry-list" role="listbox" :aria-label="t('历史记录')" :aria-activedescendant="selectedId === null ? undefined : `entry-${selectedId}`" tabindex="0">
            <div v-for="entry in visibleEntries" :id="`entry-${entry.id}`" :key="entry.id" :class="['entry-card', { selected: selectedId === entry.id }]" role="option" :aria-selected="selectedId === entry.id" @click="selectedId = entry.id" @dblclick="copyEntry(entry)">
              <div class="entry-body">
                <div class="entry-main">
                  <div :class="['entry-type', entry.kind]"><AppIcon :name="entry.kind" :size="19" /></div>
                  <div v-if="entry.kind !== 'image'" class="entry-content">{{ entryLabel(entry, language) }}</div>
                  <div v-else class="entry-thumbnail"><img :src="entry.imageUrl!" :alt="t('已复制图片的缩略图')" loading="lazy" /><span>{{ entry.width }} × {{ entry.height }}</span></div>
                </div>
                <div class="entry-meta"><span>{{ formatTime(entry.lastUsedAt) }}</span><span class="meta-separator">·</span><span>{{ entry.kind === 'text' ? t('{count} 字符', { count: entry.text.length.toLocaleString(language) }) : entry.kind === 'image' ? formatBytes(entry.byteSize) : entryTypeLabel(entry, language) }}</span><AppIcon v-if="entry.pinned" class="pin-indicator" name="pin" :size="13" /></div>
              </div>
              <div class="entry-actions"><button :class="['icon-button', { 'is-pinned': entry.pinned }]" :title="entry.pinned ? t('取消置顶') : t('置顶记录')" :aria-label="entry.pinned ? t('取消置顶') : t('置顶记录')" :disabled="busy" @dblclick.stop @click.stop="runAction(() => api.togglePin(entry.id))"><AppIcon name="pin" :size="15" /></button></div>
            </div>
            <button v-if="visibleEntries.length < filteredEntries.length" class="load-more" @click="visibleCount += 100">{{ t('继续显示 {count} 条记录', { count: Math.min(100, filteredEntries.length - visibleEntries.length) }) }}</button>
          </div>
        </section>

        <section class="preview-panel" :aria-label="t('选中记录预览')">
          <template v-if="selectedEntry !== null">
            <div class="preview-heading"><span>{{ t('内容预览') }}</span><div><button v-if="selectedEntry.imageUrl !== null" class="icon-button" :title="t('图片压缩与尺寸')" :aria-label="t('图片压缩与尺寸')" :disabled="busy" @click="openImageTools(selectedEntry)"><AppIcon name="resize-diagonal" :size="17" /></button><button v-if="selectedEntry.imageUrl !== null" class="icon-button" :title="t('贴到桌面')" :aria-label="t('贴到桌面')" :disabled="busy" @click="runAction(() => api.pinEntry(selectedEntry!.id))"><AppIcon name="sticker" :size="17" /></button><button :class="['icon-button', { 'is-pinned': selectedEntry.pinned }]" :aria-label="selectedEntry.pinned ? t('取消置顶') : t('置顶记录')" :title="selectedEntry.pinned ? t('取消置顶') : t('置顶记录')" :disabled="busy" @click="runAction(() => api.togglePin(selectedEntry!.id))"><AppIcon name="pin" :size="16" /></button><button class="icon-button danger-hover" :title="t('删除记录')" :aria-label="t('删除选中记录')" :disabled="busy" @click="runAction(() => api.deleteEntry(selectedEntry!.id), t('记录已删除'))"><AppIcon name="trash" :size="16" /></button></div></div>
            <div class="preview-content">
              <div v-if="selectedEntry.kind === 'file'" class="file-preview"><div v-for="(file, index) in selectedEntry.files" :key="index" class="file-preview-item"><AppIcon :name="file.isDirectory ? 'folder' : 'file'" :size="24" /><div><p>{{ file.name }}</p><span>{{ file.isDirectory ? t('文件夹 · ') : '' }}{{ formatBytes(file.byteSize) }}</span></div></div><p class="format-hint">{{ t('已保存文件副本，粘贴时保留原文件内容。') }}</p></div>
              <pre v-else-if="selectedEntry.text.length > 0" class="text-preview">{{ selectedEntry.text }}</pre>
              <div v-else-if="selectedEntry.imageUrl !== null" class="image-preview"><img :src="selectedEntry.imageUrl" :alt="t('完整图片预览')" /></div>
              <div v-else class="format-preview"><AppIcon name="rich" :size="40" /><p>{{ entryTypeLabel(selectedEntry, language) }}</p><span>{{ t('已保留原始格式，可粘贴到支持此内容的应用。') }}</span></div>
            </div>
            <div class="preview-bottom"><div class="detail-type"><AppIcon :name="selectedEntry.kind" :size="19" /><span>{{ entryTypeLabel(selectedEntry, language) }}</span><span>{{ formatBytes(selectedEntry.byteSize) }}</span></div><div class="detail-time"><span>{{ t('首次记录') }}</span><span>{{ formatTime(selectedEntry.createdAt) }}</span></div><div v-if="selectedEntry.kind === 'image'" class="detail-time"><span>{{ t('图片尺寸') }}</span><span>{{ selectedEntry.width }} × {{ selectedEntry.height }}</span></div><p v-if="selectedEntry.kind === 'rich'" class="format-hint">{{ t('复制时还原原始排版、表格及应用格式。') }}</p><button class="copy-button" :disabled="busy" @click="copyEntry(selectedEntry)"><AppIcon name="copy" :size="17" /><span>{{ selectedEntry.kind === 'file' ? t('复制文件') : t('复制内容') }}</span><kbd>↵</kbd></button></div>
          </template>
          <div v-else class="preview-empty"><div class="preview-watermark"><AppIcon name="clipboard" :size="48" /></div><p>{{ t('让灵感，随手可拾。') }}</p><span>{{ t('选择一条记录查看完整内容') }}</span></div>
        </section>
      </div>

      <footer class="status-bar"><div><span class="footer-dot"></span><span>{{ state === null ? t('读取中') : t('{count} / {limit} 条历史', { count: state.entries.length, limit: state.settings.historyLimit }) }}</span><span class="footer-divider">|</span><button @click="openSettings"><AppIcon name="keyboard" :size="18" /><span>{{ shortcutLabel }}</span><span>{{ t('唤起') }}</span></button></div><div class="keyboard-hints"><span><kbd>↑</kbd><kbd>↓</kbd> {{ t('选择') }}</span><span><kbd>↵</kbd> {{ t('复制') }}</span><span><kbd>esc</kbd> {{ t('隐藏') }}</span></div></footer>
    </main>

    <Transition name="toast"><div v-if="toast !== null" :class="['toast-message', { error: toast.error }]" role="status"><AppIcon :name="toast.error ? 'close' : 'check'" :size="17" />{{ toast.text }}</div></Transition>

    <ImageToolsModal v-if="imageToolsOpen" :language="language" :source="imageSource" @close="imageToolsOpen = false" @saved="onImageSaved" />

    <div v-if="settingsOpen && draftSettings !== null" class="modal-overlay" @click.self="settingsOpen = false; recordingShortcut = null">
      <section class="settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <div class="modal-header"><h2 id="settings-title">{{ t('偏好设置') }}</h2><button class="icon-button" :aria-label="t('关闭设置')" @click="settingsOpen = false; recordingShortcut = null"><AppIcon name="close" /></button></div>
        <div class="settings-tabs" role="tablist"><button role="tab" :aria-selected="settingsTab === 'general'" :class="{ active: settingsTab === 'general' }" @click="settingsTab = 'general'; recordingShortcut = null">{{ t('通用') }}</button><button role="tab" :aria-selected="settingsTab === 'capture'" :class="{ active: settingsTab === 'capture' }" @click="settingsTab = 'capture'; recordingShortcut = null">{{ t('截图与贴图') }}</button><button role="tab" :aria-selected="settingsTab === 'recording'" :class="{ active: settingsTab === 'recording' }" @click="settingsTab = 'recording'; recordingShortcut = null">{{ t('录屏') }}</button></div>
        <div class="settings-panels">
        <div role="tabpanel" :class="{ 'settings-panel-hidden': settingsTab !== 'general' }" :aria-hidden="settingsTab !== 'general'" :inert="settingsTab !== 'general'">
        <div class="setting-row"><div><label for="language">{{ t('语言') }}</label><p>{{ t('保存后立即生效') }}</p></div><select id="language" v-model="draftSettings.language"><option value="zh-CN">简体中文</option><option value="en">English</option></select></div>
        <div class="setting-row"><div><label>{{ t('粘贴浮窗快捷键') }}</label><p>{{ t('在其他应用中弹出历史，选择后直接粘贴') }}</p></div><button :class="['shortcut-recorder', { recording: recordingShortcut === 'shortcut' }]" :title="recordingShortcut === 'shortcut' ? t('请按下快捷键，Esc 取消') : formatShortcut(draftSettings.shortcut)" @click="recordingShortcut = recordingShortcut === 'shortcut' ? null : 'shortcut'"><AppIcon name="keyboard" :size="14" /><span>{{ recordingShortcut === 'shortcut' ? t('请按键…') : formatShortcut(draftSettings.shortcut) }}</span></button></div>
        <div v-if="state !== null" class="setting-row"><div><label>{{ t('直接粘贴权限') }}</label><p>{{ state.accessibilityGranted ? t('已允许辅助功能，可以粘贴到原应用') : t('需要允许辅助功能，才能粘贴到原应用') }}</p></div><button class="text-button" @click="runAction(() => api.openAccessibility())">{{ state.accessibilityGranted ? t('查看权限') : t('开启直接粘贴') }}<AppIcon name="arrow" :size="14" /></button></div>
        <div v-if="state !== null" class="setting-row"><div><label id="open-at-login-label">{{ t('开机启动') }}</label><p id="open-at-login-description">{{ !state.loginItem.supported ? t('打包后可开启') : state.loginItem.requiresApproval ? t('请在系统设置中允许拾贴自动启动') : t('登录 Mac 后在菜单栏后台运行，立即生效') }}</p><button v-if="state.loginItem.requiresApproval" class="text-button login-item-settings" :disabled="busy" @click="runAction(() => api.openLoginItems())">{{ t('打开登录项设置') }}<AppIcon name="arrow" :size="14" /></button></div><button class="setting-switch" type="button" role="switch" aria-labelledby="open-at-login-label" aria-describedby="open-at-login-description" :aria-checked="state.loginItem.openAtLogin" :disabled="busy || !state.loginItem.supported" @click="toggleOpenAtLogin"><span></span></button></div>
        <div class="setting-row"><div><label for="history-limit">{{ t('历史数量上限') }}</label><p>{{ t('10～5000 条，置顶记录也计入总量') }}</p></div><input id="history-limit" v-model.number="draftSettings.historyLimit" type="number" min="10" max="5000" step="10" /></div>
        <div class="setting-note"><AppIcon name="pin" :size="17" /><p>{{ t('达到上限后，自动移除最旧的未置顶记录。降低上限会立即清理多余历史，置顶记录会保留。') }}</p></div>
        <div class="setting-row data-row"><div><label>{{ t('本地数据') }}</label><p>{{ t('历史内容和文件副本仅保存在本机') }}</p></div><button class="text-button" @click="runAction(() => api.openDataDirectory())"><AppIcon name="folder" :size="17" />{{ t('打开目录') }}</button></div>
        </div>
        <div role="tabpanel" :class="{ 'settings-panel-hidden': settingsTab !== 'capture' }" :aria-hidden="settingsTab !== 'capture'" :inert="settingsTab !== 'capture'">
          <div class="setting-row"><div><label>{{ t('截图快捷键') }}</label><p>{{ t('按快捷键框选屏幕，标注后复制、保存或贴图') }}</p></div><button :class="['shortcut-recorder', { recording: recordingShortcut === 'screenshotShortcut' }]" :title="recordingShortcut === 'screenshotShortcut' ? t('请按下快捷键，Esc 取消') : formatShortcut(draftSettings.screenshotShortcut)" @click="recordingShortcut = recordingShortcut === 'screenshotShortcut' ? null : 'screenshotShortcut'"><AppIcon name="keyboard" :size="14" /><span>{{ recordingShortcut === 'screenshotShortcut' ? t('请按键…') : formatShortcut(draftSettings.screenshotShortcut) }}</span></button></div>
          <div v-if="state !== null" class="setting-row"><div><label>{{ t('屏幕录制权限') }}</label><p>{{ state.screenCaptureGranted ? t('已允许屏幕录制，可以开始截图') : t('允许后才能读取屏幕画面') }}</p></div><button class="text-button" @click="runAction(() => api.openScreenCapturePermissions())">{{ state.screenCaptureGranted ? t('查看权限') : t('去授权') }}<AppIcon name="arrow" :size="14" /></button></div>
          <div class="setting-row"><div><label>{{ t('截图保存位置') }}</label><p class="screenshot-directory" :title="draftSettings.screenshotDirectory">{{ draftSettings.screenshotDirectory }}</p></div><button class="text-button" @click="runAction(async () => { const directory = await api.chooseScreenshotDirectory(); if (directory !== null) draftSettings!.screenshotDirectory = directory })"><AppIcon name="folder" :size="17" />{{ t('选择文件夹') }}</button></div>
          <div class="setting-row"><div><label id="screenshot-history-label">{{ t('自动加入历史') }}</label><p>{{ t('复制截图后保存到图片历史') }}</p></div><button class="setting-switch" type="button" role="switch" aria-labelledby="screenshot-history-label" :aria-checked="draftSettings.screenshotToHistory" @click="draftSettings.screenshotToHistory = !draftSettings.screenshotToHistory"><span></span></button></div>
          <p class="screenshot-settings-note">{{ t('修改截图设置后点击保存生效') }}</p>
        </div>
        <div role="tabpanel" :class="{ 'settings-panel-hidden': settingsTab !== 'recording' }" :aria-hidden="settingsTab !== 'recording'" :inert="settingsTab !== 'recording'">
          <div v-for="row in recordingShortcutRows" :key="row.key" class="setting-row">
            <div><label :id="row.key">{{ t(row.label) }}</label><p>{{ t(row.description) }}</p></div>
            <button :class="['shortcut-recorder', { recording: recordingShortcut === row.key }]" :aria-labelledby="row.key"
              :title="recordingShortcut === row.key ? t('请按下快捷键，Esc 取消') : formatShortcut(draftSettings[row.key])"
              @click="recordingShortcut = recordingShortcut === row.key ? null : row.key">
              <AppIcon name="keyboard" :size="14" /><span>{{ recordingShortcut === row.key ? t('请按键…') : formatShortcut(draftSettings[row.key]) }}</span>
            </button>
          </div>
        </div>
        </div>
        <div class="modal-actions"><button class="secondary-button" @click="settingsOpen = false; recordingShortcut = null">{{ t('取消') }}</button><button class="primary-button" :disabled="busy || recordingShortcut !== null" @click="saveSettings">{{ t('保存设置') }}</button></div>
      </section>
    </div>

    <div v-if="clearOpen" class="modal-overlay" @click.self="clearOpen = false"><section class="confirm-modal" role="alertdialog" aria-modal="true" aria-labelledby="clear-title"><div class="confirm-icon"><AppIcon name="trash" :size="24" /></div><h2 id="clear-title">{{ t('清空全部历史？') }}</h2><p>{{ t('将删除全部历史和置顶记录，') }}<br />{{ t('同时移除本地图片、格式数据和文件副本。此操作无法撤销。') }}</p><div class="modal-actions"><button class="secondary-button" @click="clearOpen = false">{{ t('保留历史') }}</button><button class="danger-button" :disabled="busy" @click="clearHistory">{{ t('确认清空') }}</button></div></section></div>
  </div>
</template>
