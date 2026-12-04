import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

// 生成独立后台测试副本，禁止真实选区监听、下载提示、窗口显示和剪贴板写入。
const root = fileURLToPath(new URL('../', import.meta.url))
const run = promisify(execFile)
if (process.platform !== 'darwin') process.exit(0)
// 新版仅保留截图翻译，不再向系统服务菜单声明选区翻译入口。
const settings = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
assert.equal(settings.build.mac.extendInfo.NSServices, undefined)
const serviceSource = await readFile(join(root, 'native/translation-service.swift'), 'utf8')
assert.doesNotMatch(serviceSource, /addGlobalMonitorForEvents|servicesProvider\s*=/)
console.log('✓ 划词监听和右键系统服务入口均已移除')
const directory = await mkdtemp(join(tmpdir(), 'shitie-translation-test-'))
const artifacts = join(root, 'artifacts')
try {
  const bundle = join(directory, 'Translation Tests.app')
  await mkdir(join(bundle, 'Contents/MacOS'), { recursive: true })
  await mkdir(artifacts, { recursive: true })
  await writeFile(join(bundle, 'Contents/Info.plist'), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>local.shitie.translation-tests</string><key>CFBundleExecutable</key><string>TranslationTests</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>')
  const executable = join(bundle, 'Contents/MacOS/TranslationTests')
  const compiled = await run('xcrun', ['swiftc', '-swift-version', '5', '-parse-as-library', '-target', 'arm64-apple-macos15.0',
    '-module-cache-path', '/private/tmp/shitie-swift-module-cache', join(root, 'native/translation-model.swift'), join(root, 'native/translation-window.swift'), join(root, 'native/translation-scroll.swift'), join(root, 'native/translation-selection.swift'), join(root, 'native/translation-shortcut.swift'), join(root, 'native/translation-services.swift'), join(root, 'native/translation-service.swift'), join(root, 'tests/translation-native.swift'), '-o', executable], { timeout: 60_000 })
  assert.equal(compiled.stderr, '', '原生翻译测试不能有编译警告')
  await run('codesign', ['--force', '--sign', '-', bundle])
  const result = await run(executable, [artifacts], { timeout: 35_000 })
  process.stdout.write(result.stdout)

  // 后台加载翻译模块并校验非法参数，不创建可见窗口或启动选区监听。
  const electronBundle = join(directory, 'Translation Bridge Tests.app')
  await run('ditto', ['--clone', join(root, 'node_modules/electron/dist/Electron.app'), electronBundle])
  await run('python3', ['-c', 'import plistlib,sys; p=sys.argv[1]; d=plistlib.load(open(p,"rb")); d.update(LSUIElement=True,CFBundleIdentifier="local.shitie.translation-bridge-tests"); plistlib.dump(d,open(p,"wb"))', join(electronBundle, 'Contents/Info.plist')])
  await run('codesign', ['--force', '--deep', '--sign', '-', electronBundle])
  const bootstrap = join(directory, 'bootstrap.cjs')
  await writeFile(bootstrap, `
    const assert = require('node:assert/strict');
    const { app, BrowserWindow } = require('electron');
    app.setPath('userData', ${JSON.stringify(join(directory, 'data'))});
    app.setPath('logs', ${JSON.stringify(join(directory, 'logs'))});
    void app.whenReady().then(async () => {
      app.setActivationPolicy('accessory');
      const bridge = require(${JSON.stringify(join(root, 'resources/bin/translation-bridge.node'))});
      for (const value of [undefined, {}, 'fr', 'en\\0bad']) assert.throws(() => bridge.start(value), /语言无效/);
      for (const value of [undefined, {}, '', 'en\\0bad', ' '.repeat(3), '字'.repeat(20001)]) assert.throws(() => bridge.embedText(Buffer.alloc(8), value, { x: 0, y: 0, width: 100, height: 30 }), /内容无效/);
      for (const bounds of [{}, { x: NaN, y: 0, width: 100, height: 30 }, { x: 0, y: 0, width: 0, height: 30 }]) assert.throws(() => bridge.embedText(Buffer.alloc(8), 'Generated text', bounds), /内容无效/);
      assert.equal(bridge.available(), false, '原生服务未启动时不可提交截图译文');
      assert.equal(bridge.start('zh-CN'), true);
      assert.equal(bridge.available(), true);
      const view = new BrowserWindow({ show: false, type: 'panel', frame: false, width: 900, height: 600, webPreferences: { sandbox: true } });
      await view.loadURL('data:text/html,<html><body>Generated screenshot canvas</body></html>');
      const bounds = { x: 100, y: 80, width: 538, height: 200 };
      const handle = view.getNativeWindowHandle();
      assert.ok(bridge.embedText(handle, 'Hello, world!', bounds) > 100);
      assert.ok(bridge.layout(handle, { ...bounds, x: 200 }) > 100);
      assert.equal(view.isVisible(), false);
      assert.equal(BrowserWindow.getAllWindows().length, 1, '翻译不创建第二个 Electron 窗口');
      bridge.hide();
      assert.equal(bridge.layout(handle, bounds), 0);
      assert.equal(view.isDestroyed(), false, '关闭译文保留截图宿主');
      view.destroy();
      bridge.setLanguage('en'); bridge.stop(); bridge.stop();
      assert.equal(BrowserWindow.getAllWindows().length, 0);
      console.log('✓ 真实 Electron 内原生翻译模块加载、参数校验、隐藏截图窗口真实句柄嵌入与重复清理通过；未启动选区查询');
      app.exit(0);
    }).catch(error => { console.error(error.stack); app.exit(1); });
  `)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const bridge = await run(join(electronBundle, 'Contents/MacOS/Electron'), [bootstrap], { env, timeout: 25_000 })
  process.stdout.write(bridge.stdout)
} catch (error) {
  if (error.stdout) process.stdout.write(error.stdout)
  if (error.stderr) process.stderr.write(error.stderr)
  throw error
} finally { await rm(directory, { recursive: true, force: true }) }
