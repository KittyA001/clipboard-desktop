import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEFAULT_SETTINGS, HistoryStore } from '../electron/main/store'
import type { ClipboardSnapshot, PasteboardItem } from '../electron/main/clipboard-formats'
import initSqlJs from 'sql.js'

// 测试快照只使用临时二进制，不依赖系统剪贴板。
function snapshot(items: PasteboardItem[], text = '', filePaths: string[] = []): ClipboardSnapshot {
  return { changeCount: 1, concealed: false, items, text, filePaths, preview: null }
}

// 每个用例使用临时数据库，不触碰日常剪贴板历史。
async function withStore(run: (store: HistoryStore, directory: string) => Promise<void> | void): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'shitie-test-'))
  const store = await HistoryStore.open(directory)
  try { await run(store, directory) }
  finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
}

// 首次展示状态独立保存，不使用历史条数或应用版本判断新安装。
test('新安装的首次展示状态跨重启保留，完成后不会随设置修改或清空历史重置', async () => {
  await withStore(async (store, directory) => {
    assert.equal(store.isFirstLaunchPending(), true)
    const pending = await HistoryStore.open(directory)
    try { assert.equal(pending.isFirstLaunchPending(), true) }
    finally { pending.close() }
    store.markFirstLaunchCompleted()
    store.addText('首次使用记录')
    store.clear()
    store.updateSettings({ ...store.getSettings(), historyLimit: 100 })
    const completed = await HistoryStore.open(directory)
    try { assert.equal(completed.isFirstLaunchPending(), false) }
    finally { completed.close() }
  })
})

test('文本、中文、换行及置顶在重启后保留', async () => {
  await withStore(async (store, directory) => {
    const text = '中文剪贴板\nVue 3 + TypeScript\n  保留空格  '
    store.addText(text)
    store.togglePin(store.list()[0].id)
    const reopened = await HistoryStore.open(directory)
    try {
      assert.equal(reopened.list()[0].text, text)
      assert.equal(reopened.list()[0].pinned, true)
      assert.deepEqual(reopened.getSettings(), DEFAULT_SETTINGS)
    } finally { reopened.close() }
  })
})

test('重复内容复用原记录并保留置顶状态', async () => {
  await withStore((store) => {
    store.addText('常用文本')
    const id = store.list()[0].id
    store.togglePin(id)
    store.addText('常用文本')
    assert.equal(store.list().length, 1)
    assert.equal(store.list()[0].id, id)
    assert.equal(store.list()[0].pinned, true)
  })
})

test('超出上限时淘汰最旧的非置顶记录', async () => {
  await withStore((store) => {
    store.updateSettings({ ...DEFAULT_SETTINGS, historyLimit: 10 })
    store.addText('永久保留')
    store.togglePin(store.list()[0].id)
    for (let i = 0; i < 15; i++) store.addText(`文本 ${i}`)
    assert.equal(store.list().length, 10)
    assert.equal(store.list()[0].text, '永久保留')
    assert.equal(store.list().some((item) => item.text === '文本 0'), false)
    assert.equal(store.list().some((item) => item.text === '文本 14'), true)
  })
})

test('降低上限立即清理，设置在重启后保留', async () => {
  await withStore(async (store, directory) => {
    for (let i = 0; i < 15; i++) store.addText(`记录 ${i}`)
    const settings = { ...DEFAULT_SETTINGS, shortcut: 'Command+Shift+V', historyLimit: 10 }
    store.updateSettings(settings)
    assert.equal(store.list().length, 10)
    const reopened = await HistoryStore.open(directory)
    try { assert.deepEqual(reopened.getSettings(), settings) }
    finally { reopened.close() }
  })
})

