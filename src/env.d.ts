import type { ClipboardApi, RecordingApi } from '../shared/types'

declare global {
  interface Window { clipboardApi: ClipboardApi; recordingApi: RecordingApi }
}

export {}
