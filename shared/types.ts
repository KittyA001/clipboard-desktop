import type { PinResizeHandle } from './pin'

// 历史类型与界面筛选项。
export type EntryKind = 'text' | 'image' | 'rich' | 'file'
export type HistoryFilter = 'all' | 'text' | 'image' | 'file' | 'pinned'
// 仅支持简体中文和英文，首次启动使用简体中文。
export type AppLanguage = 'zh-CN' | 'en'

// 文件副本只向界面提供名称和大小，实际路径由主进程管理。
export interface ClipboardFile {
  name: string
  byteSize: number
  isDirectory: boolean
}

// 数据库记录对外仅暴露图片协议地址。
export interface ClipboardEntry {
  id: string
  kind: EntryKind
  text: string
  imageUrl: string | null
  width: number | null
  height: number | null
  byteSize: number
  files: ClipboardFile[]
  formats: string[]
  pinned: boolean
  createdAt: number
  lastUsedAt: number
}

// 数量上限包含置顶记录，自动淘汰时保留置顶内容。
export interface AppSettings {
  shortcut: string
  historyLimit: number
  language: AppLanguage
  screenshotShortcut: string
  recordingStartShortcut: string
  recordingStopShortcut: string
  screenshotDirectory: string
  screenshotToHistory: boolean
}

// 登录项状态以 macOS 系统设置为准，不重复保存到数据库。
export interface LoginItemState {
  supported: boolean
  openAtLogin: boolean
  requiresApproval: boolean
}

export interface AppState {
  entries: ClipboardEntry[]
  settings: AppSettings
  paused: boolean
  monitorError: string | null
  platform: string
  accessibilityGranted: boolean
  screenCaptureGranted: boolean
  loginItem: LoginItemState
}

// 截图编辑器仅接收当前屏幕的冻结图像，坐标统一使用逻辑像素。
export interface CaptureWindow { id: number; x: number; y: number; width: number; height: number }
// 当前屏幕内的选区，使用逻辑像素，贴图时保留屏幕显示尺寸。
export interface CaptureSelection { x: number; y: number; width: number; height: number }
// OCR 保留原文、行上下文与位置，数字修正仅影响本次合计。
export interface CaptureOcrText { text: string; line: string; confidence: number; bounds: CaptureSelection }
// 表格 OCR 同时返回文字位置与网格线，全部坐标均归一化到当前选区。
export interface CaptureTableOcr { readings: CaptureOcrText[]; columns: number[]; rows: number[]; width: number; height: number }
export interface CaptureTable { cells: string[][]; gridDetected: boolean }
// 长截图控制条与预览共用状态，像素原图仅通过当前会话协议提供。
export interface ScrollCaptureState {
  language: AppLanguage
  phase: 'starting' | 'capturing' | 'preview'
  selection: CaptureSelection
  width: number
  height: number
  frames: number
  status: 'ready' | 'appended' | 'unchanged' | 'unmatched' | 'reverse' | 'limit'
  imageUrl: string | null
  busy: boolean
  error: string | null
  escapeEnabled: boolean
}
export type CaptureNumberReview = 'percentage' | 'date' | 'identifier' | 'unit' | 'format' | 'confidence'
export interface CaptureSumEntry {
  id: string
  original: string
  value: string
  included: boolean
  review: CaptureNumberReview | null
  bounds: CaptureSelection | null
}
export interface CaptureSession {
  id: string
  language: AppLanguage
  imageUrl: string
  width: number
  height: number
  displayWidth: number
  displayHeight: number
  windows: CaptureWindow[]
  cursor: { x: number; y: number }
}

export interface PinnedImageState {
  imageUrl: string
  language: AppLanguage
  zoom: number
  opacity: number
  shadow: boolean
}

// 移动或等比缩放当前贴图窗口，坐标使用屏幕逻辑像素。
export interface PinnedImageDrag { phase: 'start' | 'move' | 'end'; x: number; y: number; handle?: PinResizeHandle }

// 连续缩放期间使用固定画布，图片由渲染层做合成变换。
export interface PinnedImageZoomState {
  zoom: number
  maxZoom: number
  originalWidth: number
  originalHeight: number
  center: { x: number; y: number }
  area: CaptureSelection
  windowBounds: CaptureSelection
}

export type ScreenshotOutput = 'copy' | 'save' | 'pin'

// 图片处理仅传递编码结果，文件读写和剪贴板操作仍由主进程执行。
export type ImageOutputFormat = 'png' | 'jpeg'
export interface ImageExportRequest { data: Uint8Array; format: ImageOutputFormat; name: string }