test('置顶超过新上限时拒绝设置且保留原数据', async () => {
  await withStore((store) => {
    for (let i = 0; i < 11; i++) {
      store.addText(`置顶 ${i}`)
      store.togglePin(store.list().find((item) => !item.pinned)!.id)
    }
    assert.throws(() => store.updateSettings({ ...DEFAULT_SETTINGS, historyLimit: 10 }), /取消部分置顶/)
    assert.equal(store.list().length, 11)
    assert.equal(store.getSettings().historyLimit, 300)
  })
})

test('图片删除、自动淘汰及清空同步清理本地文件', async () => {
  await withStore((store, directory) => {
    store.updateSettings({ ...DEFAULT_SETTINGS, historyLimit: 10 })
    store.addImage(Buffer.from('test image 1'), 10, 10)
    const imageId = store.list()[0].id
    assert.equal(readdirSync(join(directory, 'images')).length, 1)
    assert.equal(store.list()[0].imageUrl, `shitie://image/${imageId}`)
    store.delete(imageId)
    assert.equal(readdirSync(join(directory, 'images')).length, 0)
    store.addImage(Buffer.from('test image 2'), 10, 10)
    for (let i = 0; i < 10; i++) store.addText(`替换 ${i}`)
    assert.equal(readdirSync(join(directory, 'images')).length, 0)
    store.addImage(Buffer.from('test image 3'), 10, 10)
    store.togglePin(store.list()[0].id)
    store.clear()
    assert.equal(store.list().length, 0)
    assert.equal(readdirSync(join(directory, 'images')).length, 0)
  })
})

test('非法上限和已删除记录产生明确错误', async () => {
  await withStore((store) => {
    for (const historyLimit of [0, 9, 5001, 10.5, NaN]) {
      assert.throws(() => store.updateSettings({ ...DEFAULT_SETTINGS, historyLimit }), /10～5000/)
    }
    assert.throws(() => store.get('missing'), /已不存在/)
    store.addText('')
    assert.equal(store.list().length, 0)
  })
})

test('保留多项目原始二进制，同文字不同排版不合并，重启可还原', async () => {
  await withStore(async (store, directory) => {
    const items: PasteboardItem[] = [{ representations: [
      { type: 'public.utf8-plain-text', data: Buffer.from('表格内容') },
      { type: 'public.rtf', data: Buffer.from('{\\rtf1\\b table}') },
      { type: 'com.microsoft.Excel.biff12', data: Buffer.from([0, 255, 128, 13, 10, 0]) }
    ] }, { representations: [{ type: 'public.pdf', data: Buffer.from('%PDF-1.7\noriginal') }] }]
    await store.addSnapshot(snapshot(items, '表格内容'), 'rich')
    const id = store.list()[0].id
    store.togglePin(id)
    await store.addSnapshot(snapshot(items, '表格内容'), 'rich')
    assert.equal(store.list().length, 1)
    assert.equal(store.list()[0].pinned, true)
    const changed = structuredClone(items)
    changed[0].representations = changed[0].representations.map(rep => ({ ...rep, data: Buffer.from(rep.data) }))
    changed[1].representations = changed[1].representations.map(rep => ({ ...rep, data: Buffer.from(rep.data) }))
    changed[0].representations[1].data = Buffer.from('{\\rtf1\\i table}')
    await store.addSnapshot(snapshot(changed, '表格内容'), 'rich')
    assert.equal(store.list().length, 2)
    const reopened = await HistoryStore.open(directory)
    try {
      const restored = reopened.payload(id)!
      assert.equal(restored.length, 2)
      for (const [index, item] of items.entries()) {
        for (const rep of item.representations) assert.deepEqual(restored[index].representations.find(value => value.type === rep.type)!.data, rep.data)
      }
      assert.ok(reopened.list()[0].formats.includes('com.microsoft.Excel.biff12'))
      assert.equal(readdirSync(join(directory, 'payloads')).length, 2)
    } finally { reopened.close() }
    store.clear()
    assert.equal(readdirSync(join(directory, 'payloads')).length, 0)
  })
})

