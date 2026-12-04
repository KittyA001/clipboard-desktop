<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, type CSSProperties } from 'vue'
import type { PinnedImageDrag, PinnedImageState, PinnedImageZoomState } from '../../shared/types'
import { translate, type MessageKey } from '../../shared/i18n'
import { PIN_RESIZE_HANDLES, PIN_SHADOW_PADDING, type PinResizeHandle } from '../../shared/pin'

// 整张图片支持指针拖动，右键交给主进程显示系统菜单。
const api = window.clipboardApi
const state = ref<PinnedImageState | null>(null)
const error = ref<string | null>(null)
const dragging = ref(false)
// 比例提示独立于图片图层，字号不随缩放变化。
const zoomIndicatorVisible = ref(false)
let zoomIndicatorTimer: ReturnType<typeof setTimeout> | null = null
// 阴影和提示共享显示边界，均独立于图片的缩放图层。
const imageDisplayBounds = computed(() => {
  const viewport = zoomViewport.value
  if (zoomSession.value === null || state.value === null) return { x: PIN_SHADOW_PADDING, y: PIN_SHADOW_PADDING,
    width: window.innerWidth - PIN_SHADOW_PADDING * 2, height: window.innerHeight - PIN_SHADOW_PADDING * 2 }
  const session = zoomSession.value
  const width = session.originalWidth * state.value.zoom, height = session.originalHeight * state.value.zoom
  const x = Math.max(session.area.x, Math.min(session.area.x + session.area.width - width, session.center.x - width / 2))
  const y = Math.max(session.area.y, Math.min(session.area.y + session.area.height - height, session.center.y - height / 2))
  return { x: x - viewport.x, y: y - viewport.y, width, height }
})
const zoomIndicatorStyle = computed<CSSProperties>(() => ({ left: `${imageDisplayBounds.value.x}px`, top: `${imageDisplayBounds.value.y}px` }))
const shadowStyle = computed<CSSProperties>(() => ({ left: `${imageDisplayBounds.value.x}px`, top: `${imageDisplayBounds.value.y}px`,
  width: `${imageDisplayBounds.value.width}px`, height: `${imageDisplayBounds.value.height}px` }))
function showZoomIndicator(): void {
  zoomIndicatorVisible.value = true
  if (zoomIndicatorTimer !== null) clearTimeout(zoomIndicatorTimer)
  zoomIndicatorTimer = setTimeout(() => { zoomIndicatorVisible.value = false; zoomIndicatorTimer = null }, 1000)
}
const t = (key: MessageKey): string => translate(state.value === null ? 'zh-CN' : state.value.language, key)
let unsubscribe: (() => void) | null = null
let refreshing = false
let dragTarget: HTMLElement | null = null
let pointerId: number | null = null
let dragStarting = false
// 区分连续按下的手势，避免旧的异步提交接续到新的一次长按。
let dragRevision = 0
// 按下后先保持画面，实际移动超过阈值才提交拖动布局。
let pendingDragCommit: (() => void) | null = null
let dragStartPoint = { x: 0, y: 0 }
let lastPoint = { x: 0, y: 0 }
let resizeHandle: PinResizeHandle | undefined
// 连续手势合并到动画帧，保留尚未落到主进程的累计缩放量。
let zoomTarget: number | null = null
let zoomFrame = 0
let zoomUpdating = false
let disposed = false
// 停止滚动后也保留固定画布和合成图层，不在收尾时切换布局。
const zoomSession = ref<PinnedImageZoomState | null>(null)
const zoomViewport = ref({ x: 0, y: 0 })
let zoomBase = 1
let zoomStopRequested = false
const zoomStyle = computed<CSSProperties | undefined>(() => {
  if (zoomSession.value === null || state.value === null) return undefined
  const session = zoomSession.value, zoom = state.value.zoom
  const width = session.originalWidth * zoom, height = session.originalHeight * zoom
  const x = Math.max(session.area.x, Math.min(session.area.x + session.area.width - width, session.center.x - width / 2))
  const y = Math.max(session.area.y, Math.min(session.area.y + session.area.height - height, session.center.y - height / 2))
  const scale = zoom / zoomBase
  // 只变换图片图层，固定画布在首次显示之前完成准备。
  return { width: `${session.originalWidth * zoomBase}px`, height: `${session.originalHeight * zoomBase}px`,
    transform: `translate3d(${x - zoomViewport.value.x}px, ${y - zoomViewport.value.y}px, 0) scale(${scale})` }
})
function syncZoomViewport(): void { zoomViewport.value = { x: window.screenX, y: window.screenY } }

