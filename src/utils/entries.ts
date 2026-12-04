import type { AppLanguage, ClipboardEntry } from '../../shared/types'
import { translate } from '../../shared/i18n'

// 列表和浮窗共用内容名称，文件支持按名称搜索。
export function entryLabel(entry: ClipboardEntry, language: AppLanguage): string {
  if (entry.kind === 'file') return entry.files.map(file => file.name).join('\n')
  if (entry.text.length > 0) return entry.text
  return entryTypeLabel(entry, language)
}

// 只显示面向用户的类型，不把原生格式标识当作正文。
export function entryTypeLabel(entry: ClipboardEntry, language: AppLanguage): string {
  if (entry.kind === 'file') return translate(language, entry.files.some(file => file.isDirectory) ? '{count} 个文件或文件夹' : '{count} 个文件', { count: entry.files.length })
  if (entry.kind === 'image') return translate(language, '图片')
  if (entry.kind === 'text') return translate(language, '文本')
  if (entry.formats.some(type => /pdf/i.test(type))) return translate(language, 'PDF 内容')
  if (entry.formats.some(type => /microsoft|openxml|openoffice/i.test(type))) return translate(language, 'Office 格式内容')
  return translate(language, '带格式内容')
}

export function matchesEntry(entry: ClipboardEntry, keyword: string, language: AppLanguage): boolean {
  return keyword.length === 0 || entryLabel(entry, language).toLocaleLowerCase().includes(keyword)
}
