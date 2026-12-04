import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'

// 临时后台副本使用真实隐藏编辑器和生成图片，禁止显示窗口、聚焦或读取屏幕。
const root = fileURLToPath(new URL('../', import.meta.url))
const directory = await mkdtemp(join(tmpdir(), 'shitie-startup-'))
const bundle = join(directory, 'Shitie Startup Test.app')
const run = promisify(execFile)
try {
  await run('ditto', ['--clone', join(root, 'node_modules/electron/dist/Electron.app'), bundle])
  await run('python3', ['-c', 'import plistlib,sys; p=sys.argv[1]; d=plistlib.load(open(p,"rb")); d.update(LSUIElement=True,CFBundleIdentifier="local.shitie.startup-test"); plistlib.dump(d,open(p,"wb"))', join(bundle, 'Contents/Info.plist')])
  await run('codesign', ['--force', '--deep', '--sign', '-', bundle])
  await mkdir(join(directory, 'data'))
  // 读取真实窗口默认层级，确保框选时覆盖菜单栏且低于系统弹出菜单。
  const fixtureSource = join(directory, 'window-level.mm')
  const fixtureModule = join(directory, 'window-level.node')
  await writeFile(fixtureSource, `
    #import <AppKit/AppKit.h>
    #include <node_api.h>
    #include <string.h>
    static napi_value windowLevel(napi_env env, napi_callback_info info) {
      napi_value handle, result; size_t count = 1, length; void *data, *pointer;
      napi_get_cb_info(env, info, &count, &handle, nullptr, nullptr);
      napi_get_buffer_info(env, handle, &data, &length); memcpy(&pointer, data, sizeof(pointer));
      NSWindow *window = [(__bridge NSView *)pointer window];
      napi_create_int64(env, window.level, &result); return result;
    }
    static napi_value initialize(napi_env env, napi_value exports) {
      napi_property_descriptor property = { "windowLevel", nullptr, windowLevel, nullptr, nullptr, nullptr, napi_default, nullptr };
      napi_define_properties(env, exports, 1, &property);
      napi_value value;
      napi_create_int64(env, NSStatusWindowLevel, &value); napi_set_named_property(env, exports, "statusLevel", value);
      napi_create_int64(env, NSPopUpMenuWindowLevel, &value); napi_set_named_property(env, exports, "popUpMenuLevel", value);
      return exports;
    }
    NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
  `)
  await run('xcrun', ['clang++', '-std=c++17', '-fobjc-arc', '-bundle', '-undefined', 'dynamic_lookup', '-DNAPI_VERSION=8',
    '-I', resolve(dirname(process.execPath), '../include/node'), '-framework', 'AppKit', fixtureSource, '-o', fixtureModule])
  await build({
    entryPoints: [join(root, 'electron/main/capture.ts')], outfile: join(directory, 'controller.cjs'), bundle: true, platform: 'node', format: 'cjs', charset: 'utf8',
    define: { 'import.meta.dirname': JSON.stringify(join(root, 'out/main')), 'import.meta.url': JSON.stringify(new URL('../electron/main/capture.ts', import.meta.url).href) },
    plugins: [{ name: 'hidden-capture-mocks', setup(plugin) {
      plugin.onResolve({ filter: /^(electron|node:module)$/ }, args => ({ path: args.path, namespace: 'hidden-mocks' }))
      plugin.onLoad({ filter: /.*/, namespace: 'hidden-mocks' }, args => ({ contents: args.path === 'electron'
        ? 'export const { app, BrowserWindow, desktopCapturer, dialog, globalShortcut, Menu, nativeImage, screen, shell, systemPreferences } = globalThis.startupElectron'
        : 'export const createRequire = () => () => globalThis.startupNative' }))
    } }]
  })
  const bootstrap = join(directory, 'bootstrap.cjs')
  await writeFile(bootstrap, `
    const assert = require('node:assert/strict');
    const { app, BrowserWindow, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeImage, net, protocol, screen, shell, systemPreferences } = require('electron');
    const bridge = require(${JSON.stringify(join(root, 'resources/bin/capture-bridge.node'))});
    const fixture = require(${JSON.stringify(fixtureModule)});
    app.setPath('userData', ${JSON.stringify(join(directory, 'data'))});
    app.setPath('logs', ${JSON.stringify(join(directory, 'logs'))});
    app.disableHardwareAcceleration();
    protocol.registerSchemesAsPrivileged([{ scheme: 'shitie', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
    app.on('window-all-closed', () => {});
    let reads = 0, loads = 0, shown = 0, requested = 0, exported = null;
    const area = { x: 0, y: 0, width: 960, height: 640 };
    const display = { id: 1, bounds: area, workArea: area, size: area, scaleFactor: 1 };
    class HiddenWindow extends BrowserWindow {
      constructor(options) { super({ ...options, webPreferences: { ...options.webPreferences, offscreen: true } }); }
      showInactive() { shown++; }
      focus() { throw new Error('测试禁止聚焦窗口'); }
    }
    globalThis.startupNative = { prepareCaptureWindow: bridge.prepareCaptureWindow, getWindows: () => [], focusCaptureWindow: () => {} };
    globalThis.startupElectron = { app, BrowserWindow: HiddenWindow, dialog, globalShortcut, Menu, nativeImage, shell,
      systemPreferences: { getMediaAccessStatus: () => 'granted' },
      screen: { getAllDisplays: () => [display], getCursorScreenPoint: () => ({ x: 150, y: 130 }), getDisplayNearestPoint: () => display },
      desktopCapturer: { getSources: async () => {
        reads++;
        const pixels = Buffer.alloc(960 * 640 * 4, 255);
        pixels.set([10, 20, 30, 255], 0);
        pixels.set([90, 100, 110, 255], pixels.length - 4);
        return [{ display_id: '1', thumbnail: nativeImage.createFromBitmap(pixels, { width: 960, height: 640 }) }];
      } }
    };
    const { CaptureController } = require('./controller.cjs');
    const until = async check => { const deadline = Date.now() + 8000; while (!check()) { if (Date.now() > deadline) throw new Error('隐藏编辑器加载超时'); await new Promise(resolve => setTimeout(resolve, 10)); } };
    void app.whenReady().then(async () => {
      app.setActivationPolicy('accessory');
      const controller = new CaptureController({ store: { getSettings: () => ({ language: 'zh-CN' }) }, monitor: {},
        beforePermissions: () => () => {},
        beforeCapture: () => ({ hidden: false, restore() {} }), onChange() {},
        loadPage: async window => { loads++; await window.loadFile(${JSON.stringify(join(root, 'out/renderer/index.html'))}, { hash: 'capture' }); }
      });
      protocol.handle('shitie', request => {
        const match = /^\\/([a-f0-9-]{36})\\/(\\d+)\\.bmp$/.exec(new URL(request.url).pathname);
        const bytes = match === null ? null : controller.imageData(match[1], Number(match[2]));
        return bytes === null ? new Response(null, { status: 404 }) : new Response(bytes, {
          headers: { 'Content-Type': 'image/bmp', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' }
        });
      });
      ipcMain.handle('capture:session', event => { requested++; return controller.getSession(BrowserWindow.fromWebContents(event.sender)); });
      ipcMain.handle('capture:ready', (event, loaded) => controller.markReady(BrowserWindow.fromWebContents(event.sender), loaded));
      ipcMain.handle('capture:claim', event => controller.claim(BrowserWindow.fromWebContents(event.sender)));
      ipcMain.handle('capture:text-input', (event, active) => controller.setTextInput(BrowserWindow.fromWebContents(event.sender), active));
      ipcMain.handle('capture:finish', (_event, data) => { exported = data; return true; });
      const coldStart = performance.now(); await controller.start(false); const cold = performance.now() - coldStart;
      assert.equal(reads, 1); assert.equal(loads, 1); assert.equal(shown, 1);
      const firstView = controller.windows[0];
      const firstLevel = fixture.windowLevel(firstView.getNativeWindowHandle());
      assert.ok(firstLevel >= fixture.statusLevel, '截图窗口必须覆盖菜单栏和普通应用');
      assert.ok(firstLevel < fixture.popUpMenuLevel, '截图窗口默认低于系统弹出菜单，当前层级：' + firstLevel);
      const firstSession = controller.session(firstView);
      const decoded = await firstView.webContents.executeJavaScript(\`
        (() => {
          const image = document.querySelector('.capture-background');
          const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
          const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
          return { width: image.naturalWidth, height: image.naturalHeight,
            first: Array.from(context.getImageData(0, 0, 1, 1).data),
            last: Array.from(context.getImageData(canvas.width - 1, canvas.height - 1, 1, 1).data),
            exportable: canvas.toDataURL('image/png').startsWith('data:image/png;base64,') };
        })()
      \`);
      assert.deepEqual(decoded, { width: 960, height: 640, first: [30, 20, 10, 255], last: [110, 100, 90, 255], exportable: true }, '真实浏览器无损解码、上下方向、颜色通道与画布导出必须正确');
      await firstView.webContents.executeJavaScript("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))");
      await until(() => exported !== null);
      const output = nativeImage.createFromDataURL(exported);
      const outputPixels = output.toBitmap();
      assert.deepEqual(output.getSize(), { width: 960, height: 640 });
      assert.deepEqual([...outputPixels.subarray(0, 4)], [10, 20, 30, 255]);
      assert.deepEqual([...outputPixels.subarray(outputPixels.length - 4)], [90, 100, 110, 255], '真实编辑器导出的 PNG 保持原图边缘像素');
      // 只模拟逻辑可见状态进入关闭分支，真实窗口从未显示。
      const originalVisible = firstView.isVisible;
      firstView.isVisible = () => true;
      controller.cancel();
      firstView.isVisible = originalVisible;
      assert.equal(firstView.isDestroyed(), false, '关闭时保留隐藏渲染层，避免与移出屏幕发生在同一轮');
      assert.equal(firstView.getOpacity(), 0, '真实原生窗口已经完全透明');
      assert.equal(firstView.isVisible(), false);
      assert.equal(firstView.isFocused(), false);
      await until(() => firstView.isDestroyed());
      controller.warmup();
      assert.equal((await net.fetch(firstSession.imageUrl)).status, 404, '取消截图后旧图像地址不可访问');
      await until(() => requested === 2);
      const standby = controller.windows[0];
      await controller.prepareStandby(display).loaded;
      assert.equal(fixture.windowLevel(standby.getNativeWindowHandle()), firstLevel, '预加载截图窗口沿用相同的输入法兼容层级');
      assert.equal(reads, 1, '预加载真实 Vue 页面不会读屏');
      assert.equal(shown, 1, '预加载不请求显示窗口');
      assert.ok(BrowserWindow.getAllWindows().every(window => !window.isVisible() && !window.isFocused()));
      const warmStart = performance.now(); await controller.start(false); const warm = performance.now() - warmStart;
      assert.equal(controller.windows[0], standby); assert.equal(loads, 2); assert.equal(reads, 2);
      assert.ok(BrowserWindow.getAllWindows().every(window => !window.isVisible() && !window.isFocused()));
      controller.dispose();
      assert.equal(BrowserWindow.getAllWindows().length, 0);
      console.log('✓ 真实隐藏编辑器：冷启动 ' + cold.toFixed(0) + ' ms，预加载后 ' + warm.toFixed(0) + ' ms（生成屏幕图像）；默认截图层级 ' + firstLevel + ' < ' + fixture.popUpMenuLevel + '、透明关闭、延后释放、无损解码、PNG 导出、会话失效与无显示无聚焦通过');
      app.exit(0);
    }).catch(error => { console.error(error.stack); app.exit(1); });
  `)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = await run(join(bundle, 'Contents/MacOS/Electron'), [bootstrap], { env, timeout: 30_000, maxBuffer: 1_000_000 })
  assert.match(result.stdout, /真实隐藏编辑器/)
  process.stdout.write(result.stdout)
} catch (error) {
  if (error.stderr) process.stderr.write(error.stderr)
  throw error
} finally { await rm(directory, { recursive: true, force: true }) }
