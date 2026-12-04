<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch, type CSSProperties } from 'vue'
import type { CaptureSession, ScreenshotOutput } from '../../shared/types'
import { translate, translateError, type MessageKey, type MessageValues } from '../../shared/i18n'
import { annotationTextStyle, clamp, DEFAULT_TEXT_STYLE, drawAnnotation, moveRect, moveTextAnnotation, pixelRect, rectBetween, resizeRect, resizeTextAnnotation, rotatePoint, rotateTextAnnotation, textAnnotationBounds, type Annotation, type ArrowStyle, type CaptureRect, type DrawingTool, type EditorTool, type MosaicMode, type Point, type ShapeTool, type TextResizeHandle, type TextStyle } from '../utils/capture'
import AppIcon from './AppIcon.vue'
import CaptureSumPanel from './CaptureSumPanel.vue'
import CaptureTranslationPanel from './CaptureTranslationPanel.vue'
import CaptureTextExtractionPanel from './CaptureTextExtractionPanel.vue'
import CaptureTablePanel from './CaptureTablePanel.vue'

// 一次会话只持有当前屏幕的冻结图像和标注，结束即释放。
const api = window.clipboardApi
const session = ref<CaptureSession | null>(null)
const surface = ref<HTMLElement | null>(null)
// 截图背景独立等待解码，避免窗口显示后才从黑底切换到屏幕图像。
const backgroundImage = ref<HTMLImageElement | null>(null)
const layer = ref<HTMLCanvasElement | null>(null)
const selection = ref<CaptureRect | null>(null)
const tool = ref<EditorTool>('select')
// 形状共用一个工具入口，切换工具后保留上次选择的面、矩形或圆形。
const shapeTool = ref<ShapeTool>('rectangle')
const isShapeTool = computed(() => tool.value === 'filled-rectangle' || tool.value === 'rectangle' || tool.value === 'ellipse')
// 每种工具默认使用红色，独立记忆颜色和粗细，切换工具时不互相覆盖。
const toolStyles = reactive<Record<DrawingTool, { color: string; size: number }>>({
  'filled-rectangle': { color: '#ff0000', size: 3 },
  rectangle: { color: '#ff0000', size: 3 }, ellipse: { color: '#ff0000', size: 3 },
  arrow: { color: '#ff0000', size: 3 }, pen: { color: '#ff0000', size: 3 },
  text: { color: '#ff0000', size: 3 }, mosaic: { color: '#ff0000', size: 24 }
})
const activeStyle = computed(() => toolStyles[showTextOptions.value ? 'text' : tool.value === 'select' ? 'rectangle' : tool.value])
const color = computed({ get: () => activeStyle.value.color, set: (value: string) => { activeStyle.value.color = value } })
const size = computed({ get: () => activeStyle.value.size, set: (value: number) => { activeStyle.value.size = value } })
const arrowStyle = ref<ArrowStyle>('small-arrow')
// 图标选择器只在展开时显示四种线条，空间不足时向上展开。
const arrowOptionsOpen = ref(false)
const arrowMenuAbove = ref(false)
const arrowSelect = ref<HTMLElement | null>(null)
const arrowSelectButton = ref<HTMLButtonElement | null>(null)
// 马赛克默认矩形框选，也可切换为单点或连续涂抹。
const mosaicMode = ref<MosaicMode>('area')
const history = ref<Annotation[][]>([[]])
const historyIndex = ref(0)
const pending = ref<Annotation | null>(null)
// 只有重新框选时进入取色界面，调整已有选区和绘制时保留工具面板。
const selectingRange = ref(false)
// 合计独立于绘图工具，原图识别不会修改标注或截图内容。
const sumOpen = ref(false)
const sumHighlight = ref<CaptureRect | null>(null)
const sumPanelHeight = ref(170)
// 翻译与合计共用工具栏展开区域，截图始终保持打开。
const translationOpen = ref(false)
const translationPanelHeight = ref(200)
// 提取文字独立于翻译，改选区后可在原截图中重新识别。
const extractionOpen = ref(false)
const extractionPanelHeight = ref(240)
// 表格预览与其他识别工具互斥，按内容高度展开并限制在当前屏幕内。
const tableOpen = ref(false)
const tablePanelHeight = ref(280)
// 工具名称在截图内直接提示，不依赖系统 title 的显示延迟。
const toolbarTooltip = ref<{ text: string; x: number; y: number } | null>(null)
const toolbarTooltipElement = ref<HTMLElement | null>(null)
let tooltipButton: HTMLButtonElement | null = null
const busy = ref(false)
const error = ref<string | null>(null)
const ready = ref(false)
// 取色从冻结原图读取像素，不包含遮罩、边框和工具栏。
const cursor = ref<Point>({ x: 0, y: 0 })
const colorFormat = ref<'hex' | 'rgb'>('hex')
const sampledColor = ref({ r: 0, g: 0, b: 0 })
const magnifier = ref<HTMLCanvasElement | null>(null)
// 使用实际面板尺寸定位，避免中英文高度差使悬浮框离鼠标过远。
const magnifierPanel = ref<HTMLElement | null>(null)
const helpPanel = ref<HTMLElement | null>(null)
// 隐藏提示时保留原有范围，鼠标移出后可以稳定恢复，不影响下方框选。
const helpHidden = computed(() => {
  const bounds = helpPanel.value?.getBoundingClientRect()
  return bounds !== undefined && inside(cursor.value, bounds)
})
const samplingImage = document.createElement('canvas')
let samplingContext: CanvasRenderingContext2D | null = null
let sampleFrame = 0
// 文字草稿直接显示在画布上，提交时替换原文字，保留可撤销的历史快照。
const textDraft = ref<Annotation | null>(null)
// 矩形编辑只在松手时提交一次撤销记录。
const selectedRectangle = ref<Annotation | null>(null)
const rectanglePreview = ref<Annotation | null>(null)
const rectangleDragCursor = ref<string>()
let rectangleDrag: { start: Point; original: Annotation; handle: string | undefined; pointerId: number } | null = null
const rectangleBox = computed(() => {
  const item = rectanglePreview.value ?? selectedRectangle.value
  return item !== null && annotations.value.includes(selectedRectangle.value!) ? rectBetween(item.points[0], item.points[1]) : null
})
function beginRectangleEdit(event: PointerEvent, item: Annotation, handle?: string): void {
  if (busy.value || event.button !== 0 || rectangleDrag !== null) return
  event.preventDefault()
  selectedRectangle.value = item
  rectangleDrag = { start: point(event), original: item, handle, pointerId: event.pointerId }
  rectangleDragCursor.value = handle === undefined ? 'move' :
    ({ nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize', n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize' } as Record<string, string>)[handle]
  surface.value?.setPointerCapture(event.pointerId)
}