// 录屏文件由主进程持有，页面只接收路径展示与分段写入接口。
export interface RecordingApi {
  resize: (contentHeight: number) => Promise<void>
  state: () => Promise<{ language: AppLanguage; displays: { id: number; label: string; width: number; height: number }[]; displayId: number; directory: string | null }>
  select: (id: number) => Promise<void>
  permissions: () => Promise<void>
  destination: () => Promise<string | null>
  requestMicrophone: () => Promise<boolean>
  pickRegion: () => Promise<CaptureSelection | null>
  regionLanguage: () => Promise<AppLanguage>
  regionResult: (selection: CaptureSelection | null) => Promise<void>
  chunk: (data: Uint8Array) => Promise<void>
  finish: () => Promise<string>
  abort: () => Promise<string | null>
  onStop: (callback: () => void) => () => void
}

export interface ClipboardApi {
  getState: () => Promise<AppState>
  copyEntry: (id: string) => Promise<void>
  pasteEntry: (id: string) => Promise<void>
  togglePin: (id: string) => Promise<void>
  deleteEntry: (id: string) => Promise<void>
  clearHistory: () => Promise<void>
  updateSettings: (settings: AppSettings) => Promise<void>
  setOpenAtLogin: (enabled: boolean) => Promise<void>
  openLoginItems: () => Promise<void>
  setPaused: (paused: boolean) => Promise<void>
  hideWindow: () => Promise<void>
  openManager: () => Promise<void>
  openAccessibility: () => Promise<void>
  openDataDirectory: () => Promise<void>
  saveProcessedImage: (request: ImageExportRequest) => Promise<boolean>
  copyProcessedImage: (request: ImageExportRequest) => Promise<void>
  startScreenshot: () => Promise<void>
  openScreenCapturePermissions: () => Promise<void>
  chooseScreenshotDirectory: () => Promise<string | null>
  getCaptureSession: () => Promise<CaptureSession>
  captureReady: (loaded: boolean) => Promise<void>
  claimCapture: () => Promise<void>
  // 文字编辑时同步系统输入焦点和候选框所需的窗口层级。
  setCaptureTextInput: (active: boolean) => Promise<void>
  recognizeCaptureNumbers: (selection: CaptureSelection) => Promise<CaptureSumEntry[]>
  copyCaptureTotal: (value: string) => Promise<void>
  extractCaptureText: (selection: CaptureSelection) => Promise<string>
  copyExtractedCaptureText: (value: string) => Promise<void>
  recognizeCaptureTable: (selection: CaptureSelection) => Promise<CaptureTable>
  copyCaptureTable: (cells: string[][]) => Promise<void>
  saveCaptureTable: (cells: string[][]) => Promise<boolean>
  startScrollCapture: (selection: CaptureSelection) => Promise<void>
  getScrollCaptureState: () => Promise<ScrollCaptureState>
  scrollCaptureReady: () => Promise<void>
  finishScrollCapture: () => Promise<void>
  outputScrollCapture: (output: 'copy' | 'save', crop: CaptureSelection) => Promise<boolean>
  cancelScrollCapture: () => Promise<void>
  onScrollCaptureChanged: (callback: () => void) => () => void
  recognizeCaptureText: (selection: CaptureSelection) => Promise<string>
  translateCaptureText: (token: string, bounds: CaptureSelection) => Promise<number>
  layoutCaptureTranslation: (token: string, bounds: CaptureSelection) => Promise<number>
  closeCaptureTranslation: () => Promise<void>
  finishCapture: (dataUrl: string, output: ScreenshotOutput, selection: CaptureSelection) => Promise<boolean>
  copyCaptureColor: (value: string) => Promise<void>
  cancelCapture: () => Promise<void>
  pinEntry: (id: string) => Promise<void>
  getPinnedImage: () => Promise<PinnedImageState>
  pinnedImageReady: (loaded: boolean) => Promise<void>
  updatePinnedImage: (values: { zoom?: number; opacity?: number; shadow?: boolean }) => Promise<number>
  zoomPinnedImage: (values: { phase: 'start' | 'move' | 'end'; zoom: number }) => Promise<PinnedImageZoomState>
  dragPinnedImage: (values: PinnedImageDrag) => Promise<void>
  closePinnedImage: () => Promise<void>
  onStateChanged: (callback: () => void) => () => void
  onWindowShown: (callback: () => void) => () => void
  onOpenSettings: (callback: () => void) => () => void
}
