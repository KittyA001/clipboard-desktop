import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import initSqlJs, { type Database, type SqlJsStatic } from 'sql.js'
import type { AppSettings, ClipboardEntry, ClipboardFile, EntryKind } from '../../shared/types'
import { decodePayload, encodePayload, payloadHash, type ClipboardSnapshot, type PasteboardItem } from './clipboard-formats'
import { snapshotFiles } from './file-snapshots'

// 新用户的快捷键和历史数量。
export const DEFAULT_SETTINGS: AppSettings = {
  shortcut: 'Alt+V', historyLimit: 300, language: 'zh-CN',
  screenshotShortcut: 'Alt+A', screenshotDirectory: '', screenshotToHistory: true,
  recordingStartShortcut: 'Alt+Shift+R', recordingStopShortcut: 'Alt+Shift+S'
}

interface StoredEntry extends ClipboardEntry {
  imageName: string | null
  payloadName: string | null
}

// SQLite 保存元数据，图片、剪贴板格式和原文件副本分别存盘。
export class HistoryStore {
  // 文件异步复制期间，设置保存和置顶操作不能清理正在写入的附件。
  private readonly pendingAssets = new Set<string>()
  private constructor(
    private readonly sql: SqlJsStatic,
    private db: Database,
    readonly directory: string
  ) {}