const selectedTextId = ref<string | null>(null)
const textStyle = ref<TextStyle>({ ...DEFAULT_TEXT_STYLE })
const textInput = ref<HTMLTextAreaElement | null>(null)
// 标注、提取文字及表格输入框共用系统输入状态，避免重复激活窗口。
let textInputActive = false
const movingText = ref<Annotation | null>(null)
const textMeasureContext = document.createElement('canvas').getContext('2d')!
// 文字移动、缩放和旋转都先预览，松开指针时只写入一次撤销历史。
let textDrag: { id: string; pointerId: number; mode: 'move' | 'rotate' | TextResizeHandle; start: Point; original: Annotation; moved: boolean } | null = null
let drag: { start: Point; original: CaptureRect | null; mode: string; moved?: boolean } | null = null
const t = (message: MessageKey, values?: MessageValues): string => translate(session.value === null ? 'zh-CN' : session.value.language, message, values)
const annotations = computed(() => history.value[historyIndex.value])
const showTextOptions = computed(() => tool.value === 'text' || selectedTextId.value !== null)
const textObjects = computed(() => annotations.value.filter(value => value.tool === 'text' && (textDraft.value === null || value.id !== textDraft.value.id)).map(value => movingText.value !== null && movingText.value.id === value.id ? movingText.value : value))
const selectedText = computed(() => movingText.value ?? textDraft.value ?? annotations.value.find(value => value.id === selectedTextId.value) ?? null)
const textResizeHandles: TextResizeHandle[] = ['nw', 'sw', 'se']
// 形状子选项只在工具面板内显示，主工具栏保留一个组合图标。
const shapeStyles = [{ id: 'filled-rectangle', label: '面' }, { id: 'rectangle', label: '矩形' }, { id: 'ellipse', label: '圆形' }] as const
const arrowStyles: { id: ArrowStyle; icon: string; label: MessageKey }[] = [
  { id: 'line', icon: 'stroke-line', label: '直线' }, { id: 'small-arrow', icon: 'stroke-small-arrow', label: '小箭头' },
  { id: 'large-arrow', icon: 'stroke-large-arrow', label: '大箭头' }, { id: 'outline-arrow', icon: 'stroke-outline-arrow', label: '空心大箭头' }
]
const selectedArrowStyle = computed(() => arrowStyles.find(value => value.id === arrowStyle.value)!)
// 字体来自系统，不下载字体或引入新的编辑器依赖。
const textFonts = [
  { label: '系统默认', value: DEFAULT_TEXT_STYLE.fontFamily }, { label: '苹方', value: '"PingFang SC", sans-serif' },
  { label: '宋体', value: '"Songti SC", serif' }, { label: '黑体', value: '"Heiti SC", sans-serif' },
  { label: 'Arial', value: 'Arial, sans-serif' }, { label: 'Helvetica', value: 'Helvetica, sans-serif' },
  { label: 'Times New Roman', value: '"Times New Roman", serif' }, { label: 'Courier New', value: '"Courier New", monospace' }
]
const scale = computed(() => session.value === null ? { x: 1, y: 1 } : { x: session.value.width / session.value.displayWidth, y: session.value.height / session.value.displayHeight })
const hoveredWindow = computed<CaptureRect | null>(() => {
  if (session.value === null) return null
  const window = session.value.windows.find(value => inside(cursor.value, value))
  return window === undefined ? { x: 0, y: 0, width: session.value.displayWidth, height: session.value.displayHeight } : window
})
const outlinedRect = computed(() => selection.value ?? hoveredWindow.value)
const outlinedPixels = computed(() => outlinedRect.value === null ? null : pixelRect(outlinedRect.value, scale.value.x, scale.value.y))
const picking = computed(() => ready.value && (selection.value === null || selectingRange.value))
const samplePosition = computed(() => ({
  x: clamp(Math.floor(cursor.value.x * scale.value.x), 0, (session.value?.width ?? 1) - 1),
  y: clamp(Math.floor(cursor.value.y * scale.value.y), 0, (session.value?.height ?? 1) - 1)
}))
const hexColor = computed(() => `#${[sampledColor.value.r, sampledColor.value.g, sampledColor.value.b].map(value => value.toString(16).padStart(2, '0')).join('')}`)
const sampledValue = computed(() => colorFormat.value === 'hex' ? hexColor.value : `rgb(${sampledColor.value.r}, ${sampledColor.value.g}, ${sampledColor.value.b})`)
// 各工具共用两排二十色预设，自定义颜色仍通过左侧色块选择。
const palette = [
  '#000000', '#808080', '#800000', '#ff0000', '#ff8040', '#ffff00', '#22b14c', '#00a2e8', '#3f48cc', '#a349a4',
  '#ffffff', '#c0c0c0', '#b97a57', '#ffaec9', '#ffc90e', '#efe4b0', '#b5e61d', '#99d9ea', '#7092be', '#c8bfe7'
]
const tools: { id: EditorTool | 'shape'; icon: string; label: MessageKey }[] = [
  { id: 'shape', icon: 'shapes', label: '形状' },
  { id: 'arrow', icon: 'draw-arrow', label: '箭头' },
  { id: 'pen', icon: 'pen', label: '画笔' }, { id: 'mosaic', icon: 'mosaic', label: '马赛克' },
  { id: 'text', icon: 'text', label: '文字' }
]
const handles = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']
const selectionStyle = computed(() => outlinedRect.value === null ? {} : { left: `${outlinedRect.value.x}px`, top: `${outlinedRect.value.y}px`, width: `${outlinedRect.value.width}px`, height: `${outlinedRect.value.height}px` })
// 结果面板为主栏、间距和屏幕边缘留出空间，避免整组超出屏幕。
const sumPanelMaxHeight = computed(() => Math.max(80, Math.min(340, innerHeight - 64)))
// 只有实际展开属性或结果面板时，才将其高度计入整组定位。
const toolbarOptionsVisible = computed(() => sumOpen.value || translationOpen.value || extractionOpen.value || tableOpen.value || showTextOptions.value || isShapeTool.value || ['pen', 'arrow', 'mosaic'].includes(tool.value))
// 绘图属性栏统一为 36 像素，结果面板继续使用各自测量的实际高度。
const toolbarOptionsHeight = computed(() => sumOpen.value ? Math.min(sumPanelHeight.value, sumPanelMaxHeight.value) : translationOpen.value ? Math.min(translationPanelHeight.value, sumPanelMaxHeight.value) : extractionOpen.value ? Math.min(extractionPanelHeight.value, sumPanelMaxHeight.value) : tableOpen.value ? Math.min(tablePanelHeight.value, sumPanelMaxHeight.value) : 36)
// 主栏与属性栏作为一组移动：底部放不下整组时，一起移到选区上方。
const toolbarLayout = computed(() => {
  if (selection.value === null) return { top: 8, optionsAbove: false }
  const extra = toolbarOptionsVisible.value ? toolbarOptionsHeight.value + 6 : 0
  const below = selection.value.y + selection.value.height + 8
  if (below + 42 + extra <= innerHeight - 8) return { top: below, optionsAbove: false }
  return { top: clamp(selection.value.y - 50, 8 + extra, innerHeight - 50), optionsAbove: toolbarOptionsVisible.value }
})
const toolbarTop = computed(() => toolbarLayout.value.top)
const toolbarOptionsAbove = computed(() => toolbarLayout.value.optionsAbove)
const toolbarOptionsTop = computed(() => toolbarOptionsAbove.value ? toolbarTop.value - toolbarOptionsHeight.value - 6 : toolbarTop.value + 48)
const toolbarStyle = computed(() => {
  if (selection.value === null || session.value === null) return {}
  const width = Math.min(538, session.value.displayWidth - 16)
  return { width: `${width}px`, left: `${clamp(selection.value.x + selection.value.width - width, 8, session.value.displayWidth - width - 8)}px`, top: `${toolbarTop.value}px`, '--capture-options-top': `${toolbarOptionsTop.value - toolbarTop.value - 1}px` }
})
const magnifierStyle = computed(() => {
  if (magnifierPanel.value === null) return {}
  const { width, height } = magnifierPanel.value.getBoundingClientRect()
  const margin = 14
  const right = cursor.value.x + 22, left = cursor.value.x - width - 22
  const below = cursor.value.y + 22, above = cursor.value.y - height - 22
  const horizontal = right + width <= innerWidth - margin ? [right, left] : [left, right]
  const vertical = below + height <= innerHeight - margin ? [below, above] : [above, below]
  const candidates = vertical.flatMap(y => horizontal.map(x => ({
    x: clamp(x, margin, Math.max(margin, innerWidth - width - margin)),
    y: clamp(y, margin, Math.max(margin, innerHeight - height - margin))
  })))
  // 提示已隐藏时不再避让其旧范围；所有候选都紧邻鼠标，不回退到屏幕角落。
  const help = helpHidden.value ? undefined : helpPanel.value?.getBoundingClientRect()
  const position = candidates.find(value => !(help !== undefined && value.x < help.right && value.x + width > help.left && value.y < help.bottom && value.y + height > help.top)) ?? candidates[0]
  return { left: `${position.x}px`, top: `${position.y}px` }
})

function localizedCaptureError(reason: unknown): string {
  const message = (reason instanceof Error ? reason.message : t('截图失败')).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
  return translateError(session.value === null ? 'zh-CN' : session.value.language, message)
}
function showError(reason: unknown): void { error.value = localizedCaptureError(reason) }

// 进入文字编辑时允许系统显示候选框，退出后恢复截图的覆盖层级。
function setTextInputActive(active: boolean): void {
  if (textInputActive === active) return
  textInputActive = active
  void api.setCaptureTextInput(active).catch(showError)
}

// 输入框之间移动保留文字状态，转向画布或按钮时恢复截图层级。
function onTextInputFocus(event: FocusEvent): void { setTextInputActive(event.target instanceof HTMLTextAreaElement) }
function onTextInputBlur(event: FocusEvent): void { if (!(event.relatedTarget instanceof HTMLTextAreaElement)) setTextInputActive(false) }

function commit(next: Annotation[]): void {
  history.value = [...history.value.slice(0, historyIndex.value + 1), next]
  if (history.value.length > 100) history.value.shift()
  historyIndex.value = history.value.length - 1
}

function undo(): void { selectedRectangle.value = null; finishText(); if (historyIndex.value > 0) historyIndex.value-- }
function redo(): void { selectedRectangle.value = null; finishText(); if (historyIndex.value < history.value.length - 1) historyIndex.value++ }
function clearAnnotations(): void { textDraft.value = null; selectedTextId.value = null; if (annotations.value.length > 0) commit([]) }

// 未修改的文字不新增历史；清空已有文字会删除该文字对象。
function finishText(): void {
  const draft = textDraft.value
  if (draft === null) return
  const index = annotations.value.findIndex(value => value.id === draft.id)
  if (draft.text.trim().length > 0) {
    const value = copyText(draft)
    if (index < 0) commit([...annotations.value, value])
    else if (JSON.stringify(annotations.value[index]) !== JSON.stringify(value)) commit(annotations.value.map((item, position) => position === index ? value : item))
  } else {
    if (index >= 0) commit(annotations.value.filter(value => value.id !== draft.id))
    selectedTextId.value = null
  }
  textDraft.value = null
  setTextInputActive(false)
}

function copyText(value: Annotation): Annotation { return { ...value, points: value.points.map(point => ({ ...point })), textStyle: { ...annotationTextStyle(value) } } }

function editText(value: Annotation): void {
  finishText()
  selectedTextId.value = value.id!
  textDraft.value = copyText(value)
  textStyle.value = { ...annotationTextStyle(value) }
  color.value = value.color
  tool.value = 'text'
  void nextTick(() => {
    if (textDraft.value === null || textDraft.value.id !== value.id || textInput.value === null) return
    setTextInputActive(true)
    textInput.value.focus()
    textInput.value.setSelectionRange(value.text.length, value.text.length)
  })
}

// 文本框没有背景和额外内边距，光标位置就是鼠标点击的画布位置。
function startText(start: Point, rect: CaptureRect): void {
  const origin = { x: clamp(start.x, rect.x, Math.max(rect.x, rect.x + rect.width - 2)), y: clamp(start.y, rect.y, Math.max(rect.y, rect.y + rect.height - textStyle.value.fontSize * 1.35)) }
  editText({ id: crypto.randomUUID(), tool: 'text', color: color.value, size: size.value, points: [origin], text: '', textStyle: { ...textStyle.value }, rotation: 0 })
}

