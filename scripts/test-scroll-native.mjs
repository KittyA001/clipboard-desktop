import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'

// 临时 Electron 测试副本始终隐藏；原生采集由生成像素替代，其余窗口与 Vue 页面真实运行。
const root = fileURLToPath(new URL('../', import.meta.url))
const directory = await mkdtemp(join(tmpdir(), 'shitie-scroll-native-'))
const bundle = join(directory, 'Shitie Scroll Test.app')
const run = promisify(execFile)
try {
  await run('ditto', ['--clone', join(root, 'node_modules/electron/dist/Electron.app'), bundle])
  await run('python3', ['-c', 'import plistlib,sys; p=sys.argv[1]; d=plistlib.load(open(p,"rb")); d.update(LSUIElement=True,CFBundleIdentifier="local.shitie.scroll-tests"); plistlib.dump(d,open(p,"wb"))', join(bundle, 'Contents/Info.plist')])
  await run('codesign', ['--force', '--deep', '--sign', '-', bundle])
  await mkdir(join(directory, 'data'))
  await build({ entryPoints: [join(root, 'electron/main/scroll-capture.ts')], outfile: join(directory, 'controller.cjs'), bundle: true, platform: 'node', format: 'cjs', charset: 'utf8',
    define: { 'import.meta.dirname': JSON.stringify(join(root, 'out/main')), 'import.meta.url': JSON.stringify(new URL('../electron/main/scroll-capture.ts', import.meta.url).href) },
    plugins: [{ name: 'generated-scroll-source', setup(plugin) {
      plugin.onResolve({ filter: /^(electron|node:module)$/ }, args => ({ path: args.path, namespace: 'generated-scroll' }))
      plugin.onLoad({ filter: /.*/, namespace: 'generated-scroll' }, args => ({ contents: args.path === 'electron'
        ? 'export const { app, BrowserWindow, dialog, globalShortcut, nativeImage, screen } = globalThis.scrollTestElectron'
        : 'export const createRequire = () => () => globalThis.scrollTestNative' }))
    } }]
  })
  const bootstrap = join(directory, 'bootstrap.cjs')
  await writeFile(bootstrap, `
    const assert = require('node:assert/strict');
    const { app, BrowserWindow, ipcMain, nativeImage, protocol, net } = require('electron');
    app.setPath('userData', ${JSON.stringify(join(directory, 'data'))}); app.setPath('logs', ${JSON.stringify(join(directory, 'logs'))});
    app.disableHardwareAcceleration(); app.on('window-all-closed', () => {});
    protocol.registerSchemesAsPrivileged([{ scheme: 'shitie', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
    const bridge = require(${JSON.stringify(join(root, 'resources/bin/capture-bridge.node'))});
    const pixels = Buffer.alloc(160 * 800 * 4); let seed = 93723;
    for (let index = 0; index < pixels.length; index++) { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; pixels[index] = (seed >>> 0) % 256; }
    for (let index = 3; index < pixels.length; index += 4) pixels[index] = 255;
    let sequence = 1, top = 0, stopped = 0, closed = 0, copied = null, shown = 0, input = 0, scrolls = 0;
    class HiddenWindow extends BrowserWindow {
      constructor(options) { super({ ...options, webPreferences: { ...options.webPreferences, offscreen: true } }); }
      showInactive() { shown++; }
      focus() { throw new Error('测试禁止聚焦窗口'); }
    }
    globalThis.scrollTestNative = { async start(options) { assert.ok(options.excludedWindowIds.length === 2); },
      startInput(bounds) { assert.deepEqual(bounds, { x: 30, y: 30, width: 160, height: 240 }); },
      inputState() { return input; },
      scrollBy(distance) { assert.equal(distance, 30); scrolls++; top += 80; sequence++; },
      frame(after) { return sequence <= after ? null : { width: 160, height: 240, sequence, pixels: pixels.subarray(top * 160 * 4, (top + 240) * 160 * 4) }; }, stop() { stopped++; }
    };
    globalThis.scrollTestElectron = { app, BrowserWindow: HiddenWindow, nativeImage,
      dialog: { async showSaveDialog() { return { canceled: true }; } },
      globalShortcut: { isRegistered: () => true },
      screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1100, height: 800 } }) }
    };
    const { ScrollCaptureController } = require('./controller.cjs');
    const until = async check => { const end = Date.now() + 8000; while (!await check()) { if (Date.now() > end) throw new Error('隐藏窗口加载超时'); await new Promise(resolve => setTimeout(resolve, 15)); } };
    void app.whenReady().then(async () => {
      app.setActivationPolicy('accessory');
      const controller = new ScrollCaptureController({ store: { getSettings: () => ({ language: 'zh-CN', screenshotDirectory: '/unused', screenshotToHistory: true }) },
        monitor: { async outputScreenshot(bytes, width, height, copy, record) { assert.equal(copy, true); assert.equal(record, true); copied = nativeImage.createFromBuffer(bytes); assert.deepEqual(copied.getSize(), { width, height }); } },
        prepareWindow: bridge.prepareCaptureWindow, focusWindow: () => {}, onClose() { closed++; },
        loadPage: (window, hash) => window.loadFile(${JSON.stringify(join(root, 'out/renderer/index.html'))}, { hash })
      }, { x: 30, y: 30, width: 160, height: 240 });
      const sender = event => BrowserWindow.fromWebContents(event.sender);
      ipcMain.handle('scroll:state', event => controller.state(sender(event)));
      ipcMain.handle('scroll:ready', event => controller.ready(sender(event)));
      ipcMain.handle('scroll:finish', event => controller.finish(sender(event)));
      ipcMain.handle('scroll:output', (event, output, crop) => controller.output(sender(event), output, crop));
      ipcMain.handle('scroll:cancel', () => controller.close());
      protocol.handle('shitie', request => {
        const match = /^\\/([a-f0-9-]{36})\\.bmp$/.exec(new URL(request.url).pathname);
        const bytes = match === null ? null : controller.imageData(match[1]);
        return bytes === null ? new Response(null, { status: 404 }) : new Response(bytes, { headers: { 'Content-Type': 'image/bmp', 'Access-Control-Allow-Origin': '*' } });
      });
      await controller.start({ id: 1, bounds: { x: 0, y: 0, width: 1100, height: 800 }, workArea: { x: 0, y: 0, width: 1100, height: 800 } }, { width: 160, height: 240 }, []);
      const controls = controller.windows[1];
      assert.equal(shown, 2);
      assert.ok(controller.windows.every(window => !window.isVisible() && !window.isFocused()));
      await until(() => controller.state(controls).height === 320);
      assert.equal(scrolls, 1);
      input = 1;
      await new Promise(resolve => setTimeout(resolve, 600));
      assert.equal(scrolls, 1);
      assert.equal(controller.state(controls).phase, 'capturing');
      input = 2;
      await until(async () => await controls.webContents.executeJavaScript("Boolean(document.querySelector('.scroll-cropped-image img')?.naturalWidth && document.querySelector('.scroll-cropped-image img')?.complete)"));
      // 图片尺寸可先于解码就绪，等待解码后再验证 canvas 像素，避免读到透明占位。
      await controls.webContents.executeJavaScript("document.querySelector('.scroll-cropped-image img').decode()");
      assert.equal(stopped, 1);
      assert.equal(controls.isDestroyed(), false); assert.equal(controller.windows.length, 1);
      const result = await controls.webContents.executeJavaScript(\`
        (() => { const image = document.querySelector('.scroll-cropped-image img'); const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight; const context = canvas.getContext('2d'); context.drawImage(image, 0, 0); return { width: image.naturalWidth, height: image.naturalHeight, pixel: Array.from(context.getImageData(0, 0, 1, 1).data), color: getComputedStyle(document.querySelector('.scroll-panel')).color }; })()
      \`);
      assert.equal(result.width, 160); assert.equal(result.height, 320); assert.deepEqual(result.pixel, [pixels[2], pixels[1], pixels[0], 255]); assert.equal(result.color, 'rgb(68, 68, 68)');
      await controls.webContents.executeJavaScript("document.querySelector('footer button:last-child').click()");
      await until(() => !controller.state(controls).busy);
      assert.equal(controls.isDestroyed(), false);
      const imageUrl = controller.state(controls).imageUrl;
      await controller.output(controls, 'copy', { x: 2, y: 5, width: 100, height: 200 });
      assert.equal(closed, 1); assert.equal(BrowserWindow.getAllWindows().length, 0);
      assert.deepEqual([...copied.toBitmap().subarray(0, 4)], [...pixels.subarray((5 * 160 + 2) * 4, (5 * 160 + 2) * 4 + 4)]);
      assert.equal((await net.fetch(imageUrl)).status, 404);
      console.log('✓ 真实 Electron 隐藏控制条/穿透范围框、实际 Worker 拼接、自动滚动、选区点击停止与 Vue 完成预览、协议颜色和尺寸、裁剪复制、取消保存及关闭后资源释放通过；未读屏、未显示窗口或写入剪贴板。');
      app.exit(0);
    }).catch(error => { console.error(error.stack); app.exit(1); });
  `)
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const result = await run(join(bundle, 'Contents/MacOS/Electron'), [bootstrap], { env, timeout: 30_000 })
  process.stdout.write(result.stdout)
} catch (error) { if (error.stdout) process.stdout.write(error.stdout); if (error.stderr) process.stderr.write(error.stderr); throw error }
finally { await rm(directory, { recursive: true, force: true }) }