test('多文件和文件夹保存独立副本，原件删除后字节不变，去重和清空清理附件', async () => {
  await withStore(async (store, directory) => {
    const original = join(directory, 'original')
    mkdirSync(join(original, '资料'), { recursive: true })
    const contents = [Buffer.from([80, 75, 0, 255, 13, 10]), Buffer.from('%PDF-1.7\n中文文档')]
    const paths = [join(original, '报告.docx'), join(original, '统计.xlsx'), join(original, '资料')]
    writeFileSync(paths[0], contents[0])
    writeFileSync(paths[1], contents[0])
    writeFileSync(join(paths[2], '附件.pdf'), contents[1])
    const capture = snapshot([], '', paths)
    await store.addSnapshot(capture, 'file')
    const id = store.list()[0].id
    await store.addSnapshot(capture, 'file')
    assert.equal(store.list().length, 1)
    assert.equal(readdirSync(join(directory, 'files')).length, 1)
    assert.equal(store.list()[0].files[2].isDirectory, true)
    const firstFiles = store.filePaths(id)
    assert.deepEqual(readFileSync(firstFiles[0]), contents[0])
    writeFileSync(paths[0], '修改后的文件')
    await store.addSnapshot(capture, 'file')
    assert.equal(store.list().length, 2, '同路径内容变化应保留为新历史')
    rmSync(original, { recursive: true })
    const reopened = await HistoryStore.open(directory)
    try {
      assert.deepEqual(readFileSync(reopened.filePaths(id)[0]), contents[0])
      assert.deepEqual(readFileSync(join(reopened.filePaths(id)[2], '附件.pdf')), contents[1])
    } finally { reopened.close() }
    store.delete(id)
    assert.equal(existsSync(firstFiles[0]), false)
    store.clear()
    assert.equal(readdirSync(join(directory, 'files')).length, 0)
    assert.equal(readdirSync(join(directory, 'payloads')).length, 0)
  })
})

test('文件保存失败不留下记录或半成品，淘汰同步移除副本', async () => {
  await withStore(async (store, directory) => {
    await assert.rejects(store.addSnapshot(snapshot([], '', [join(directory, 'missing.docx')]), 'file'), /ENOENT/)
    assert.equal(store.list().length, 0)
    assert.equal(readdirSync(join(directory, 'files')).length, 0)
    const original = join(directory, '原件.pdf')
    writeFileSync(original, '%PDF')
    await store.addSnapshot(snapshot([], '', [original]), 'file')
    const path = store.filePaths(store.list()[0].id)[0]
    store.updateSettings({ ...DEFAULT_SETTINGS, historyLimit: 10 })
    for (let index = 0; index < 10; index++) store.addText(`替换文件 ${index}`)
    assert.equal(existsSync(path), false)
    assert.equal(readdirSync(join(directory, 'payloads')).length, 0)
  })
})