// 文字内容在选区内裁剪，操作框则使用屏幕坐标，保证边缘控制按钮可点击。
function textObjectStyle(value: Annotation, relativeToSelection = true): CSSProperties {
  const appearance = annotationTextStyle(value)
  const bounds = textAnnotationBounds(textMeasureContext, value)
  return { left: `${bounds.x - (relativeToSelection ? selection.value!.x : 0)}px`, top: `${bounds.y - (relativeToSelection ? selection.value!.y : 0)}px`, width: `${bounds.width}px`, height: `${bounds.height}px`, transform: `rotate(${value.rotation ?? 0}deg)`, transformOrigin: 'center', color: value.color, fontFamily: appearance.fontFamily, fontSize: `${appearance.fontSize}px`, lineHeight: `${appearance.fontSize * 1.35}px`, fontWeight: appearance.bold ? 700 : 400, fontStyle: appearance.italic ? 'italic' : 'normal', textDecoration: appearance.underline ? 'underline' : 'none', pointerEvents: relativeToSelection && (tool.value === 'select' || tool.value === 'text') ? 'auto' : 'none' }
}

// 控制点随文字旋转，旋转按钮位于上边框中央；屏幕边缘保留按钮半径。
function textControlPointStyle(value: Annotation, handle: TextResizeHandle | 'ne' | 'rotate'): CSSProperties {
  const rect = textAnnotationBounds(textMeasureContext, value)
  const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
  const local = handle === 'rotate' ? { x: center.x, y: rect.y } : { x: rect.x + (handle.includes('e') ? rect.width : 0), y: rect.y + (handle.includes('s') ? rect.height : 0) }
  const position = rotatePoint(local, center, value.rotation ?? 0)
  return { left: `${clamp(position.x, 12, innerWidth - 12)}px`, top: `${clamp(position.y, 12, innerHeight - 12)}px` }
}

// 属性修改实时应用到草稿或选中文字，文字颜色同时作为下一次输入的默认色。
function updateSelectedText(values: { color?: string; textStyle?: TextStyle }): void {
  if (textDraft.value !== null) { textDraft.value = { ...textDraft.value, ...values }; return }
  const selected = annotations.value.find(value => value.id === selectedTextId.value)
  if (selected === undefined) return
  const next = { ...selected, ...values }
  if (JSON.stringify(next) !== JSON.stringify(selected)) commit(annotations.value.map(value => value.id === selected.id ? next : value))
}
function changeTextStyle(values: Partial<TextStyle>): void {
  if (values.fontSize !== undefined && (!Number.isFinite(values.fontSize) || values.fontSize < 8 || values.fontSize > 144)) return
  textStyle.value = { ...textStyle.value, ...values }
  updateSelectedText({ textStyle: { ...textStyle.value } })
}
watch(color, value => { if (showTextOptions.value) updateSelectedText({ color: value }) }, { flush: 'sync' })
// 撤销、重做后同步选中文字的属性，工具栏始终反映当前画布状态。
watch(annotations, () => {
  if (textDraft.value !== null || selectedTextId.value === null) return
  const selected = annotations.value.find(value => value.id === selectedTextId.value)
  if (selected === undefined) { selectedTextId.value = null; return }
  textStyle.value = { ...annotationTextStyle(selected) }
  color.value = selected.color
}, { flush: 'post' })

function onTextPointerDown(event: PointerEvent, value: Annotation): void {
  onTextTransformDown(event, value, 'move')
}

// 提交正在输入的草稿后再变换，避免缩放、旋转时生成重叠文字或丢失输入。
function onTextTransformDown(event: PointerEvent, value: Annotation, mode: 'move' | 'rotate' | TextResizeHandle): void {
  if (event.button !== 0 || busy.value || value.id === undefined) return
  event.preventDefault()
  finishText()
  const original = annotations.value.find(item => item.id === value.id)
  if (original === undefined) return
  selectedTextId.value = value.id
  textStyle.value = { ...annotationTextStyle(original) }
  color.value = original.color
  textDrag = { id: value.id, pointerId: event.pointerId, mode, start: point(event), original: copyText(original), moved: false }
  movingText.value = copyText(original)
  surface.value?.setPointerCapture(event.pointerId)
  surface.value?.focus()
}

function moveText(event: PointerEvent): void {
  if (textDrag === null || selection.value === null || event.pointerId !== textDrag.pointerId) return
  const end = point(event)
  const dx = end.x - textDrag.start.x, dy = end.y - textDrag.start.y
  if (Math.hypot(dx, dy) >= 3) textDrag.moved = true
  if (!textDrag.moved) return
  if (textDrag.mode === 'move') movingText.value = moveTextAnnotation(textMeasureContext, textDrag.original, dx, dy, selection.value)
  else if (textDrag.mode === 'rotate') movingText.value = rotateTextAnnotation(textMeasureContext, textDrag.original, textDrag.start, end, event.shiftKey)
  else movingText.value = resizeTextAnnotation(textMeasureContext, textDrag.original, textDrag.mode, dx, dy)
  textStyle.value = { ...annotationTextStyle(movingText.value) }
}

function endTextDrag(event: PointerEvent): void {
  if (textDrag === null || event.pointerId !== textDrag.pointerId) return
  const current = textDrag
  if (event.type !== 'pointercancel') {
    moveText(event)
    if (current.moved && movingText.value !== null) {
      const value = copyText(movingText.value)
      if (JSON.stringify(current.original) !== JSON.stringify(value)) commit(annotations.value.map(item => item.id === current.id ? value : item))
    } else if (current.mode === 'move') editText(current.original)
  }
  cancelTextDrag()
}

// Esc、指针取消或捕获丢失时丢弃预览，不改动已提交的历史快照。
function cancelTextDrag(): void {
  if (textDrag === null) return
  const current = textDrag
  textDrag = null
  movingText.value = null
  const selected = annotations.value.find(value => value.id === current.id)
  if (selected !== undefined) textStyle.value = { ...annotationTextStyle(selected) }
  if (surface.value?.hasPointerCapture(current.pointerId)) surface.value.releasePointerCapture(current.pointerId)
  if (current.moved || current.mode !== 'move') surface.value?.focus()
}

function onTextCaptureLost(event: PointerEvent): void {
  if (textDrag?.pointerId === event.pointerId) cancelTextDrag()
  if (rectangleDrag?.pointerId === event.pointerId) {
    rectangleDrag = null
    rectangleDragCursor.value = undefined
    rectanglePreview.value = null
  }
}

function deleteSelectedText(): void {
  if (selectedTextId.value === null) return
  // 先保留当前输入，撤销删除时恢复用户最后看到的文字。
  finishText()
  if (annotations.value.some(value => value.id === selectedTextId.value)) commit(annotations.value.filter(value => value.id !== selectedTextId.value))
  selectedTextId.value = null
  surface.value?.focus()
}

function setTool(value: EditorTool): void {
  hideToolbarTooltip()
  tableOpen.value = false
  extractionOpen.value = false
  translationOpen.value = false
  sumOpen.value = false
  finishText(); selectedRectangle.value = null; selectedTextId.value = null; arrowOptionsOpen.value = false; tool.value = value
  if (value === 'filled-rectangle' || value === 'rectangle' || value === 'ellipse') shapeTool.value = value
}

// 首次打开即识别，关闭后释放结果；切换到选择模式以便继续拉伸选区。
function toggleSum(): void {
  const open = !sumOpen.value
  setTool('select')
  sumOpen.value = open
}
watch(sumOpen, value => { if (!value) sumHighlight.value = null })

// 再次点击翻译可收起面板，原图和绘图内容保持不变。
function toggleTranslation(): void {
  const open = !translationOpen.value
  setTool('select')
  translationOpen.value = open
}

// 与合计和翻译互斥展开，识别和复制期间都保留截图。
function toggleExtraction(): void {
  const open = !extractionOpen.value
  setTool('select')
  extractionOpen.value = open
}

// 打开表格识别不更改截图标注，继续拉伸选区时提示重新识别。
function toggleTable(): void {
  const open = !tableOpen.value
  setTool('select')
  tableOpen.value = open
}

// 长截图使用冻结原图对应的区域，实时读取和拼接均由主进程管理。
async function startScrollCapture(): Promise<void> {
  if (selection.value === null || busy.value) return
  setTool('select')
  busy.value = true
  error.value = null
  try { await api.startScrollCapture({ ...selection.value }) }
  catch (reason) { showError(reason) }
  finally { busy.value = false }
}

// 移出图标、点击或改变选区时立即收起，避免提示停留在旧位置。
function hideToolbarTooltip(): void {
  tooltipButton = null
  toolbarTooltip.value = null
}

async function showToolbarTooltip(event: PointerEvent): Promise<void> {
  const button = (event.target as Element).closest<HTMLButtonElement>('button[data-tooltip]')
  if (button === null || button.dataset.tooltip === undefined) { hideToolbarTooltip(); return }
  if (button === tooltipButton) return
  tooltipButton = button
  toolbarTooltip.value = { text: button.dataset.tooltip, x: -10000, y: -10000 }
  await nextTick()
  if (tooltipButton !== button || toolbarTooltipElement.value === null) return
  const anchor = button.getBoundingClientRect()
  const size = toolbarTooltipElement.value.getBoundingClientRect()
  const below = anchor.bottom + 8
  let y = toolbarOptionsAbove.value && below + size.height <= innerHeight - 8 ? below : anchor.top - size.height - 8
  let x = clamp(anchor.x + (anchor.width - size.width) / 2, 8, innerWidth - size.width - 8)
  y = clamp(y, 8, innerHeight - size.height - 8)
  // 原生译文覆盖网页层；上下均无空间时在按钮旁提示，保持可见。
  const nativePanel = surface.value?.querySelector('.capture-translation-panel.native')?.getBoundingClientRect()
  if (nativePanel !== undefined && x < nativePanel.right && x + size.width > nativePanel.left && y < nativePanel.bottom && y + size.height > nativePanel.top) {
    y = clamp(anchor.y + (anchor.height - size.height) / 2, 8, innerHeight - size.height - 8)
    x = anchor.right + size.width + 14 <= innerWidth ? anchor.right + 6 : anchor.left - size.width - 6
    x = clamp(x, 8, innerWidth - size.width - 8)
  }
  toolbarTooltip.value = { text: button.dataset.tooltip, x, y }
}
watch([selection, selectingRange], hideToolbarTooltip, { deep: true, flush: 'sync' })

