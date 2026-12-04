import { createApp } from 'vue'
import App from './App.vue'
import PastePopup from './components/PastePopup.vue'
import CaptureEditor from './components/CaptureEditor.vue'
import PinnedImage from './components/PinnedImage.vue'
import ScrollCapture from './components/ScrollCapture.vue'
import RecordingRegion from './components/RecordingRegion.vue'
import ScreenRecording from './components/ScreenRecording.vue'
import './style.css'

// 独立窗口共享打包入口，各自只加载对应的界面。
const pages = { '#popup': PastePopup, '#capture': CaptureEditor, '#pin': PinnedImage, '#recording': ScreenRecording, '#recording-region': RecordingRegion, '#scroll': ScrollCapture, '#scroll-outline': ScrollCapture }
const page = Object.hasOwn(pages, location.hash) ? pages[location.hash as keyof typeof pages] : App
createApp(page).mount('#app')