// 读取当前贴图的图片、语言和显示状态。
async function refresh(): Promise<void> {
  if (refreshing) return
  refreshing = true
  try {
    const result = await api.getPinnedImage()
    if (state.value === null) {
      // 窗口尚未显示时准备画布，避免闲置后首次缩放才扩大窗口、露出旧帧。
      const session = await api.zoomPinnedImage({ phase: 'start', zoom: result.zoom })
      zoomSession.value = session
      zoomBase = session.zoom
      zoomViewport.value = { x: session.windowBounds.x, y: session.windowBounds.y }
    }
    // 连续缩放期间保留刚确认的比例，避免迟到的状态刷新造成回跳。
    if (state.value !== null && (zoomUpdating || zoomTarget !== null)) result.zoom = state.value.zoom
    state.value = result
    document.documentElement.lang = result.language
  }
  catch (reason) { error.value = reason instanceof Error ? reason.message : t('操作失败，请重试。') }
  finally { refreshing = false }
}
// 合并高频滚动，按帧平滑靠近目标比例，窗口尺寸由主进程确认。
function queueZoom(value: number): void {
  showZoomIndicator()
  zoomStopRequested = false
  zoomTarget = Math.max(0.1, Math.min(4, value))
  if (!zoomUpdating && zoomFrame === 0) zoomFrame = requestAnimationFrame(() => { void flushZoom() })
}
async function flushZoom(): Promise<void> {
  zoomFrame = 0
  if (zoomTarget === null || disposed || state.value === null) return
  if (zoomSession.value === null) {
    zoomUpdating = true
    try {
      const previousZoom = state.value.zoom
      // 先固定原图布局，再扩大原生画布，避免百分比尺寸在切换时被瞬间拉满。
      const width = window.innerWidth - PIN_SHADOW_PADDING * 2, height = window.innerHeight - PIN_SHADOW_PADDING * 2
      const x = window.screenX + PIN_SHADOW_PADDING, y = window.screenY + PIN_SHADOW_PADDING
      zoomBase = previousZoom
      zoomViewport.value = { x: window.screenX, y: window.screenY }
      zoomSession.value = { zoom: previousZoom, maxZoom: 4, originalWidth: width / previousZoom, originalHeight: height / previousZoom,
        center: { x: x + width / 2, y: y + height / 2 }, area: { x, y, width, height },
        windowBounds: { x: window.screenX, y: window.screenY, width: window.innerWidth, height: window.innerHeight } }
      await nextTick()
      if (zoomStopRequested || disposed) { zoomSession.value = null; return }
      const session = await api.zoomPinnedImage({ phase: 'start', zoom: state.value.zoom })
      zoomSession.value = session
      zoomBase = session.zoom
      if (zoomTarget !== null) zoomTarget = zoomTarget / previousZoom * session.zoom
      state.value.zoom = session.zoom
      zoomViewport.value = { x: session.windowBounds.x, y: session.windowBounds.y }
      if (zoomStopRequested || disposed) {
        await api.zoomPinnedImage({ phase: 'end', zoom: session.zoom })
        zoomSession.value = null
      }
    } catch (reason) { error.value = reason instanceof Error ? reason.message : t('操作失败，请重试。'); zoomTarget = null; zoomSession.value = null }
    finally { zoomUpdating = false }
    if (zoomTarget !== null && !disposed) zoomFrame = requestAnimationFrame(() => { void flushZoom() })
    return
  }
  zoomTarget = Math.max(Math.min(0.1, zoomSession.value.maxZoom), Math.min(zoomSession.value.maxZoom, zoomTarget))
  const target = zoomTarget
  const current = state.value.zoom
  const next = Math.abs(target - current) < 0.0005 ? target : current + (target - current) * 0.3
  state.value.zoom = next
  // 命中范围异步同步，不等待 IPC 才绘制下一帧，也不逐帧改变窗口尺寸。
  void api.zoomPinnedImage({ phase: 'move', zoom: next }).catch(reason => {
    error.value = reason instanceof Error ? reason.message : t('操作失败，请重试。')
    stopZoom()
  })
  if (next === target) {
    zoomTarget = null
  } else zoomFrame = requestAnimationFrame(() => { void flushZoom() })
}
// 仅在边缘调整大小或关闭等后续操作时提交窗口尺寸，滚动停止本身不触发收拢。
async function finishZoom(): Promise<void> {
  if (zoomUpdating || zoomSession.value === null || state.value === null) return
  zoomUpdating = true
  try {
    const result = await api.zoomPinnedImage({ phase: 'end', zoom: state.value.zoom })
    state.value.zoom = result.zoom
    zoomSession.value = result
    zoomViewport.value = { x: result.windowBounds.x, y: result.windowBounds.y }
    if (!disposed) {
      // 等待真实视口尺寸匹配收拢后的窗口，避免仅按固定延迟猜测布局时序。
      for (let frame = 0; frame < 12 && !disposed; frame++) {
        await new Promise<void>(resolve => requestAnimationFrame(() => { syncZoomViewport(); resolve() }))
        if (window.innerWidth === result.windowBounds.width && window.innerHeight === result.windowBounds.height) break
      }
      if (!disposed) await new Promise<void>(resolve => requestAnimationFrame(() => { syncZoomViewport(); resolve() }))
    }
    zoomSession.value = null
  }
  catch (reason) { error.value = reason instanceof Error ? reason.message : t('操作失败，请重试。'); zoomTarget = null }
  finally {
    zoomUpdating = false
    if (zoomTarget !== null && !disposed) zoomFrame = requestAnimationFrame(() => { void flushZoom() })
  }
}
function zoom(delta: number): void { if (state.value !== null && pointerId === null) queueZoom((zoomTarget ?? state.value.zoom) + delta) }
// 开始拖动或关闭时停止余下的缩放帧，避免两种窗口变换同时执行。
function pauseZoom(): void {
  cancelAnimationFrame(zoomFrame)
  zoomFrame = 0
  zoomTarget = null
}
function stopZoom(commit = true): void {
  pauseZoom()
  zoomStopRequested = true
  if (commit) void finishZoom()
}
// 触控板双指上下滑动与 Ctrl+滚轮使用连续比例，横向和零位移不会误缩放。
function onWheel(event: WheelEvent): void {
  if (state.value === null || pointerId !== null || event.deltaY === 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? innerHeight : 1
  const delta = Math.max(-100, Math.min(100, event.deltaY * unit))
  queueZoom((zoomTarget ?? state.value.zoom) * Math.exp(-delta * (event.ctrlKey ? 0.01 : 0.002)))
}

// 图像绘制完成后再显示窗口，结束截图时直接衔接原位贴图。
async function onImageLoaded(): Promise<void> {
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  try { await api.pinnedImageReady(true) }
  catch (reason) { error.value = reason instanceof Error ? reason.message : t('操作失败，请重试。') }
}
function onImageError(): void {
  void api.pinnedImageReady(false).catch(reason => { error.value = reason instanceof Error ? reason.message : t('操作失败，请重试。') })
}

// 使用屏幕坐标移动，指针捕获让鼠标移出图片后仍能继续拖动。
function sendDrag(phase: PinnedImageDrag['phase']): void {
  void api.dragPinnedImage({ phase, ...lastPoint, ...(phase === 'start' && resizeHandle !== undefined ? { handle: resizeHandle } : {}) }).catch(reason => {
    error.value = reason instanceof Error ? reason.message : t('操作失败，请重试。')
    stopDrag()
  })
}
function startDrag(event: PointerEvent, handle?: PinResizeHandle): void {
  if (event.button !== 0 || event.ctrlKey || !event.isPrimary || pointerId !== null) return
  event.preventDefault()
  const revision = ++dragRevision
  const waitForMovement = zoomSession.value !== null || zoomUpdating
  stopZoom(false)
  dragTarget = event.currentTarget as HTMLElement
  pointerId = event.pointerId
  lastPoint = { x: event.screenX, y: event.screenY }
  resizeHandle = handle
  dragging.value = true
  dragTarget.setPointerCapture(event.pointerId)
  if (!waitForMovement) { sendDrag('start'); return }
  dragStarting = true
  const id = pointerId, startPoint = { ...lastPoint }
  dragStartPoint = startPoint
  pendingDragCommit = () => { void (async () => {
    while (zoomUpdating && pointerId === id && dragRevision === revision) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    if (pointerId !== id || dragRevision !== revision) return
    if (handle !== undefined) await finishZoom()
    if (pointerId !== id || dragRevision !== revision) return
    const latest = lastPoint
    lastPoint = startPoint
    sendDrag('start')
    lastPoint = latest
    dragStarting = false
    sendDrag('move')
  })() }
}
function moveDrag(event: PointerEvent): void {
  if (pointerId !== event.pointerId) return
  lastPoint = { x: event.screenX, y: event.screenY }
  if (dragStarting) {
    if ((event.buttons & 1) === 0) { stopDrag(); return }
    if (pendingDragCommit !== null && Math.hypot(lastPoint.x - dragStartPoint.x, lastPoint.y - dragStartPoint.y) >= 3) {
      const commit = pendingDragCommit
      pendingDragCommit = null
      commit()
    }
    return
  }
  sendDrag((event.buttons & 1) === 0 ? 'end' : 'move')
  if ((event.buttons & 1) === 0) stopDrag()
}
function stopDrag(): void {
  dragRevision++
  const previousId = pointerId
  pointerId = null
  dragStarting = false
  pendingDragCommit = null
  resizeHandle = undefined
  dragging.value = false
  if (previousId !== null && dragTarget?.hasPointerCapture(previousId)) dragTarget.releasePointerCapture(previousId)
  dragTarget = null
}
function endDrag(event: PointerEvent): void {
  if (pointerId !== event.pointerId) return
  if (dragStarting) { stopDrag(); return }
  if (event.type === 'pointerup') lastPoint = { x: event.screenX, y: event.screenY }
  sendDrag('end')
  stopDrag()
}
// 保留键盘缩放和 Esc 关闭，不在图片上展示工具条。
function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    stopZoom()
    stopDrag()
    void api.closePinnedImage().catch(reason => { error.value = reason instanceof Error ? reason.message : t('操作失败，请重试。') })
  }
  if (event.key === '+' || event.key === '=') zoom(0.1)
  if (event.key === '-') zoom(-0.1)
}
onMounted(() => { document.documentElement.classList.add('pin-document'); unsubscribe = api.onStateChanged(() => { void refresh() }); document.addEventListener('keydown', onKeydown); void refresh() })
onBeforeUnmount(() => { disposed = true; if (zoomIndicatorTimer !== null) clearTimeout(zoomIndicatorTimer); stopZoom(); stopDrag(); unsubscribe?.(); document.removeEventListener('keydown', onKeydown); document.documentElement.classList.remove('pin-document') })
</script>