// 形状入口恢复上次选择的面、矩形或圆形。
function setToolbarTool(value: EditorTool | 'shape'): void {
  setTool(value === 'shape' ? shapeTool.value : value)
}

// 选择后返回触发按钮，避免回车事件继续传给截图的复制快捷键。
function selectArrowStyle(value: ArrowStyle): void {
  arrowStyle.value = value
  arrowOptionsOpen.value = false
  arrowSelectButton.value?.focus()
}

function openArrowOptions(index = arrowStyles.findIndex(value => value.id === arrowStyle.value)): void {
  const bounds = arrowSelectButton.value!.getBoundingClientRect()
  arrowMenuAbove.value = bounds.bottom + arrowStyles.length * 28 + 12 > innerHeight - 8
  arrowOptionsOpen.value = true
  void nextTick(() => { arrowSelect.value?.querySelectorAll<HTMLButtonElement>('[role="option"]')[index]?.focus() })
}

// 方向键在图标选项间移动；Esc 仅关闭选择器，不取消当前截图。
function onArrowSelectKeydown(event: KeyboardEvent): void {
  if (event.key === 'Tab') { arrowOptionsOpen.value = false; return }
  if (event.key === 'Escape') { event.preventDefault(); arrowOptionsOpen.value = false; arrowSelectButton.value?.focus(); return }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  event.preventDefault()
  if (!arrowOptionsOpen.value) { openArrowOptions(event.key === 'Home' ? 0 : event.key === 'End' ? arrowStyles.length - 1 : undefined); return }
  const options = Array.from(arrowSelect.value!.querySelectorAll<HTMLButtonElement>('[role="option"]'))
  const index = options.findIndex(value => value === document.activeElement)
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length
  options[next].focus()
}

function onArrowSelectOutside(event: PointerEvent): void {
  if (arrowOptionsOpen.value && !arrowSelect.value?.contains(event.target as Node)) arrowOptionsOpen.value = false
}
function point(event: PointerEvent): Point {
  return { x: clamp(event.clientX, 0, innerWidth), y: clamp(event.clientY, 0, innerHeight) }
}
function inside(value: Point, rect: CaptureRect): boolean { return value.x >= rect.x && value.x <= rect.x + rect.width && value.y >= rect.y && value.y <= rect.y + rect.height }

// 光标和按下操作共用矩形命中范围。
function rectangleAt(position: Point): Annotation | undefined {
  const rect = selection.value
  if (rect === null || !inside(position, rect) || (tool.value !== 'rectangle' && tool.value !== 'select')) return undefined
  return [...annotations.value].reverse().find(item => {
    if (item.tool !== 'rectangle' || item.points.length < 2) return false
    const box = rectBetween(item.points[0], item.points[1])
    if (item === selectedRectangle.value && inside(position, box)) return true
    const gap = Math.max(5, item.size / 2)
    return inside(position, { x: box.x - gap, y: box.y - gap, width: box.width + gap * 2, height: box.height + gap * 2 }) &&
      Math.min(Math.abs(position.x - box.x), Math.abs(position.x - box.x - box.width), Math.abs(position.y - box.y), Math.abs(position.y - box.y - box.height)) <= gap
  })
}
const rectangleHover = computed(() => !busy.value && !selectingRange.value && rectangleAt(cursor.value) !== undefined)

function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0 || busy.value || !ready.value) return
  event.preventDefault()
  const start = point(event)
  const rect = selection.value
  const handle = (event.target as HTMLElement).dataset.handle
  finishText()
  // 拉伸只修改截图范围，保留当前工具、属性面板和选中文字。
  if (rect === null || handle === undefined) {
    selectedTextId.value = null
    arrowOptionsOpen.value = false
  }
  error.value = null
  cursor.value = start
  void api.claimCapture().catch(showError)
  const hit = handle === undefined ? rectangleAt(start) : undefined
  if (hit !== undefined) { beginRectangleEdit(event, hit); return }
  selectedRectangle.value = null
  // 选区边框优先于绘制和文字输入，任何工具模式都能直接拉伸选区。
  if (rect !== null && handle !== undefined) {
    drag = { start, original: { ...rect }, mode: handle }
  } else if (rect !== null && tool.value !== 'select' && inside(start, rect)) {
    if (tool.value === 'text') {
      startText(start, rect)
      return
    }
    pending.value = { tool: tool.value, color: color.value, size: size.value, points: [start], text: '', ...(tool.value === 'arrow' ? { arrowStyle: arrowStyle.value } : {}), ...(tool.value === 'mosaic' ? { mosaicMode: mosaicMode.value } : {}) }
    drag = { start, original: rect, mode: 'draw' }
  } else if (rect !== null && tool.value === 'select' && inside(start, rect)) {
    drag = { start, original: { ...rect }, mode: 'move' }
  } else {
    tool.value = 'select'
    // 按下时沿用窗口预选范围，实际拖动后才框选，避免单击时边框缩成一个点。
    const original = hoveredWindow.value === null ? null : { ...hoveredWindow.value }
    selection.value = original
    drag = { start, original, mode: 'new', moved: false }
  }
  selectingRange.value = drag.mode === 'new'
  surface.value?.setPointerCapture(event.pointerId)
}

function onPointerMove(event: PointerEvent): void {
  if (textDrag !== null) { moveText(event); return }
  const end = point(event)
  cursor.value = end
  scheduleSample()
  if (rectangleDrag !== null) {
    if (rectangleDrag.pointerId !== event.pointerId) return
    const { start, original, handle } = rectangleDrag
    const dx = end.x - start.x, dy = end.y - start.y
    if (dx === 0 && dy === 0) { rectanglePreview.value = null; return }
    const bounds = rectBetween(original.points[0], original.points[1])
    const next = handle === undefined ? moveRect(bounds, dx, dy, innerWidth, innerHeight) : resizeRect(bounds, dx, dy, handle, innerWidth, innerHeight)
    rectanglePreview.value = { ...original, points: [{ x: next.x, y: next.y }, { x: next.x + next.width, y: next.y + next.height }] }
    return
  }
  if (drag === null) return
  const dx = end.x - drag.start.x, dy = end.y - drag.start.y
  if (drag.mode === 'new') {
    // 容忍单击中的轻微指针抖动，框选开始后允许自由缩回起点。
    if (!drag.moved && Math.max(Math.abs(dx), Math.abs(dy)) < 3) return
    drag.moved = true
    selection.value = rectBetween(drag.start, end)
  }
  else if (drag.mode === 'move') selection.value = moveRect(drag.original!, dx, dy, innerWidth, innerHeight)
  else if (drag.mode === 'draw' && pending.value !== null) {
    const rect = selection.value!
    const current = { x: clamp(end.x, rect.x, rect.x + rect.width), y: clamp(end.y, rect.y, rect.y + rect.height) }
    if (pending.value.tool === 'pen' || (pending.value.tool === 'mosaic' && pending.value.mosaicMode === 'brush')) {
      const previous = pending.value.points[pending.value.points.length - 1]
      if (Math.hypot(current.x - previous.x, current.y - previous.y) >= 0.5 && pending.value.points.length < 10000) pending.value.points.push(current)
    } else pending.value.points = [drag.start, current]
  } else selection.value = resizeRect(drag.original!, dx, dy, drag.mode, innerWidth, innerHeight)
}

function onPointerUp(event: PointerEvent): void {
  if (rectangleDrag !== null) {
    if (rectangleDrag.pointerId !== event.pointerId) return
    if (event.type === 'pointerup') {
      onPointerMove(event)
      const next = rectanglePreview.value
      const original = rectangleDrag.original
      if (next !== null) {
        commit(annotations.value.map(item => item === original ? next : item))
        selectedRectangle.value = next
      }
    }
    rectangleDrag = null
    rectangleDragCursor.value = undefined
    rectanglePreview.value = null
    if (surface.value?.hasPointerCapture(event.pointerId)) surface.value.releasePointerCapture(event.pointerId)
    surface.value?.focus()
    return
  }
  if (textDrag !== null) { endTextDrag(event); return }
  if (drag === null) return
  onPointerMove(event)
  if (pending.value !== null) {
    commit([...annotations.value, { ...pending.value, points: pending.value.points.map(value => ({ ...value })) }])
    pending.value = null
  }
  if (drag.mode === 'new') {
    history.value = [[]]; historyIndex.value = 0
    if (selection.value !== null && selection.value.width < 3 && selection.value.height < 3) selection.value = drag.original
    else if (selection.value !== null && (selection.value.width < 2 || selection.value.height < 2)) selection.value = null
  }
  drag = null
  selectingRange.value = false
  if (surface.value?.hasPointerCapture(event.pointerId)) surface.value.releasePointerCapture(event.pointerId)
  surface.value?.focus()
}

