<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { AppLanguage, CaptureSelection } from '../../shared/types'
import { TABLE_MAX_CELLS, TABLE_MAX_COLUMNS, TABLE_MAX_ROWS } from '../../shared/capture-table'
import { translate, translateError, type MessageKey, type MessageValues } from '../../shared/i18n'
import AppIcon from './AppIcon.vue'

// 表格编辑只存在于当前截图中，识别和导出均不会自动写入历史。
const props = defineProps<{ selection: CaptureSelection; language: AppLanguage; maxHeight: number }>()
const emit = defineEmits<{ close: []; resize: [height: number] }>()
const api = window.clipboardApi
const panel = ref<HTMLElement | null>(null)
const cells = ref<string[][]>([])
const selected = ref<{ row: number; column: number } | null>(null)
const gridDetected = ref(false)
const recognizing = ref(false)
const changed = ref(false)
const failure = ref<string | null>(null)
const copying = ref(false)
const saving = ref(false)
const copied = ref(false)
const saved = ref(false)
let revision = 0
let observer: ResizeObserver | null = null
const t = (key: MessageKey, values?: MessageValues): string => translate(props.language, key, values)
const columns = computed(() => cells.value.length === 0 ? 0 : cells.value[0].length)
const busy = computed(() => recognizing.value || saving.value || copying.value)
const canOutput = computed(() => !busy.value && cells.value.some(row => row.some(value => value.trim().length > 0)))
const canAddRow = computed(() => !busy.value && cells.value.length > 0 && cells.value.length < TABLE_MAX_ROWS && (cells.value.length + 1) * columns.value <= TABLE_MAX_CELLS)
const canAddColumn = computed(() => !busy.value && columns.value > 0 && columns.value < TABLE_MAX_COLUMNS && cells.value.length * (columns.value + 1) <= TABLE_MAX_CELLS)

function showFailure(reason: unknown): void {
  const message = reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : '截图失败'
  failure.value = translateError(props.language, message)
}

// 拉伸或移动选区后立即清空旧表格；迟到识别不能回填或被复制。
watch(() => [props.selection.x, props.selection.y, props.selection.width, props.selection.height], () => {
  revision++
  cells.value = []
  selected.value = null
  changed.value = true
  failure.value = null
}, { flush: 'sync' })
watch(cells, () => { copied.value = false; saved.value = false }, { deep: true, flush: 'sync' })

async function recognize(): Promise<void> {
  if (busy.value) return
  const request = ++revision
  recognizing.value = true
  changed.value = false
  cells.value = []
  selected.value = null
  failure.value = null
  try {
    const result = await api.recognizeCaptureTable({ ...props.selection })
    if (request !== revision) return
    cells.value = result.cells
    gridDetected.value = result.gridDetected
  } catch (reason) { if (request === revision) showFailure(reason) }
  finally { recognizing.value = false }
}

// 校正识别出的行列数量，删除前以当前聚焦单元格确定目标。
function addRow(): void { if (canAddRow.value) cells.value.push(Array.from({ length: columns.value }, () => '')) }
function addColumn(): void { if (canAddColumn.value) cells.value.forEach(row => row.push('')) }
function removeRow(): void {
  if (busy.value || selected.value === null || cells.value.length <= 1) return
  cells.value.splice(selected.value.row, 1)
  selected.value = null
}
function removeColumn(): void {
  if (busy.value || selected.value === null || columns.value <= 1) return
  const column = selected.value.column
  cells.value.forEach(row => row.splice(column, 1))
  selected.value = null
}

// 复制后可直接在 Excel 中粘贴为单元格，不结束截图。
async function copyTable(): Promise<void> {
  if (!canOutput.value) return
  const request = revision
  copying.value = true
  failure.value = null
  try {
    await api.copyCaptureTable(cells.value.map(row => [...row]))
    if (request === revision) copied.value = true
  } catch (reason) { if (request === revision) showFailure(reason) }
  finally { copying.value = false }
}

// 取消系统保存面板或写入失败时保留用户的全部编辑。
async function saveTable(): Promise<void> {
  if (!canOutput.value) return
  const request = revision
  saving.value = true
  failure.value = null
  saved.value = false
  try {
    const result = await api.saveCaptureTable(cells.value.map(row => [...row]))
    if (request === revision) saved.value = result
  } catch (reason) { if (request === revision) showFailure(reason) }
  finally { saving.value = false }
}

onMounted(() => {
  observer = new ResizeObserver(() => { if (panel.value !== null) emit('resize', panel.value.getBoundingClientRect().height) })
  observer.observe(panel.value!)
  void recognize()
})
onBeforeUnmount(() => { revision++; observer?.disconnect() })
</script>