<template>
  <main v-if="state !== null" class="pinned-stage" :style="{ padding: zoomSession === null ? `${PIN_SHADOW_PADDING}px` : '0' }">
    <div v-if="state.shadow" class="pinned-shadow" :style="shadowStyle" aria-hidden="true"></div>
    <div class="pinned-image" :class="{ dragging, zooming: zoomSession !== null, 'has-shadow': state.shadow }" :style="zoomStyle" @pointerdown="startDrag($event)" @pointermove="moveDrag" @pointerup="endDrag" @pointercancel="endDrag" @lostpointercapture="endDrag" @contextmenu="pauseZoom()" @wheel.prevent="onWheel">
      <img class="pinned-content" :src="state.imageUrl" alt="" draggable="false" @load="onImageLoaded" @error="onImageError" />
      <span v-for="handle in PIN_RESIZE_HANDLES" :key="handle" class="pin-resize" :class="`pin-resize-${handle}`" :data-handle="handle" @pointerdown.stop="startDrag($event, handle)"></span>
      <div v-if="error !== null" class="pin-error" role="alert">{{ error }}</div>
    </div>
    <div v-if="zoomIndicatorVisible" class="pin-zoom-indicator" :style="zoomIndicatorStyle">{{ t('大小') }}: {{ Math.round(state.zoom * 100) }}%</div>
  </main>
