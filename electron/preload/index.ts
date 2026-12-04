import { contextBridge, ipcRenderer } from 'electron'
import type { AppSettings, CaptureSelection, ClipboardApi, ImageExportRequest, RecordingApi, ScreenshotOutput } from '../../shared/types'

// 白名单 IPC 桥接，渲染进程不直接访问 Node 或系统剪贴板。
const subscribe = (channel: string, callback: () => void): (() => void) => {
  const listener = (): void => callback()
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: ClipboardApi = {
  getState: () => ipcRenderer.invoke('history:state'),
  copyEntry: (id: string) => ipcRenderer.invoke('history:copy', id),
  pasteEntry: (id: string) => ipcRenderer.invoke('history:paste', id),
  togglePin: (id: string) => ipcRenderer.invoke('history:pin', id),
  deleteEntry: (id: string) => ipcRenderer.invoke('history:delete', id),
  clearHistory: () => ipcRenderer.invoke('history:clear'),
  updateSettings: (settings: AppSettings) => ipcRenderer.invoke('settings:update', settings),
  setOpenAtLogin: (enabled: boolean) => ipcRenderer.invoke('settings:open-at-login', enabled),
  openLoginItems: () => ipcRenderer.invoke('settings:login-items'),
  setPaused: (paused: boolean) => ipcRenderer.invoke('monitor:pause', paused),
  hideWindow: () => ipcRenderer.invoke('window:hide'),
  openManager: () => ipcRenderer.invoke('window:manager'),
  openAccessibility: () => ipcRenderer.invoke('permissions:accessibility'),
  openDataDirectory: () => ipcRenderer.invoke('settings:open-data'),
  saveProcessedImage: (request: ImageExportRequest) => ipcRenderer.invoke('image:save', request),
  copyProcessedImage: (request: ImageExportRequest) => ipcRenderer.invoke('image:copy', request),
  startScreenshot: () => ipcRenderer.invoke('capture:start'),
  openScreenCapturePermissions: () => ipcRenderer.invoke('capture:permissions'),
  chooseScreenshotDirectory: () => ipcRenderer.invoke('capture:directory'),
  getCaptureSession: () => ipcRenderer.invoke('capture:session'),
  captureReady: (loaded) => ipcRenderer.invoke('capture:ready', loaded),
  claimCapture: () => ipcRenderer.invoke('capture:claim'),
  setCaptureTextInput: active => ipcRenderer.invoke('capture:text-input', active),
  recognizeCaptureNumbers: (selection: CaptureSelection) => ipcRenderer.invoke('capture:sum-recognize', selection),
  copyCaptureTotal: (value: string) => ipcRenderer.invoke('capture:sum-copy', value),
  extractCaptureText: selection => ipcRenderer.invoke('capture:text-extract', selection),
  copyExtractedCaptureText: value => ipcRenderer.invoke('capture:text-copy', value),
  recognizeCaptureTable: selection => ipcRenderer.invoke('capture:table-recognize', selection),
  copyCaptureTable: cells => ipcRenderer.invoke('capture:table-copy', cells),
  saveCaptureTable: cells => ipcRenderer.invoke('capture:table-save', cells),
  startScrollCapture: selection => ipcRenderer.invoke('capture:scroll-start', selection),
  getScrollCaptureState: () => ipcRenderer.invoke('scroll:state'),
  scrollCaptureReady: () => ipcRenderer.invoke('scroll:ready'),
  finishScrollCapture: () => ipcRenderer.invoke('scroll:finish'),
  outputScrollCapture: (output, crop) => ipcRenderer.invoke('scroll:output', output, crop),
  cancelScrollCapture: () => ipcRenderer.invoke('scroll:cancel'),
  onScrollCaptureChanged: callback => subscribe('scroll:changed', callback),
  recognizeCaptureText: (selection: CaptureSelection) => ipcRenderer.invoke('capture:text-recognize', selection),
  translateCaptureText: (token, bounds) => ipcRenderer.invoke('capture:text-translate', token, bounds),
  layoutCaptureTranslation: (token, bounds) => ipcRenderer.invoke('capture:text-layout', token, bounds),
  closeCaptureTranslation: () => ipcRenderer.invoke('capture:text-close'),
  finishCapture: (dataUrl: string, output: ScreenshotOutput, selection: CaptureSelection) => ipcRenderer.invoke('capture:finish', dataUrl, output, selection),
  copyCaptureColor: (value: string) => ipcRenderer.invoke('capture:color', value),
  cancelCapture: () => ipcRenderer.invoke('capture:cancel'),
  pinEntry: (id: string) => ipcRenderer.invoke('capture:pin-entry', id),
  getPinnedImage: () => ipcRenderer.invoke('pin:state'),
  pinnedImageReady: (loaded) => ipcRenderer.invoke('pin:ready', loaded),
  updatePinnedImage: (values) => ipcRenderer.invoke('pin:update', values),
  zoomPinnedImage: values => ipcRenderer.invoke('pin:zoom', values),
  dragPinnedImage: (values) => ipcRenderer.invoke('pin:drag', values),
  closePinnedImage: () => ipcRenderer.invoke('pin:close'),
  onStateChanged: (callback) => subscribe('history:changed', callback),
  onWindowShown: (callback) => subscribe('window:shown', callback),
  onOpenSettings: (callback) => subscribe('settings:open', callback)
}

contextBridge.exposeInMainWorld('clipboardApi', api)


// 录屏 IPC 单独由主进程校验窗口与帧身份。
const recordingApi: RecordingApi = {
  resize: height => ipcRenderer.invoke('recording:resize', height),
  state: () => ipcRenderer.invoke('recording:state'),
  select: id => ipcRenderer.invoke('recording:select', id),
  permissions: () => ipcRenderer.invoke('recording:permissions'),
  destination: () => ipcRenderer.invoke('recording:destination'),
  requestMicrophone: () => ipcRenderer.invoke('recording:microphone'),
  pickRegion: () => ipcRenderer.invoke('recording:pick-region'),
  regionLanguage: () => ipcRenderer.invoke('recording:region-language'),
  regionResult: selection => ipcRenderer.invoke('recording:region-result', selection),
  chunk: data => ipcRenderer.invoke('recording:chunk', data),
  finish: () => ipcRenderer.invoke('recording:finish'),
  abort: () => ipcRenderer.invoke('recording:abort'),
  onStop: callback => subscribe('recording:stop', callback)
}
contextBridge.exposeInMainWorld('recordingApi', recordingApi)