// 放大镜按原图像素放大，十字中心与读取的颜色使用同一个像素坐标。
function sampleColor(): void {
  if (!ready.value || samplingContext === null || session.value === null) return
  const { x, y } = samplePosition.value
  const [r, g, b] = samplingContext.getImageData(x, y, 1, 1).data
  sampledColor.value = { r, g, b }
  const canvas = magnifier.value
  if (canvas === null) return
  const context = canvas.getContext('2d')!
  const ratio = devicePixelRatio
  canvas.width = Math.round(176 * ratio); canvas.height = Math.round(112 * ratio)
  context.scale(ratio, ratio)
  context.imageSmoothingEnabled = false
  context.fillStyle = '#222'; context.fillRect(0, 0, 176, 112)
  context.drawImage(samplingImage, (88 - 4 - x * 8), (56 - 4 - y * 8), session.value.width * 8, session.value.height * 8)
  context.strokeStyle = '#4285ff99'; context.lineWidth = 1
  context.beginPath(); context.moveTo(88, 0); context.lineTo(88, 112); context.moveTo(0, 56); context.lineTo(176, 56); context.stroke()
  context.strokeStyle = '#fff'; context.lineWidth = 3; context.strokeRect(84, 52, 8, 8)
  context.strokeStyle = '#151515'; context.lineWidth = 1; context.strokeRect(84, 52, 8, 8)
}
function scheduleSample(): void {
  if (sampleFrame !== 0 || !picking.value) return
  sampleFrame = requestAnimationFrame(() => { sampleFrame = 0; sampleColor() })
}
watch([picking, magnifier], scheduleSample, { flush: 'post' })

async function confirmWindow(): Promise<void> {
  if (hoveredWindow.value === null || busy.value || !ready.value) return
  await api.claimCapture()
  selection.value = { ...hoveredWindow.value }
}

async function copyColor(): Promise<void> {
  if (!ready.value || busy.value) return
  sampleColor()
  busy.value = true
  try { await api.copyCaptureColor(sampledValue.value) }
  catch (reason) { showError(reason) }
  finally { busy.value = false }
}

function render(): void {
  const canvas = layer.value
  if (canvas === null || session.value === null) return
  if (canvas.width !== session.value.width || canvas.height !== session.value.height) { canvas.width = session.value.width; canvas.height = session.value.height }
  const context = canvas.getContext('2d')!
  context.setTransform(1, 0, 0, 1, 0, 0)
  context.clearRect(0, 0, canvas.width, canvas.height)
  const rect = selection.value
  if (rect === null) return
  context.save()
  context.scale(scale.value.x, scale.value.y)
  context.beginPath(); context.rect(rect.x, rect.y, rect.width, rect.height); context.clip()
  annotations.value.forEach(annotation => {
    if (annotation.tool === 'text' && textDraft.value !== null && annotation.id === textDraft.value.id) return
    drawAnnotation(context, annotation === rectangleDrag?.original && rectanglePreview.value !== null ? rectanglePreview.value : movingText.value !== null && movingText.value.id === annotation.id && annotation.tool === 'text' ? movingText.value : annotation, { image: samplingImage, scaleX: scale.value.x, scaleY: scale.value.y })
  })
  if (pending.value !== null) drawAnnotation(context, pending.value, { image: samplingImage, scaleX: scale.value.x, scaleY: scale.value.y })
  context.restore()
}
watch([annotations, pending, selection, session, textDraft, movingText, rectanglePreview], render, { deep: true, flush: 'post' })

async function fullScreen(): Promise<void> {
  if (!ready.value || busy.value) return
  try {
    await api.claimCapture()
    finishText(); tool.value = 'select'
    selection.value = { x: 0, y: 0, width: innerWidth, height: innerHeight }
  } catch (reason) { showError(reason) }
}

async function finish(output: ScreenshotOutput): Promise<void> {
  if (selection.value === null || session.value === null || busy.value) return
  if (!ready.value) { error.value = t('截图尚未加载完成。'); return }
  finishText()
  busy.value = true
  error.value = null
  try {
    const crop = pixelRect(selection.value, scale.value.x, scale.value.y)
    const canvas = document.createElement('canvas')
    canvas.width = crop.width; canvas.height = crop.height
    const context = canvas.getContext('2d')!
    context.drawImage(samplingImage, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height)
    context.scale(scale.value.x, scale.value.y)
    context.translate(-crop.x / scale.value.x, -crop.y / scale.value.y)
    annotations.value.forEach(annotation => drawAnnotation(context, annotation, { image: samplingImage, scaleX: scale.value.x, scaleY: scale.value.y }))
    await api.finishCapture(canvas.toDataURL('image/png'), output, { ...selection.value })
  } catch (reason) { showError(reason) }
  finally { busy.value = false }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.isComposing || busy.value) return
  if (textDrag !== null) {
    if (event.key === 'Escape') { event.preventDefault(); cancelTextDrag() }
    return
  }
  if (event.target instanceof HTMLTextAreaElement) {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); finishText(); surface.value?.focus() }
    else if (event.key === 'Escape') {
      event.preventDefault()
      textDraft.value = null
      const original = annotations.value.find(value => value.id === selectedTextId.value)
      if (original === undefined) selectedTextId.value = null
      else { textStyle.value = { ...annotationTextStyle(original) }; color.value = original.color }
      surface.value?.focus()
    }
    return
  }
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return
  if (event.key === 'Escape') {
    event.preventDefault()
    if (tableOpen.value) { tableOpen.value = false; surface.value?.focus() }
    else if (extractionOpen.value) { extractionOpen.value = false; surface.value?.focus() }
    else if (translationOpen.value) { translationOpen.value = false; surface.value?.focus() }
    else if (sumOpen.value) { sumOpen.value = false; surface.value?.focus() }
    else if (selectedTextId.value !== null) { finishText(); selectedTextId.value = null; surface.value?.focus() }
    else void api.cancelCapture()
    return
  }
  if (selectedTextId.value !== null && (event.key === 'Delete' || event.key === 'Backspace')) { event.preventDefault(); deleteSelectedText(); return }
  if (event.key === 'Shift' && !event.repeat && picking.value) { event.preventDefault(); colorFormat.value = colorFormat.value === 'hex' ? 'rgb' : 'hex'; return }
  if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'c' && picking.value) { event.preventDefault(); void copyColor(); return }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a') { event.preventDefault(); void fullScreen(); return }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') { event.preventDefault(); event.shiftKey ? redo() : undo(); return }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'y') { event.preventDefault(); redo(); return }
  if (event.key === 'Enter' && !(event.target instanceof HTMLButtonElement)) {
    event.preventDefault()
    void (async () => { if (selection.value === null) await confirmWindow(); await finish('copy') })().catch(showError)
    return
  }
  if (selection.value === null && event.key.startsWith('Arrow')) {
    event.preventDefault()
    cursor.value = { x: clamp(cursor.value.x + (event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0) / scale.value.x, 0, innerWidth - 1 / scale.value.x),
      y: clamp(cursor.value.y + (event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0) / scale.value.y, 0, innerHeight - 1 / scale.value.y) }
    scheduleSample()
    return
  }
  if (selection.value === null || !event.key.startsWith('Arrow')) return
  event.preventDefault()
  const dx = event.key === 'ArrowLeft' ? -1 / scale.value.x : event.key === 'ArrowRight' ? 1 / scale.value.x : 0
  const dy = event.key === 'ArrowUp' ? -1 / scale.value.y : event.key === 'ArrowDown' ? 1 / scale.value.y : 0
  finishText()
  const selectedText = annotations.value.find(value => value.id === selectedTextId.value)
  if (selectedText !== undefined) {
    const next = moveTextAnnotation(textMeasureContext, selectedText, dx, dy, selection.value)
    commit(annotations.value.map(value => value.id === selectedText.id ? next : value))
    return
  }
  selection.value = event.shiftKey ? resizeRect(selection.value, dx, dy, 'se', innerWidth, innerHeight) : moveRect(selection.value, dx, dy, innerWidth, innerHeight)
}

onMounted(async () => {
  document.documentElement.classList.add('capture-document')
  document.addEventListener('keydown', onKeydown)
  try {
    session.value = await api.getCaptureSession()
    cursor.value = { ...session.value.cursor }
    document.documentElement.lang = session.value.language
    document.title = t('截图')
    // 复用背景图的一次解码，取色与导出共用原分辨率画布，不再创建第二份 Image。
    await nextTick()
    await backgroundImage.value!.decode()
    samplingImage.width = session.value.width; samplingImage.height = session.value.height
    samplingContext = samplingImage.getContext('2d', { willReadFrequently: true })!
    samplingContext.drawImage(backgroundImage.value!, 0, 0)
    ready.value = true
    render()
    scheduleSample()
    surface.value?.focus()
    await nextTick()
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    await api.captureReady(true)
  } catch (reason) {
    showError(reason)
    void api.captureReady(false).catch(() => { /* 窗口已结束时无需再次显示错误。 */ })
  }
})
onMounted(() => { document.addEventListener('pointerdown', onArrowSelectOutside, true) })
onBeforeUnmount(() => { hideToolbarTooltip(); document.removeEventListener('pointerdown', onArrowSelectOutside, true); document.removeEventListener('keydown', onKeydown); cancelAnimationFrame(sampleFrame); samplingImage.width = 0; samplingContext = null; document.documentElement.classList.remove('capture-document') })
</script>