  static async open(directory: string, screenshotDirectory = ''): Promise<HistoryStore> {
    for (const name of ['images', 'payloads', 'files']) mkdirSync(join(directory, name), { recursive: true, mode: 0o700 })
    const sql = await initSqlJs()
    const databasePath = join(directory, 'history.sqlite')
    const existingDatabase = existsSync(databasePath)
    const db = existingDatabase
      ? new sql.Database(readFileSync(databasePath))
      : new sql.Database()
    const store = new HistoryStore(sql, db, directory)
    db.run(`
      CREATE TABLE IF NOT EXISTS entries (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, text TEXT NOT NULL,
        hash TEXT NOT NULL UNIQUE, image_name TEXT, width INTEGER, height INTEGER,
        byte_size INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS entries_order ON entries(pinned DESC, last_used_at DESC);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `)
    // 旧安装升级直接后台运行，新安装保留首次展示界面的机会。
    if (db.exec("SELECT value FROM settings WHERE key = 'first_launch_completed'").length === 0) {
      db.run('INSERT INTO settings (key, value) VALUES (?, ?)', ['first_launch_completed', existingDatabase ? '1' : '0'])
    }
    // 兼容已有文本和图片数据库，不清空历史或用户设置。
    const columns = db.exec('PRAGMA table_info(entries)')[0].values.map(row => String(row[1]))
    if (!columns.includes('payload_name')) db.run('ALTER TABLE entries ADD COLUMN payload_name TEXT')
    if (!columns.includes('files_json')) db.run("ALTER TABLE entries ADD COLUMN files_json TEXT NOT NULL DEFAULT '[]'")
    if (!columns.includes('formats_json')) db.run("ALTER TABLE entries ADD COLUMN formats_json TEXT NOT NULL DEFAULT '[]'")
    // 升级到浮窗粘贴模式时按用户要求启用 ⌥V，后续仍允许自定义。
    if (db.exec("SELECT value FROM settings WHERE key = 'paste_popup_option_v_migrated'").length === 0) {
      const settings = store.getSettings()
      db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [
        'preferences', JSON.stringify({ ...settings, shortcut: 'Alt+V' })
      ])
      db.run("INSERT INTO settings (key, value) VALUES ('paste_popup_option_v_migrated', '1')")
    }
    // 旧版本设置只补充语言字段，保留历史和其他偏好。
    const preferences = store.getSettings()
    const migrated = { ...preferences }
    if (preferences.language === undefined) migrated.language = 'zh-CN'
    if (preferences.screenshotShortcut === undefined) migrated.screenshotShortcut = DEFAULT_SETTINGS.screenshotShortcut
    // 旧安装可能已经把截图或粘贴设成默认录屏组合，迁移时避开这些组合。
    const used = new Set([migrated.shortcut, migrated.screenshotShortcut, migrated.recordingStartShortcut, migrated.recordingStopShortcut]
      .filter(value => value !== undefined).map(value => value.split('+').sort().join('+')))
    for (const key of ['recordingStartShortcut', 'recordingStopShortcut'] as const) {
      if (migrated[key] !== undefined) continue
      const shortcut = [DEFAULT_SETTINGS[key], 'Alt+Shift+1', 'Alt+Shift+2', 'Alt+Shift+3'].find(value => !used.has(value.split('+').sort().join('+')))!
      migrated[key] = shortcut
      used.add(shortcut.split('+').sort().join('+'))
    }
    if (preferences.screenshotToHistory === undefined) migrated.screenshotToHistory = true
    if (preferences.screenshotDirectory === undefined || preferences.screenshotDirectory.length === 0) migrated.screenshotDirectory = screenshotDirectory
    db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['preferences', JSON.stringify(migrated)])
    store.persist()
    store.removeOrphanAssets()
    return store
  }

  getSettings(): AppSettings {
    const result = this.db.exec("SELECT value FROM settings WHERE key = 'preferences'")
    if (result.length === 0) return { ...DEFAULT_SETTINGS }
    return JSON.parse(String(result[0].values[0][0])) as AppSettings
  }

  // 录屏目录独立保存，更新剪贴板或截图偏好时不会覆盖。
  getRecordingDirectory(): string | null {
    const result = this.db.exec("SELECT value FROM settings WHERE key = 'recording_directory'")
    return result.length === 0 ? null : String(result[0].values[0][0])
  }

  setRecordingDirectory(directory: string): void {
    this.mutate(() => this.db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['recording_directory', directory]))
  }

  // 仅记录默认登录项是否已初始化，开关实际状态仍从系统读取。
  isLoginItemInitialized(): boolean {
    return this.db.exec("SELECT value FROM settings WHERE key = 'login_item_initialized'").length > 0
  }

  markLoginItemInitialized(): void {
    this.mutate(() => this.db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('login_item_initialized', '1')"))
  }

  // 首次界面显示后永久记住，重启或升级均不会重复展示。
  isFirstLaunchPending(): boolean {
    return this.db.exec("SELECT value FROM settings WHERE key = 'first_launch_completed'")[0].values[0][0] === '0'
  }

  markFirstLaunchCompleted(): void {
    this.mutate(() => this.db.run("UPDATE settings SET value = '1' WHERE key = 'first_launch_completed'"))
  }

  list(): ClipboardEntry[] {
    const result = this.db.exec('SELECT * FROM entries ORDER BY pinned DESC, last_used_at DESC, rowid DESC')
    if (result.length === 0) return []
    return result[0].values.map((values) => this.mapRow(result[0].columns, values))
      .map(({ imageName: _imageName, payloadName: _payloadName, ...entry }) => entry)
  }

  get(id: string): StoredEntry {
    const statement = this.db.prepare('SELECT * FROM entries WHERE id = ?')
    try {
      statement.bind([id])
      if (!statement.step()) throw new Error('这条记录已不存在，请选择其他记录。')
      return this.mapRow(statement.getColumnNames(), statement.get())
    } finally {
      statement.free()
    }
  }

  // 内容哈希去重，再次复制时把原记录移到前面。
  addText(text: string): void {
    if (text.length === 0) return
    const bytes = Buffer.from(text, 'utf8')
    this.add('text', bytes, text, null, null)
  }

  addImage(bytes: Buffer, width: number, height: number): void {
    if (bytes.length === 0) return
    this.add('image', bytes, '', width, height)
  }

  // 原始格式作为记录身份，防止相同文字但不同排版被合并。
  async addSnapshot(snapshot: ClipboardSnapshot, kind: EntryKind): Promise<void> {
    const id = randomUUID()
    this.pendingAssets.add(id)
    const payload = encodePayload(snapshot.items)
    const payloadName = `${id}.json`
    const imageName = snapshot.preview === null ? null : `${id}.png`
    let files: ClipboardFile[] = []
    let hash = payloadHash(kind, payload)
    try {
      if (kind === 'file') {
        const saved = await snapshotFiles(snapshot.filePaths, join(this.directory, 'files', id))
        files = saved.files
        hash = saved.hash
      }
      const previous = this.db.exec('SELECT id FROM entries WHERE hash = ?', [hash])
      if (previous.length > 0) {
        this.touch(String(previous[0].values[0][0]))
        return
      }
      writeFileSync(join(this.directory, 'payloads', payloadName), payload, { mode: 0o600 })
      if (imageName !== null && snapshot.preview !== null) writeFileSync(join(this.directory, 'images', imageName), snapshot.preview.bytes, { mode: 0o600 })
      const formats = [...new Set(snapshot.items.flatMap(item => item.representations.map(rep => rep.type)))]
      const byteSize = kind === 'file' ? files.reduce((size, file) => size + file.byteSize, 0)
        : snapshot.items.reduce((size, item) => size + item.representations.reduce((sum, rep) => sum + rep.data.length, 0), 0)
      this.mutate(() => {
        const now = Date.now()
        this.db.run(
          'INSERT INTO entries (id, kind, text, hash, image_name, width, height, byte_size, pinned, created_at, last_used_at, payload_name, files_json, formats_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)',
          [id, kind, snapshot.text, hash, imageName, snapshot.preview?.width ?? null, snapshot.preview?.height ?? null, byteSize,
            now, now, payloadName, JSON.stringify(files), JSON.stringify(formats)]
        )
        this.trim(this.getSettings().historyLimit)
      })
    } finally {
      // 重复、写盘失败或容量淘汰均不留下孤立副本。
      this.pendingAssets.delete(id)
      this.removeOrphanAssets()
    }
  }

  togglePin(id: string): void {
    this.get(id)
    this.mutate(() => this.db.run('UPDATE entries SET pinned = 1 - pinned WHERE id = ?', [id]))
  }

  touch(id: string): void {
    this.get(id)
    this.mutate(() => this.db.run('UPDATE entries SET last_used_at = ? WHERE id = ?', [Date.now(), id]))
  }

  delete(id: string): void {
    this.get(id)
    this.mutate(() => this.db.run('DELETE FROM entries WHERE id = ?', [id]))
  }

  clear(): void {
    this.mutate(() => this.db.run('DELETE FROM entries'))
  }

  updateSettings(settings: AppSettings): void {
    if (typeof settings.screenshotShortcut !== 'string' || typeof settings.screenshotDirectory !== 'string' || typeof settings.screenshotToHistory !== 'boolean') {
      throw new Error('截图设置无效。')
    }
    if (settings.language !== 'zh-CN' && settings.language !== 'en') {
      throw new Error('仅支持简体中文和英文。')
    }
    if (!Number.isInteger(settings.historyLimit) || settings.historyLimit < 10 || settings.historyLimit > 5000) {
      throw new Error('历史数量需要是 10～5000 之间的整数。')
    }
    const pinnedCount = Number(this.db.exec('SELECT COUNT(*) FROM entries WHERE pinned = 1')[0].values[0][0])
    if (pinnedCount > settings.historyLimit) {
      throw new Error(`已有 ${pinnedCount} 条置顶记录，请先取消部分置顶，再降低数量上限。`)
    }
    this.mutate(() => {
      this.db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['preferences', JSON.stringify(settings)])
      this.trim(settings.historyLimit)
    })
  }

  imagePath(id: string): string {
    const entry = this.get(id)
    if (entry.imageName === null) throw new Error('图片记录不存在。')
    return join(this.directory, 'images', entry.imageName)
  }

  // 仅主进程读取二进制和文件路径，渲染进程按记录 ID 发起复制。
  payload(id: string): PasteboardItem[] | null {
    const entry = this.get(id)
    if (entry.payloadName === null) return null
    return decodePayload(readFileSync(join(this.directory, 'payloads', entry.payloadName)))
  }

  filePaths(id: string): string[] {
    const entry = this.get(id)
    if (entry.kind !== 'file') throw new Error('这不是文件记录。')
    return entry.files.map((file, index) => {
      const path = join(this.directory, 'files', id, String(index), file.name)
      if (!existsSync(path)) throw new Error('历史文件副本已不存在，请重新复制原文件。')
      return path
    })
  }

  close(): void {
    this.db.close()
  }

  private add(kind: EntryKind, bytes: Buffer, text: string, width: number | null, height: number | null): void {
    const hash = createHash('sha256').update(kind).update(bytes).digest('hex')
    const previous = this.db.exec('SELECT id FROM entries WHERE hash = ?', [hash])
    if (previous.length > 0) {
      this.touch(String(previous[0].values[0][0]))
      return
    }
    const id = randomUUID()
    const imageName = kind === 'image' ? `${id}.png` : null
    if (imageName !== null) writeFileSync(join(this.directory, 'images', imageName), bytes, { mode: 0o600 })
    try {
      this.mutate(() => {
        const now = Date.now()
        this.db.run(
          'INSERT INTO entries (id, kind, text, hash, image_name, width, height, byte_size, pinned, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)',
          [id, kind, text, hash, imageName, width, height, bytes.length, now, now]
        )
        this.trim(this.getSettings().historyLimit)
      })
    } catch (error) {
      this.removeOrphanAssets()
      throw error
    }
  }

  private trim(limit: number): void {
    const count = Number(this.db.exec('SELECT COUNT(*) FROM entries')[0].values[0][0])
    if (count <= limit) return
    this.db.run(
      'DELETE FROM entries WHERE id IN (SELECT id FROM entries WHERE pinned = 0 ORDER BY last_used_at ASC, rowid ASC LIMIT ?)',
      [count - limit]
    )
  }

  // 原子替换数据库；写盘失败时恢复内存，避免界面显示未保存的数据。
  private mutate(action: () => void): void {
    const snapshot = this.db.export()
    try {
      this.db.run('BEGIN')
      action()
      this.db.run('COMMIT')
      this.persist()
    } catch (error) {
      this.db.close()
      this.db = new this.sql.Database(snapshot)
      throw error
    }
    this.removeOrphanAssets()
  }

  private persist(): void {
    const path = join(this.directory, 'history.sqlite')
    writeFileSync(`${path}.tmp`, this.db.export(), { mode: 0o600 })
    renameSync(`${path}.tmp`, path)
  }

  private removeOrphanAssets(): void {
    const result = this.db.exec('SELECT image_name FROM entries WHERE image_name IS NOT NULL')
    const names = new Set(result.length === 0 ? [] : result[0].values.map((row) => String(row[0])))
    for (const name of readdirSync(join(this.directory, 'images'))) {
      if (!name.endsWith('.png') || names.has(name) || this.pendingAssets.has(name.slice(0, -4))) continue
      try {
        unlinkSync(join(this.directory, 'images', name))
      } catch (error) {
        // 已保存的数据库不受图片清理失败影响，下次启动会再次清理。
        console.error('清理历史图片失败：', error)
      }
    }
    const payloads = this.db.exec('SELECT payload_name FROM entries WHERE payload_name IS NOT NULL')
    const payloadNames = new Set(payloads.length === 0 ? [] : payloads[0].values.map(row => String(row[0])))
    const fileRows = this.db.exec("SELECT id FROM entries WHERE kind = 'file'")
    const fileIds = new Set(fileRows.length === 0 ? [] : fileRows[0].values.map(row => String(row[0])))
    for (const [folder, retained] of [['payloads', payloadNames], ['files', fileIds]] as const) {
      for (const name of readdirSync(join(this.directory, folder))) {
        if (retained.has(name) || this.pendingAssets.has(folder === 'payloads' ? name.slice(0, -5) : name)) continue
        try { rmSync(join(this.directory, folder, name), { recursive: true, force: true }) }
        catch (error) { console.error('清理历史附件失败：', error) }
      }
    }
  }

  private mapRow(columns: string[], values: initSqlJs.SqlValue[]): StoredEntry {
    const row = Object.fromEntries(columns.map((key, index) => [key, values[index]]))
    return {
      id: String(row.id), kind: row.kind as EntryKind, text: String(row.text),
      imageName: row.image_name === null ? null : String(row.image_name),
      payloadName: row.payload_name === null ? null : String(row.payload_name),
      imageUrl: row.image_name === null ? null : `shitie://image/${row.id}`,
      width: row.width === null ? null : Number(row.width),
      height: row.height === null ? null : Number(row.height),
      byteSize: Number(row.byte_size), pinned: row.pinned === 1,
      files: JSON.parse(String(row.files_json)) as ClipboardFile[],
      formats: JSON.parse(String(row.formats_json)) as string[],
      createdAt: Number(row.created_at), lastUsedAt: Number(row.last_used_at)
    }
  }
}