test('旧数据库升级保留文本、图片、置顶和自定义快捷键', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'shitie-migrate-'))
  const sql = await initSqlJs()
  const old = new sql.Database()
  const settings = { shortcut: 'Control+Alt+9', historyLimit: 100 }
  old.run(`CREATE TABLE entries (id TEXT PRIMARY KEY, kind TEXT NOT NULL, text TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, image_name TEXT, width INTEGER, height INTEGER, byte_size INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO entries VALUES ('legacy-text', 'text', '原有中文', 'old-hash', NULL, NULL, NULL, 12, 1, 1, 1);
    INSERT INTO entries VALUES ('legacy-image', 'image', '', 'old-image', 'legacy.png', 10, 10, 3, 0, 1, 1);
    INSERT INTO settings VALUES ('paste_popup_option_v_migrated', '1');`)
  old.run('INSERT INTO settings VALUES (?, ?)', ['preferences', JSON.stringify(settings)])
  writeFileSync(join(directory, 'history.sqlite'), old.export())
  old.close()
  mkdirSync(join(directory, 'images'))
  writeFileSync(join(directory, 'images/legacy.png'), 'png')
  const store = await HistoryStore.open(directory)
  try {
    assert.equal(store.isFirstLaunchPending(), false, '旧安装升级保持后台，不重新展示首次界面')
    assert.equal(store.list().length, 2)
    assert.equal(store.list()[0].text, '原有中文')
    assert.equal(store.list()[0].pinned, true)
    assert.deepEqual(store.list()[0].files, [])
    assert.equal(store.payload('legacy-text'), null)
    assert.deepEqual(store.getSettings(), { ...DEFAULT_SETTINGS, ...settings })
    assert.equal(readFileSync(store.imagePath('legacy-image'), 'utf8'), 'png')
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('异步保存文件时其他设置写入不会删除正在复制的副本', async () => {
  await withStore(async (store, directory) => {
    const original = join(directory, 'large.bin')
    writeFileSync(original, Buffer.alloc(2 * 1024 * 1024, 42))
    const capture = store.addSnapshot(snapshot([], '', [original]), 'file')
    // 与异步文件 I/O 交错执行，覆盖附件清理和设置写盘的并发场景。
    const timer = setInterval(() => store.updateSettings({ ...DEFAULT_SETTINGS, historyLimit: 100 }), 1)
    try { await capture }
    finally { clearInterval(timer) }
    assert.equal(store.list().length, 1)
    assert.deepEqual(readFileSync(store.filePaths(store.list()[0].id)[0]), readFileSync(original))
  })
})

// 语言枚举和持久化在数据库层校验，避免界面与主进程状态不一致。
test('语言默认简体中文，只接受两种语言，保存和重启保留选择', async () => {
  await withStore(async (store, directory) => {
    assert.equal(store.getSettings().language, 'zh-CN')
    store.updateSettings({ ...DEFAULT_SETTINGS, language: 'en' })
    assert.throws(() => store.updateSettings({ ...DEFAULT_SETTINGS, language: 'fr' as never }), /仅支持简体中文和英文/)
    assert.equal(store.getSettings().language, 'en')
    const reopened = await HistoryStore.open(directory)
    try { assert.equal(reopened.getSettings().language, 'en') }
    finally { reopened.close() }
    store.updateSettings({ ...DEFAULT_SETTINGS, language: 'zh-CN' })
    assert.equal(store.getSettings().language, 'zh-CN')
  })
})

// 旧设置迁移只补充截图默认值，新选择跨重启保留。
test('截图默认快捷键和历史开关可配置，保存目录与其他偏好重启保留', async () => {
  await withStore(async (store, directory) => {
    assert.equal(store.getSettings().screenshotShortcut, 'Alt+A')
    assert.equal(store.getSettings().screenshotToHistory, true)
    const settings = { ...store.getSettings(), screenshotShortcut: 'Control+Alt+7', screenshotDirectory: join(directory, 'screenshots'), screenshotToHistory: false }
    store.updateSettings(settings)
    const reopened = await HistoryStore.open(directory, join(directory, 'other-folder'))
    try { assert.deepEqual(reopened.getSettings(), settings) }
    finally { reopened.close() }
    assert.throws(() => store.updateSettings({ ...settings, screenshotToHistory: 'bad' as never }), /截图设置无效/)
  })
})


// 录屏目录跨重启保留，和截图设置独立。
test('录屏目录默认未选择，设置变更后仍保留最后选中的文件夹', async () => {
  await withStore(async (store, directory) => {
    assert.equal(store.getRecordingDirectory(), null)
    store.setRecordingDirectory(join(directory, '旧录像'))
    const selected = join(directory, '新录像')
    store.setRecordingDirectory(selected)
    store.updateSettings({ ...store.getSettings(), screenshotDirectory: join(directory, '截图') })
    const reopened = await HistoryStore.open(directory)
    try { assert.equal(reopened.getRecordingDirectory(), selected) }
    finally { reopened.close() }
  })
})
