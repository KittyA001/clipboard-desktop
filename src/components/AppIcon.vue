<script setup lang="ts">
// 统一使用本地 SVG 图标，不引入额外 UI 依赖。
defineProps<{ name: string; size?: number }>()

const paths: Record<string, string[]> = {
  capture: ['M8 3H3v5M16 3h5v5M21 16v5h-5M8 21H3v-5', 'M8 8h8v8H8z'],
  'scroll-capture': ['M6 3h12v18H6z', 'M12 7v10m-3-3 3 3 3-3'],
  select: ['M4 4h16v16H4z', 'M1 7h6M7 1v6M17 23v-6M23 17h-6'],
  rectangle: ['M3 5h18v14H3z'],
  'filled-rectangle': ['M3 5h18v14H3z'],
  ellipse: ['M21 12a9 7 0 1 1-18 0 9 7 0 0 1 18 0Z'],
  shapes: ['M3 4h15v14H3z', 'M22 17a7 5 0 1 1-14 0 7 5 0 0 1 14 0Z'],
  'draw-arrow': ['M4 20 20 4M10 4h10v10'],
  line: ['M4 18 20 6'],
  'large-arrow': ['m3 18 10-10-3-3h11v11l-3-3L8 23z'],
  'stroke-line': ['M3 12h18'],
  'stroke-small-arrow': ['M3 12h14', 'm14 8 8 4-8 4 2-4z'],
  'stroke-large-arrow': ['m3 12 12-3-1-3 8 6-8 6 1-3z'],
  'stroke-outline-arrow': ['m3 12 12-3-1-3 8 6-8 6 1-3z'],
  mosaic: ['M3 3h18v18H3z', 'M3 3h9v9H3zM12 12h9v9h-9z'],
  pen: ['m4 16 12-12 4 4L8 20H4zM13 7l4 4'],
  eraser: ['m14 3 7 7-10 11H7l-5-5zM8 10l7 7M11 21h10'],
  undo: ['M9 4 4 9l5 5M4 9h10a6 6 0 0 1 0 12'],
  redo: ['m15 4 5 5-5 5M20 9H10a6 6 0 0 0 0 12'],
  save: ['M4 3h13l4 4v14H3V3zM7 3v6h10V3M7 21v-8h10v8'],
  sticker: ['M3 3h18v12l-6 6H3zM15 21v-6h6'],
  fullscreen: ['M3 8V3h5M16 3h5v5M21 16v5h-5M8 21H3v-5'],
  plus: ['M12 4v16M4 12h16'],
  minus: ['M4 12h16'],
  clipboard: ['M9 5H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-3', 'M9 3h6v5H9z', 'M8 12h8M8 16h5'],
  grid: ['M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z'],
  text: ['M4 5h16M12 5v15M8 20h8'],
  sum: ['M19 4H5l7 8-7 8h14'],
  'text-extract': ['M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4', 'M8 9h8M8 12h8M8 15h5'],
  'table-excel': ['M3 3h18v18H3zM3 9h18M9 3v18M15 9v12M3 15h18'],
  translate: ['M3 5h12M9 3v2M5 8c1 4 4 6 8 8M12 5c-1 5-4 9-9 11', 'm13 21 4-11 4 11M14.5 17h5'],
  move: ['M12 2v20M2 12h20M8 6l4-4 4 4M8 18l4 4 4-4M6 8l-4 4 4 4M18 8l4 4-4 4'],
  'resize-diagonal': ['M5 10V5h5M14 19h5v-5M5 5l14 14'],
  rotate: ['M4 10a8 8 0 1 1 1 7M4 4v6h6'],
  image: ['M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z', 'm3 16 5-5 4 4 3-3 6 6', 'M15 7h.01'],
  pin: ['m16 3 5 5-4 1-4 6v3l-7-7h3l6-4z', 'm9 15-6 6'],
  search: ['M10.5 18a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15Z', 'm16 16 5 5'],
  settings: ['m9 3-.5 3-2 1-2.8-1L1.8 10l2.3 2-.1 2-2.2 2 2 4 2.7-1 2 1 .5 3h5l.5-3 2-1 2.7 1 2-4-2.2-2-.1-2 2.3-2-1.9-4-2.8 1-2-1L14 3z', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z'],
  trash: ['M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7'],
  copy: ['M9 8h11v13H9z', 'M5 16H3V3h11v2'],
  pause: ['M8 5v14M16 5v14'],
  play: ['m7 4 14 8-14 8z'],
  close: ['m6 6 12 12M6 18 18 6'],
  arrow: ['m9 5 7 7-7 7'],
  check: ['m5 12 4 4L19 6'],
  folder: ['M3 7V4h6l2 3h10v13H3z'],
  file: ['M5 3h9l5 5v13H5z', 'M14 3v6h5M8 13h8M8 17h6'],
  rich: ['M4 3h16v18H4z', 'M8 7h8M8 11h8M8 15h3M14 15h2M8 18h3M14 18h2'],
  keyboard: ['M3 5h18v14H3z', 'M7 9h.01M11 9h.01M15 9h.01M18 9h.01M7 13h.01M11 13h.01M15 13h.01M7 16h10'],
  shield: ['m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6z', 'm8 12 3 3 5-6'],
  clock: ['M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z', 'M12 7v5l3 2'],
  link: ['m10 13 4-4', 'm8 15-1 1a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0', 'm16 9 1-1a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0']
}
</script>

<template>
  <svg :width="size ?? 20" :height="size ?? 20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path v-for="(path, index) in paths[name]" :key="index" :d="path" :fill="name === 'filled-rectangle' || name === 'stroke-large-arrow' || ((name === 'stroke-small-arrow' || name === 'mosaic') && index === 1) ? 'currentColor' : 'none'" />
  </svg>
</template>