<template>
  <main ref="surface" class="capture-surface" tabindex="0" :class="{ drawing: tool !== 'select', 'rectangle-hover': rectangleHover }" :style="{ cursor: rectangleDragCursor }" @pointerdown="onPointerDown" @pointermove="onPointerMove" @pointerup="onPointerUp" @pointercancel="onPointerUp" @lostpointercapture="onTextCaptureLost" @focusin="onTextInputFocus" @focusout="onTextInputBlur">
    <img v-if="session !== null" ref="backgroundImage" class="capture-background" :src="session.imageUrl" crossorigin="anonymous" alt="" draggable="false" />
    <canvas ref="layer" class="capture-annotations"></canvas>
    <div v-if="selection !== null" class="capture-text-layer" :style="selectionStyle">
      <div v-for="item in textObjects" :key="item.id" class="capture-text-object" :class="{ selected: item.id === selectedTextId }" :style="textObjectStyle(item)" :aria-label="item.text" @pointerdown.stop="onTextPointerDown($event, item)"><span class="capture-text-hit-content">{{ item.text }}</span></div>
      <div v-if="textDraft !== null" class="capture-text-editor" :style="textObjectStyle(textDraft)">
        <textarea ref="textInput" v-model="textDraft.text" :aria-label="t('输入标注文字')" :spellcheck="false" wrap="off" @pointerdown.stop></textarea>
      </div>
    </div>
    <div v-if="selectedText !== null && selectedText.text.trim().length > 0 && showTextOptions" class="capture-text-controls" @dblclick.stop>
      <div class="capture-text-box" :style="textObjectStyle(selectedText, false)">
        <span v-for="edge in ['n', 'e', 's', 'w']" :key="edge" :class="['capture-text-edge', edge]" :title="t('拖动文字')" @pointerdown.stop="onTextPointerDown($event, selectedText)"></span>
      </div>
      <button v-for="handle in textResizeHandles" :key="handle" :class="['capture-text-control', 'capture-text-resize', handle]" :style="textControlPointStyle(selectedText, handle)" :title="t('缩放文字')" :aria-label="t('缩放文字')" :disabled="busy" @pointerdown.stop="onTextTransformDown($event, selectedText, handle)"><AppIcon name="resize-diagonal" :size="12" /></button>
      <button class="capture-text-control capture-text-delete" :style="textControlPointStyle(selectedText, 'ne')" :title="t('删除文字')" :aria-label="t('删除文字')" :disabled="busy" @pointerdown.stop.prevent @click.stop="deleteSelectedText"><AppIcon name="close" :size="14" /></button>
      <button class="capture-text-control capture-text-rotate" :style="textControlPointStyle(selectedText, 'rotate')" :title="t('旋转文字（Shift 吸附 15°）')" :aria-label="t('旋转文字')" :disabled="busy" @pointerdown.stop="onTextTransformDown($event, selectedText, 'rotate')"><AppIcon name="rotate" :size="13" /></button>
    </div>
    <div v-if="outlinedRect !== null" class="capture-selection" :class="{ preview: selection === null }" :style="selectionStyle">
      <span class="capture-dimensions" :class="{ 'at-top': outlinedRect.y < 30 }">{{ outlinedPixels!.width }} × {{ outlinedPixels!.height }} px</span>
    </div>
    <div v-if="selection !== null" class="capture-selection-resize" :style="selectionStyle">
      <span v-for="edge in ['n', 'e', 's', 'w']" :key="edge" :class="['capture-selection-edge', edge]" :data-handle="edge"></span>
      <span v-for="handle in handles" :key="handle" :class="['capture-handle', handle]" :data-handle="handle"></span>
    </div>
    <div v-if="rectangleBox !== null && (tool === 'rectangle' || tool === 'select')" class="capture-rectangle-controls"
      :style="{ left: `${rectangleBox.x}px`, top: `${rectangleBox.y}px`, width: `${rectangleBox.width}px`, height: `${rectangleBox.height}px` }">
      <span v-for="handle in handles" :key="handle" :class="['capture-handle', handle]" :data-rectangle-handle="handle"
        @pointerdown.stop="selectedRectangle && beginRectangleEdit($event, selectedRectangle, handle)"></span>
    </div>
    <div v-if="sumOpen && sumHighlight !== null" class="capture-sum-highlight" :style="{ left: `${sumHighlight.x}px`, top: `${sumHighlight.y}px`, width: `${sumHighlight.width}px`, height: `${sumHighlight.height}px` }"></div>
    <template v-if="picking">
      <div ref="magnifierPanel" class="capture-magnifier" :style="magnifierStyle">
        <canvas ref="magnifier" class="capture-magnifier-image"></canvas>
        <div class="capture-color-info"><div class="capture-coordinates">({{ samplePosition.x }}, {{ samplePosition.y }})</div><div class="capture-color-value"><span :style="{ background: hexColor }"></span><code>{{ sampledValue }}</code></div><div>{{ t('按 C 复制颜色值') }}</div><div>{{ t('按 Shift 切换 RGB/HEX') }}</div></div>
      </div>
    </template>
    <aside v-if="selection === null" ref="helpPanel" class="capture-help" :class="{ 'pointer-over': helpHidden }" :aria-hidden="helpHidden">
      <div><kbd>{{ t('单击 / 拖动') }}</kbd><span>{{ t('选取窗口 / 自定义区域') }}</span></div>
      <div><kbd>C</kbd><span>{{ t('复制当前颜色值') }}</span></div>
      <div><kbd>Shift</kbd><span>{{ t('切换 RGB / HEX') }}</span></div>
      <div><kbd>↑ ↓ ← →</kbd><span>{{ t('取色位置微调 1 像素') }}</span></div>
      <div><kbd>⌘ A</kbd><span>{{ t('截取当前屏幕') }}</span></div>
      <div><kbd>Enter / Esc</kbd><span>{{ t('复制窗口 / 取消截图') }}</span></div>
    </aside>
    <div v-if="selection !== null && !selectingRange" class="capture-toolbar" :class="{ 'options-above': toolbarOptionsAbove }" :style="toolbarStyle" @pointerdown.stop @dblclick.stop>
      <div class="capture-toolbar-row" @pointerover="showToolbarTooltip" @pointerleave="hideToolbarTooltip" @pointerdown="hideToolbarTooltip">
        <button v-for="item in tools" :key="item.id" :class="{ active: item.id === 'shape' ? isShapeTool : tool === item.id }" :aria-label="t(item.label)" :data-tooltip="t(item.label)" :disabled="busy" @click="setToolbarTool(item.id)"><AppIcon :name="item.icon" :size="19" /></button>
        <button :class="{ active: sumOpen }" :data-tooltip="t('合计选区数字')" :aria-label="t('合计选区数字')" :aria-pressed="sumOpen" :disabled="busy" @click="toggleSum"><AppIcon name="sum" :size="19" /></button>
        <button :class="{ active: extractionOpen }" :data-tooltip="t('提取选区文字')" :aria-label="t('提取选区文字')" :aria-pressed="extractionOpen" :disabled="busy" @click="toggleExtraction"><AppIcon name="text-extract" :size="19" /></button>
        <button :class="{ active: tableOpen }" :data-tooltip="t('识别选区表格')" :aria-label="t('识别选区表格')" :aria-pressed="tableOpen" :disabled="busy" @click="toggleTable"><AppIcon name="table-excel" :size="19" /></button>
        <button :class="{ active: translationOpen }" :data-tooltip="t('翻译选区文字')" :aria-label="t('翻译选区文字')" :disabled="busy" @click="toggleTranslation"><AppIcon name="translate" :size="19" /></button>
        <button :data-tooltip="t('长截图')" :aria-label="t('长截图')" :disabled="busy" @click="startScrollCapture"><AppIcon name="scroll-capture" :size="19" /></button>
        <button :data-tooltip="t('清除标注')" :aria-label="t('清除标注')" :disabled="busy || (annotations.length === 0 && textDraft === null)" @click="clearAnnotations"><AppIcon name="eraser" :size="19" /></button>
        <span class="capture-divider"></span><button :data-tooltip="t('撤销')" :aria-label="t('撤销')" :disabled="busy || historyIndex === 0" @click="undo"><AppIcon name="undo" :size="19" /></button><button :data-tooltip="t('重做')" :aria-label="t('重做')" :disabled="busy || historyIndex === history.length - 1" @click="redo"><AppIcon name="redo" :size="19" /></button>
        <span class="capture-divider"></span>
        <button :data-tooltip="t('取消截图')" :aria-label="t('取消')" :disabled="busy" @click="api.cancelCapture()"><AppIcon name="close" :size="20" /></button><button :data-tooltip="t('贴到桌面')" :aria-label="t('贴到桌面')" :disabled="busy" @click="finish('pin')"><AppIcon name="pin" :size="20" /></button><button :data-tooltip="t('保存图片')" :aria-label="t('保存图片')" :disabled="busy" @click="finish('save')"><AppIcon name="save" :size="20" /></button><button class="capture-copy" :data-tooltip="t('复制截图')" :aria-label="t('复制截图')" :disabled="busy" @click="finish('copy')"><AppIcon name="copy" :size="20" /></button>
      </div>
      <CaptureSumPanel v-if="sumOpen" :selection="selection" :language="session!.language" :max-height="sumPanelMaxHeight" @close="sumOpen = false" @highlight="sumHighlight = $event" @resize="sumPanelHeight = $event" />
      <CaptureTextExtractionPanel v-if="extractionOpen" :selection="selection" :language="session!.language" :max-height="sumPanelMaxHeight" @close="extractionOpen = false" @resize="extractionPanelHeight = $event" />
      <CaptureTablePanel v-if="tableOpen" :selection="selection" :language="session!.language" :max-height="sumPanelMaxHeight" @close="tableOpen = false" @resize="tablePanelHeight = $event" />
      <CaptureTranslationPanel v-if="translationOpen" :selection="selection" :language="session!.language" :max-height="sumPanelMaxHeight" @close="translationOpen = false" @resize="translationPanelHeight = $event" />
      <div v-if="showTextOptions" class="capture-tool-options capture-text-options">
        <div class="capture-text-emphasis">
          <button :class="{ active: textStyle.bold }" :aria-pressed="textStyle.bold" :title="t('加粗')" :aria-label="t('加粗')" :disabled="busy" @pointerdown.prevent @click="changeTextStyle({ bold: !textStyle.bold })"><b>B</b></button>
          <button :class="{ active: textStyle.italic }" :aria-pressed="textStyle.italic" :title="t('斜体')" :aria-label="t('斜体')" :disabled="busy" @pointerdown.prevent @click="changeTextStyle({ italic: !textStyle.italic })"><i>I</i></button>
          <button :class="{ active: textStyle.underline }" :aria-pressed="textStyle.underline" :title="t('下划线')" :aria-label="t('下划线')" :disabled="busy" @pointerdown.prevent @click="changeTextStyle({ underline: !textStyle.underline })"><u>U</u></button>
        </div>
        <select :value="textStyle.fontFamily" :aria-label="t('字体')" :title="t('字体')" :disabled="busy" @change="changeTextStyle({ fontFamily: ($event.target as HTMLSelectElement).value })"><option v-for="font in textFonts" :key="font.value" :value="font.value">{{ font.label === '系统默认' ? t('系统默认') : font.label }}</option></select>
        <input :value="textStyle.fontSize" type="number" min="8" max="144" step="1" :aria-label="t('字号')" :title="t('字号')" :disabled="busy" @change="changeTextStyle({ fontSize: Number(($event.target as HTMLInputElement).value) })" />
        <input v-model="color" class="capture-text-color" type="color" :aria-label="t('文字颜色')" :title="t('文字颜色')" :disabled="busy" />
        <div class="capture-text-palette"><button v-for="value in palette" :key="value" :style="{ background: value }" :aria-label="`${t('文字颜色')} ${value}`" :class="{ chosen: color === value }" :disabled="busy" @pointerdown.prevent @click="color = value"></button></div>
      </div>
      <div v-if="isShapeTool || tool === 'pen'" class="capture-tool-options capture-stroke-options" :class="{ 'capture-shape-options': isShapeTool, 'capture-pen-options': tool === 'pen' }">
        <div v-if="isShapeTool" class="capture-shape-modes" role="group" :aria-label="t('形状样式')">
          <button v-for="shape in shapeStyles" :key="shape.id" :class="{ active: tool === shape.id }" :aria-label="t(shape.label)" :title="t(shape.label)" :aria-pressed="tool === shape.id" :disabled="busy" @click="setTool(shape.id)"><AppIcon :name="shape.id" :size="23" /></button>
        </div>
        <select v-model.number="size" :aria-label="t('粗细')" :title="t('粗细')" :disabled="busy"><option v-for="value in [1, 3, 5, 8]" :key="value" :value="value">{{ value }} px</option></select>
        <input v-model="color" class="capture-text-color" type="color" :aria-label="isShapeTool ? t('形状颜色') : t('画笔颜色')" :title="isShapeTool ? t('形状颜色') : t('画笔颜色')" :disabled="busy" />
        <div class="capture-text-palette"><button v-for="value in palette" :key="value" :style="{ background: value }" :aria-label="`${isShapeTool ? t('形状颜色') : t('画笔颜色')} ${value}`" :class="{ chosen: color === value }" :disabled="busy" @click="color = value"></button></div>
      </div>
      <div v-if="tool === 'arrow'" class="capture-tool-options capture-stroke-options">
        <div ref="arrowSelect" class="capture-arrow-select" @keydown.stop="onArrowSelectKeydown" @focusout="!arrowSelect?.contains($event.relatedTarget as Node) && (arrowOptionsOpen = false)">
          <button ref="arrowSelectButton" class="capture-arrow-select-trigger" :aria-label="t('线条样式')" :title="t(selectedArrowStyle.label)" aria-haspopup="listbox" :aria-expanded="arrowOptionsOpen" aria-controls="capture-arrow-options" :disabled="busy" @click="arrowOptionsOpen ? arrowOptionsOpen = false : openArrowOptions()"><AppIcon :name="selectedArrowStyle.icon" :size="25" /><AppIcon class="capture-select-chevron" name="arrow" :size="11" /></button>
          <div v-if="arrowOptionsOpen" id="capture-arrow-options" class="capture-arrow-menu" :class="{ above: arrowMenuAbove }" role="listbox" :aria-label="t('线条样式')">
            <button v-for="item in arrowStyles" :key="item.id" role="option" :class="{ selected: arrowStyle === item.id }" :aria-label="t(item.label)" :title="t(item.label)" :aria-selected="arrowStyle === item.id" tabindex="-1" :disabled="busy" @click="selectArrowStyle(item.id)"><AppIcon class="capture-arrow-check" name="check" :size="14" /><AppIcon :name="item.icon" :size="25" /></button>
          </div>
        </div>
        <select v-model.number="size" :aria-label="t('粗细')" :title="t('粗细')" :disabled="busy"><option v-for="value in [1, 3, 5, 8]" :key="value" :value="value">{{ value }} px</option></select>
        <input v-model="color" class="capture-text-color" type="color" :aria-label="t('箭头颜色')" :title="t('箭头颜色')" :disabled="busy" />
        <div class="capture-text-palette"><button v-for="value in palette" :key="value" :style="{ background: value }" :aria-label="`${t('箭头颜色')} ${value}`" :class="{ chosen: color === value }" :disabled="busy" @click="color = value"></button></div>
      </div>
      <div v-if="tool === 'mosaic'" class="capture-tool-options capture-stroke-options capture-mosaic-options">
        <div class="capture-mosaic-modes" role="group" :aria-label="t('打码方式')">
          <button :class="{ active: mosaicMode === 'brush' }" :aria-label="t('点涂打码')" :title="t('点涂打码')" :aria-pressed="mosaicMode === 'brush'" :disabled="busy" @click="mosaicMode = 'brush'"><span class="capture-mosaic-dot"></span></button>
          <button :class="{ active: mosaicMode === 'area' }" :aria-label="t('框选打码')" :title="t('框选打码')" :aria-pressed="mosaicMode === 'area'" :disabled="busy" @click="mosaicMode = 'area'"><span class="capture-mosaic-area"></span></button>
        </div>
        <span class="capture-divider"></span><span class="capture-blur-preview" :title="t('模糊打码')" aria-hidden="true"></span>
        <input id="capture-mosaic-size" v-model.number="size" type="range" min="8" max="64" step="2" :style="{ '--mosaic-progress': `${(size - 8) / 56 * 100}%` }" :aria-label="t('打码大小')" :title="t('打码大小')" :disabled="busy" /><output for="capture-mosaic-size">{{ size }}</output>
      </div>
    </div>
    <div v-if="toolbarTooltip !== null && selection !== null && !selectingRange" ref="toolbarTooltipElement" class="capture-toolbar-tooltip" role="tooltip" :style="{ left: `${toolbarTooltip.x}px`, top: `${toolbarTooltip.y}px` }">{{ toolbarTooltip.text }}</div>
    <div v-if="error !== null" class="capture-error" role="alert" @pointerdown.stop>{{ error }}<button @click="api.cancelCapture()">{{ t('取消') }}</button></div>
  </main>
