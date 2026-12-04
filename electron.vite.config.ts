import { defineConfig } from 'electron-vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath } from 'node:url'

// 主进程、隔离桥接和 Vue 界面分别构建。
export default defineConfig({
  main: { build: { rollupOptions: { input: {
    index: fileURLToPath(new URL('./electron/main/index.ts', import.meta.url)),
    'scroll-worker': fileURLToPath(new URL('./electron/main/scroll-worker.ts', import.meta.url))
  } } } },
  preload: {
    build: {
      rollupOptions: {
        input: fileURLToPath(new URL('./electron/preload/index.ts', import.meta.url)),
        output: { format: 'cjs', entryFileNames: 'index.cjs' }
      }
    }
  },
  renderer: {
    root: '.',
    plugins: [vue()],
    build: { rollupOptions: { input: 'index.html' } }
  }
})