</template>

<style scoped>
.pinned-stage{position:relative;width:100vw;height:100vh;pointer-events:none;background:transparent}
.pin-zoom-indicator{position:absolute;z-index:2;padding:2px 4px;border-radius:3px;background:rgb(255 255 255 / 90%);color:#333;font-size:11px;line-height:14px;font-variant-numeric:tabular-nums;white-space:nowrap;pointer-events:none}
.pinned-image{width:100%;height:100%;position:relative;border:0;outline:0;border-radius:0;background:transparent;cursor:grab;touch-action:none;user-select:none;pointer-events:auto;transform:translateZ(0);will-change:transform;backface-visibility:hidden}
/* 四周均匀扩散，靠近图片稍深，向外柔和过渡。 */
.pinned-shadow{position:absolute;pointer-events:none;box-shadow:0 0 22px 2px rgb(0 0 0 / 32%)}
.pinned-image.zooming{position:absolute;left:0;top:0;transform-origin:0 0;will-change:transform;backface-visibility:hidden}
.pinned-image.dragging{cursor:grabbing}
/* 选区逻辑尺寸与 Retina 像素分别取整，填满选区以免扁图两侧出现透明条。 */
.pinned-content{width:100%;height:100%;object-fit:fill;display:block;user-select:none}
/* 命中区放在图片内侧，不显示描边，也不拦截阴影留白外的应用。 */
.pin-resize{position:absolute;z-index:1}
.pin-resize-n,.pin-resize-s{height:6px;left:10px;right:10px;cursor:ns-resize}
.pin-resize-n{top:0}.pin-resize-s{bottom:0}
.pin-resize-e,.pin-resize-w{width:6px;top:10px;bottom:10px;cursor:ew-resize}
.pin-resize-e{right:0}.pin-resize-w{left:0}
.pin-resize-nw,.pin-resize-ne,.pin-resize-sw,.pin-resize-se{width:10px;height:10px;z-index:2}
.pin-resize-nw{top:0;left:0;cursor:nwse-resize}.pin-resize-ne{top:0;right:0;cursor:nesw-resize}
.pin-resize-sw{bottom:0;left:0;cursor:nesw-resize}.pin-resize-se{bottom:0;right:0;cursor:nwse-resize}
.pin-error{position:absolute;bottom:4px;left:4px;right:4px;background:#9f625a;color:#fff;font-size:10px;padding:4px;pointer-events:none}
</style>