</template>

<style scoped>
.capture-help.pointer-over{visibility:hidden}
.capture-surface{height:100vh;width:100vw;position:relative;overflow:hidden;outline:none!important;cursor:crosshair;user-select:none;background:#111;color:#fff}
.capture-background,.capture-annotations{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}.capture-background{object-fit:fill}.capture-annotations{z-index:1}
.capture-selection{position:absolute;z-index:2;border:1px solid #4387ff;box-shadow:0 0 0 100vmax #0007;pointer-events:none}.capture-selection.preview{border-color:#4387ff}.capture-dimensions{position:absolute;left:-1px;top:-29px;padding:4px 7px;background:#252525dc;color:#fff;font:12px ui-monospace,SFMono-Regular,monospace;border-radius:4px;white-space:nowrap}.capture-dimensions.at-top{top:6px;left:6px}
.capture-surface.rectangle-hover{cursor:move}
.capture-rectangle-controls{position:absolute;z-index:4;outline:1px dashed #4387ff;pointer-events:none}
.capture-selection-resize{position:absolute;z-index:4;pointer-events:none}
.capture-selection-edge{position:absolute;pointer-events:auto}.capture-selection-edge.n,.capture-selection-edge.s{left:0;width:100%;height:8px;cursor:ns-resize}.capture-selection-edge.n{top:-4px}.capture-selection-edge.s{bottom:-4px}.capture-selection-edge.e,.capture-selection-edge.w{top:0;height:100%;width:8px;cursor:ew-resize}.capture-selection-edge.e{right:-4px}.capture-selection-edge.w{left:-4px}
.capture-handle{position:absolute;z-index:1;width:6px;height:6px;background:#fff;border:1px solid #4387ff;pointer-events:auto;transform:translate(-50%,-50%)}.capture-handle.nw{left:0;top:0;cursor:nwse-resize}.capture-handle.n{left:50%;top:0;cursor:ns-resize}.capture-handle.ne{left:100%;top:0;cursor:nesw-resize}.capture-handle.e{left:100%;top:50%;cursor:ew-resize}.capture-handle.se{left:100%;top:100%;cursor:nwse-resize}.capture-handle.s{left:50%;top:100%;cursor:ns-resize}.capture-handle.sw{left:0;top:100%;cursor:nesw-resize}.capture-handle.w{left:0;top:50%;cursor:ew-resize}
.capture-magnifier{position:absolute;z-index:6;width:178px;border:1px solid #ffffffb3;box-shadow:0 2px 12px #0004;background:#303030ee;color:#fff;pointer-events:none;overflow:hidden}.capture-magnifier-image{display:block;width:176px;height:112px;background:#222}.capture-color-info{display:flex;flex-direction:column;align-items:center;gap:4px;padding:7px 4px 8px;font-size:11px;line-height:1.35}.capture-coordinates{font:12px ui-monospace,SFMono-Regular,monospace}.capture-color-value{display:flex;align-items:center;justify-content:center;gap:6px;min-height:20px;margin-bottom:2px}.capture-color-value>span{width:14px;height:14px;border:1px solid #ffffffb3}.capture-color-value code{font:12px ui-monospace,SFMono-Regular,monospace;white-space:nowrap}
.capture-help{position:absolute;z-index:4;left:16px;bottom:16px;display:flex;flex-direction:column;gap:9px;padding:13px 15px;background:#252525d9;border:1px solid #ffffff35;border-radius:7px;color:#fff;pointer-events:none;max-width:calc(100vw - 32px);font-size:12px;line-height:1.25}.capture-help>div{display:flex;align-items:center;gap:11px}.capture-help kbd{flex:0 0 84px;text-align:center;font:11px ui-monospace,SFMono-Regular,monospace;color:#fff;padding:3px 4px;border:1px solid #ffffff8a;border-radius:4px;white-space:nowrap}
.capture-toolbar{position:absolute;z-index:5;border-radius:7px;border:1px solid #ffffffa3;background:#f7f7f5f5;box-shadow:0 3px 15px #0003;padding:5px;cursor:default;color:#343434}.capture-toolbar-row{display:flex;align-items:center;justify-content:space-between;gap:2px;white-space:nowrap}.capture-toolbar-row>button{height:30px;min-width:27px;flex:1 1 27px;padding:0;border-radius:4px;display:inline-flex;align-items:center;justify-content:center;background:transparent;color:#373737}.capture-toolbar-row>button:hover,.capture-toolbar-row>button.active{background:#e2e2df}.capture-toolbar-row>button:disabled{opacity:.3}.capture-divider{height:19px;width:1px;flex:0 0 1px;background:#989895;margin:0 4px}
.capture-toolbar-tooltip{position:fixed;z-index:9;max-width:calc(100vw - 16px);padding:5px 8px;border-radius:4px;background:#333;color:#fff;box-shadow:0 2px 6px #0002;font-size:11px;line-height:16px;white-space:nowrap;pointer-events:none}
.capture-text-layer{position:absolute;z-index:3;overflow:hidden;pointer-events:none}
.capture-sum-highlight{position:absolute;z-index:4;border:1px solid #4387ff;background:#4387ff20;pointer-events:none}

.capture-text-object,.capture-text-editor{position:absolute;white-space:pre;pointer-events:auto}
.capture-text-object{cursor:move}.capture-text-hit-content{color:transparent}
.capture-text-editor{cursor:text}
.capture-text-editor textarea{display:block;width:100%;height:100%;margin:0;padding:0;border:0;border-radius:0;outline:0;resize:none;overflow:hidden;background:transparent;color:inherit;caret-color:currentColor;font:inherit;font-synthesis:weight style;line-height:inherit;text-decoration:inherit;white-space:pre;user-select:text}
.capture-text-controls{position:absolute;inset:0;z-index:4;pointer-events:none}
.capture-text-box{position:absolute;outline:1px dashed #4387ff;outline-offset:2px}
.capture-text-edge{position:absolute;pointer-events:auto;cursor:move}.capture-text-edge.n,.capture-text-edge.s{left:0;width:100%;height:6px}.capture-text-edge.n{top:-4px}.capture-text-edge.s{bottom:-4px}.capture-text-edge.e,.capture-text-edge.w{top:0;height:100%;width:6px}.capture-text-edge.e{right:-4px}.capture-text-edge.w{left:-4px}
.capture-text-control{position:absolute;display:flex;align-items:center;justify-content:center;width:18px;height:18px;padding:0;border:1.5px solid #fff;border-radius:4px;background:#4387ff;color:#fff;transform:translate(-50%,-50%);box-shadow:0 1px 3px #0002;pointer-events:auto}
.capture-text-control:hover{background:#2568de}.capture-text-control:disabled{opacity:.4}.capture-text-resize.nw,.capture-text-resize.se{cursor:nwse-resize}.capture-text-resize.sw{cursor:nesw-resize}.capture-text-resize.sw svg{transform:rotate(90deg)}.capture-text-rotate{cursor:grab}.capture-text-rotate:active{cursor:grabbing}.capture-text-delete:hover{background:#d74b43}
.capture-text-options{display:grid;grid-template-columns:64px minmax(50px,1fr) 40px 28px auto;align-items:center;gap:6px}
.capture-text-emphasis{display:flex;gap:2px}.capture-text-emphasis button{width:20px;height:24px;padding:0;background:transparent;border-radius:3px;font:14px Georgia,serif}.capture-text-emphasis button:hover,.capture-text-emphasis button.active{background:#e2e2df}
.capture-text-options select,.capture-text-options input[type=number]{min-width:0;width:100%;height:24px;padding:1px 3px;border:1px solid #d5d5d1;border-radius:4px;background:#fff;color:#333;font-size:11px}
.capture-text-color{width:28px;height:26px;padding:0;border:0;background:transparent;cursor:pointer}
.capture-stroke-options{display:flex;align-items:center;gap:6px;flex-wrap:nowrap}
.capture-shape-modes{display:flex;gap:2px}.capture-shape-modes button{display:flex;align-items:center;justify-content:center;width:28px;height:24px;padding:0;border-radius:4px;background:transparent;color:#373737}.capture-shape-modes button:hover{background:#e2e2df}.capture-shape-modes button.active{background:#4387ff;color:#fff}
.capture-arrow-select{position:relative;flex:0 0 auto}.capture-arrow-select-trigger{display:flex;align-items:center;justify-content:space-between;gap:8px;height:26px;min-width:64px;padding:0 6px;border:1px solid #d5d5d1;border-radius:4px;background:#fff;color:#373737}.capture-arrow-select-trigger:hover,.capture-arrow-select-trigger[aria-expanded=true]{background:#eaeae7}.capture-select-chevron{transform:rotate(90deg)}
.capture-arrow-menu{position:absolute;z-index:1;left:0;top:calc(100% + 4px);width:92px;padding:4px;border:1px solid #d5d5d1;border-radius:5px;background:#f7f7f5;box-shadow:0 3px 12px #0003}.capture-arrow-menu.above{top:auto;bottom:calc(100% + 4px)}.capture-arrow-menu button{display:flex;align-items:center;gap:9px;width:100%;height:28px;padding:0 7px;border-radius:3px;background:transparent;color:#373737}.capture-arrow-menu button:hover,.capture-arrow-menu button:focus-visible{background:#e2e2df;outline:none}.capture-arrow-menu button.selected{background:#4387ff;color:#fff}.capture-arrow-check{visibility:hidden}.capture-arrow-menu button.selected .capture-arrow-check{visibility:visible}
.capture-stroke-options select{height:24px;width:58px;padding:1px 3px;border:1px solid #d5d5d1;border-radius:4px;background:#fff;color:#333;font-size:11px}
.capture-mosaic-options{width:max-content;max-width:100%;flex-wrap:nowrap;gap:9px;padding:5px 8px 5px 5px;margin-top:6px;border:1px solid #ffffffa3;border-radius:7px;background:#f7f7f5f5;box-shadow:0 3px 15px #0003}.capture-mosaic-options .capture-divider{margin:0}.capture-mosaic-modes{display:flex;gap:2px}.capture-mosaic-modes button{display:flex;align-items:center;justify-content:center;width:30px;height:28px;padding:0;border-radius:4px;background:transparent;color:#373737}.capture-mosaic-modes button:hover{background:#e2e2df}.capture-mosaic-modes button.active{background:#4387ff;color:#fff}.capture-mosaic-dot{width:7px;height:7px;border-radius:50%;background:currentColor}.capture-mosaic-area{width:16px;height:13px;border:1px dotted currentColor;background:repeating-conic-gradient(currentColor 0 25%,transparent 0 50%) 0 0/2px 2px}
.capture-blur-preview{width:25px;height:25px;flex:0 0 25px;background:radial-gradient(circle,transparent 10%,#888b 31%,#9997 46%,transparent 72%)}.capture-mosaic-options input[type=range]{appearance:none;width:108px;min-width:50px;height:18px;margin:0;background:transparent;cursor:ew-resize}.capture-mosaic-options input[type=range]::-webkit-slider-runnable-track{height:3px;border-radius:3px;background:linear-gradient(to right,#4387ff 0 var(--mosaic-progress),rgb(67 135 255 / .5) var(--mosaic-progress) 100%)}.capture-mosaic-options input[type=range]::-webkit-slider-thumb{appearance:none;width:11px;height:11px;margin-top:-4px;border:2px solid #4387ff;border-radius:50%;background:#fff}.capture-mosaic-options output{min-width:22px;text-align:right;font-size:13px;font-variant-numeric:tabular-nums}
/* 属性栏比 42 像素的主工具栏更紧凑，方向与偏移统一由选区外可用空间决定。 */
.capture-toolbar>.capture-tool-options{position:absolute;z-index:1;left:-1px;top:var(--capture-options-top);width:calc(100% + 2px);box-sizing:border-box;margin:0;padding:4px;border:1px solid #ffffffa3;border-radius:7px;background:#f7f7f5f5;box-shadow:0 3px 15px #0003}.capture-toolbar>.capture-mosaic-options{width:max-content;max-width:calc(100% + 2px)}
.capture-mosaic-modes button{height:24px}.capture-blur-preview{height:24px}.capture-text-palette{display:grid;grid-template-columns:repeat(10,12px);gap:2px}.capture-text-palette button{width:12px;height:12px;border:1px solid #999;border-radius:2px;padding:0}.capture-text-palette button.chosen{outline:1px solid #4387ff;outline-offset:1px}
.capture-error{position:absolute;bottom:18px;left:50%;transform:translateX(-50%);max-width:80%;z-index:8;background:#9f625a;color:#fff;padding:10px 15px;border-radius:7px;font-size:13px;line-height:1.6}.capture-error button{margin-left:12px;background:transparent;color:#fff;text-decoration:underline}
</style>