<template>
  <section ref="panel" class="capture-tool-options capture-table-panel" :style="{ maxHeight: `${maxHeight}px` }" :aria-label="t('表格转 Excel')" @pointerdown.stop @dblclick.stop @keydown.stop @keydown.esc.prevent="emit('close')">
    <header class="capture-table-header">
      <span><AppIcon name="table-excel" :size="16" />{{ t('表格转 Excel') }}</span>
      <div><button :disabled="busy" @click="recognize">{{ t('重新识别') }}</button><button :aria-label="t('关闭')" :title="t('关闭')" @click="emit('close')"><AppIcon name="close" :size="16" /></button></div>
    </header>
    <p v-if="recognizing && !changed" class="capture-table-status" role="status">{{ t('正在识别表格…') }}</p>
    <p v-else-if="changed" class="capture-table-status">{{ t('选区已改变，请重新识别。') }}</p>
    <p v-if="failure !== null" class="capture-table-error" role="alert">{{ failure }}</p>
    <template v-if="cells.length > 0">
      <div class="capture-table-actions">
        <span>{{ t('{rows} 行 × {columns} 列', { rows: cells.length, columns }) }}</span>
        <div><button :disabled="!canAddRow" @click="addRow">{{ t('添加行') }}</button><button :disabled="!canAddColumn" @click="addColumn">{{ t('添加列') }}</button><button :disabled="busy || selected === null || cells.length <= 1" @click="removeRow">{{ t('删除所选行') }}</button><button :disabled="busy || selected === null || columns <= 1" @click="removeColumn">{{ t('删除所选列') }}</button></div>
      </div>
      <div class="capture-table-scroll">
        <table><thead><tr><th></th><th v-for="column in columns" :key="column" scope="col">{{ column }}</th></tr></thead>
          <tbody><tr v-for="(row, rowIndex) in cells" :key="rowIndex"><th scope="row">{{ rowIndex + 1 }}</th><td v-for="(_, columnIndex) in row" :key="columnIndex" :class="{ selected: selected?.row === rowIndex && selected?.column === columnIndex }"><textarea v-model="cells[rowIndex][columnIndex]" rows="1" maxlength="4000" spellcheck="false" :disabled="busy" :aria-label="t('第 {row} 行第 {column} 列', { row: rowIndex + 1, column: columnIndex + 1 })" @focus="selected = { row: rowIndex, column: columnIndex }"></textarea></td></tr></tbody>
        </table>
      </div>
      <p class="capture-table-note">{{ gridDetected ? t('已识别网格，可编辑后导出') : t('按文字位置分列，请核对后导出') }}</p>
      <footer class="capture-table-footer"><span role="status">{{ saved ? t('Excel 已保存') : '' }}</span><div><button :disabled="!canOutput" @click="copyTable"><AppIcon :name="copied ? 'check' : 'copy'" :size="14" />{{ copied ? t('已复制') : t('复制表格') }}</button><button :disabled="!canOutput" @click="saveTable"><AppIcon name="save" :size="14" />{{ saving ? t('正在导出…') : t('导出 Excel') }}</button></div></footer>
    </template>
  </section>
</template>

<style scoped>
.capture-table-panel{display:flex;flex-direction:column;gap:8px;padding:12px!important;min-height:0;overflow:hidden;background:#fff!important;color:#373737;cursor:default;font-size:12px;user-select:text}
.capture-table-header,.capture-table-header>span,.capture-table-header>div,.capture-table-actions,.capture-table-actions>div,.capture-table-footer,.capture-table-footer>div,.capture-table-footer button{display:flex;align-items:center}
.capture-table-header{justify-content:space-between;gap:8px;flex-shrink:0}.capture-table-header>span{gap:5px;font-weight:600}.capture-table-header>div{gap:7px}
.capture-table-panel button{border:0;border-radius:4px;padding:4px 6px;background:transparent;color:#666;font-size:11px;white-space:nowrap}.capture-table-panel button:hover{background:#eee}.capture-table-panel button:disabled{opacity:.4;cursor:default}
.capture-table-status{margin:12px 0;color:#777;line-height:1.7;white-space:normal;text-align:center}.capture-table-error{margin:0;color:#b55a4d;line-height:1.6;white-space:normal;flex-shrink:0}
.capture-table-actions{justify-content:space-between;gap:5px;flex-shrink:0;flex-wrap:wrap}.capture-table-actions>span{font-size:11px;color:#777}.capture-table-actions>div{gap:1px;flex-wrap:wrap}
.capture-table-scroll{min-height:30px;max-height:220px;overflow:auto;border:1px solid #e5e5e5;flex:1 1 auto;overscroll-behavior:contain}.capture-table-scroll::-webkit-scrollbar{width:3px;height:3px}.capture-table-scroll::-webkit-scrollbar-thumb{background:#dee0e1;border-radius:3px}.capture-table-scroll::-webkit-scrollbar-corner{background:transparent}
table{border-collapse:separate;border-spacing:0;min-width:100%;font-size:12px}th{background:#f6f6f6;color:#888;font-size:10px;font-weight:400;min-width:26px;height:23px}thead th{position:sticky;top:0;z-index:1}tbody th{position:sticky;left:0;z-index:1}th,td{border-right:1px solid #ececec;border-bottom:1px solid #ececec;padding:0}td{min-width:100px;vertical-align:top;background:#fff}.selected{background:#fafafa}
.capture-table-panel textarea{display:block;width:100%;min-width:98px;max-width:200px;min-height:27px;max-height:100px;field-sizing:content;resize:none;border:0;border-radius:0;outline:none;box-shadow:none;padding:5px 7px;font:12px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#373737;background:transparent;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}.capture-table-panel textarea:focus{outline:none;box-shadow:none}.capture-table-panel textarea:disabled{opacity:.6}
.capture-table-note{margin:0;color:#999;font-size:10px;line-height:1.5;white-space:normal;flex-shrink:0}.capture-table-footer{justify-content:space-between;gap:8px;flex-shrink:0}.capture-table-footer>span{font-size:11px;color:#777}.capture-table-footer>div{gap:6px}.capture-table-footer button{gap:4px;background:#f2f2f2;color:#444}
</style>
