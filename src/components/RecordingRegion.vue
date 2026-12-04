<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { translate } from '../../shared/i18n'
import type { AppLanguage } from '../../shared/types'
import { rectBetween, type CaptureRect, type Point } from '../utils/capture'

const language = ref<AppLanguage>('zh-CN')
const selection = ref<CaptureRect | null>(null)
let origin: Point | null = null
let pointerId: number | null = null

// 指针位置约束在当前屏幕内，允许向任意方向拖动框选。
function point(event: PointerEvent): Point {
  return { x: Math.max(0, Math.min(innerWidth, event.clientX)), y: Math.max(0, Math.min(innerHeight, event.clientY)) }
}

function begin(event: PointerEvent): void {
  if (event.button !== 0 || pointerId !== null) return
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
  pointerId = event.pointerId
  origin = point(event)
  selection.value = null
}

function move(event: PointerEvent): void {
  if (origin !== null && event.pointerId === pointerId) selection.value = rectBetween(origin, point(event))
}

function reset(): void {
  pointerId = null
  origin = null
  selection.value = null
}

function finish(event: PointerEvent): void {
  if (origin === null || event.pointerId !== pointerId) return
  const { x, y, width, height } = rectBetween(origin, point(event))
  if (width < 8 || height < 8) { reset(); return }
  void window.recordingApi.regionResult({
    x: x / innerWidth, y: y / innerHeight,
    width: (x + width) / innerWidth - x / innerWidth,
    height: (y + height) / innerHeight - y / innerHeight
  }).catch(console.error)
}

function cancel(event: KeyboardEvent): void {
  if (event.key === 'Escape') void window.recordingApi.regionResult(null).catch(console.error)
}

onMounted(async () => {
  window.addEventListener('keydown', cancel)
  language.value = await window.recordingApi.regionLanguage()
})
onBeforeUnmount(() => window.removeEventListener('keydown', cancel))
</script>

<template>
  <main class="region-picker" @pointerdown="begin" @pointermove="move" @pointerup="finish" @pointercancel="reset">
    <div v-if="selection" class="region-selection" :style="{
      left: `${selection.x}px`, top: `${selection.y}px`,
      width: `${selection.width}px`, height: `${selection.height}px`
    }" />
    <p v-else class="region-hint">{{ translate(language, '拖动鼠标框选录制区域，按 Esc 取消') }}</p>
  </main>
</template>

<style scoped>
:global(html:has(.region-picker)) { background: transparent; }
.region-picker { position: fixed; inset: 0; overflow: hidden; cursor: crosshair; touch-action: none; user-select: none; }
.region-picker:has(.region-hint) { background: #0005; }
.region-selection { position: absolute; border: 2px solid #4087ff; box-shadow: 0 0 0 100vmax #0005; pointer-events: none; }
.region-hint { position: absolute; left: 50%; top: 32px; transform: translateX(-50%); padding: 8px 12px; border-radius: 6px; background: #222d; color: white; pointer-events: none; }
</style>
