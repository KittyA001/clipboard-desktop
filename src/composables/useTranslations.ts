import { computed, watchEffect, type Ref } from 'vue'
import type { AppState } from '../../shared/types'
import { translate, type MessageKey, type MessageValues } from '../../shared/i18n'

// 主界面和浮窗使用主进程返回的语言，保存后同步更新。
export function useTranslations(state: Ref<AppState | null>) {
  const language = computed(() => state.value === null ? 'zh-CN' : state.value.settings.language)
  const t = (message: MessageKey, values?: MessageValues): string => translate(language.value, message, values)
  watchEffect(() => {
    document.documentElement.lang = language.value
    document.title = t(location.hash === '#popup' ? '拾贴 · 快速粘贴' : '拾贴 · 剪贴板历史')
  })
  return { language, t }
}
