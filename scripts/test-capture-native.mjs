import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

// 测试副本从启动时就是后台应用，全部原生窗口保持隐藏，不截图、不聚焦。
const root = fileURLToPath(new URL('../', import.meta.url))
const run = promisify(execFile)
if (process.platform !== 'darwin') {
  console.log('跳过 macOS 原生窗口测试')
  process.exit(0)
}
const directory = await mkdtemp(join(tmpdir(), 'shitie-native-window-'))
const bundle = join(directory, 'Shitie Native Window Test.app')
try {
  await run('ditto', ['--clone', join(root, 'node_modules/electron/dist/Electron.app'), bundle])
  await run('python3', ['-c', 'import plistlib,sys; p=sys.argv[1]; d=plistlib.load(open(p,"rb")); d.update(LSUIElement=True,CFBundleIdentifier="local.shitie.native-window-test",CFBundleDisplayName="Shitie Native Window Test"); plistlib.dump(d,open(p,"wb"))', join(bundle, 'Contents/Info.plist')])
  // 只为临时测试副本重签，正式应用继续使用既有固定证书。
  await run('codesign', ['--force', '--deep', '--sign', '-', bundle])
  const data = join(directory, 'data')
  await mkdir(data)
  const bootstrap = join(directory, 'bootstrap.cjs')
  // 仅在测试进程内发送工作区通知，检查原生回调与属性恢复，不切换真实应用。
  const fixtureSource = join(directory, 'permission-fixture.mm')
  const fixtureModule = join(directory, 'permission-fixture.node')
  await writeFile(fixtureSource, `
    #import <AppKit/AppKit.h>
    #include <node_api.h>
    #include <string.h>
    static napi_value behavior(napi_env env, napi_callback_info info) {
      napi_value handle, result, value; size_t count = 1, length; void *data, *pointer;
      napi_get_cb_info(env, info, &count, &handle, nullptr, nullptr);
      napi_get_buffer_info(env, handle, &data, &length); memcpy(&pointer, data, sizeof(pointer));
      NSWindow *window = [(__bridge NSView *)pointer window];
      napi_create_object(env, &result);
      napi_get_boolean(env, window.hidesOnDeactivate, &value); napi_set_named_property(env, result, "hides", value);
      napi_create_int32(env, (int)window.animationBehavior, &value); napi_set_named_property(env, result, "animation", value);
      napi_get_boolean(env, window.animationBehavior == NSWindowAnimationBehaviorNone, &value); napi_set_named_property(env, result, "noAnimation", value);
      return result;
    }
    static napi_value signal(napi_env env, napi_callback_info info) {
      [NSWorkspace.sharedWorkspace.notificationCenter postNotificationName:NSWorkspaceDidHideApplicationNotification
        object:NSWorkspace.sharedWorkspace userInfo:@{ NSWorkspaceApplicationKey: NSRunningApplication.currentApplication }];
      napi_value result; napi_get_undefined(env, &result); return result;
    }
    static napi_value initialize(napi_env env, napi_value exports) {
      napi_property_descriptor properties[] = {
        { "behavior", nullptr, behavior, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "signal", nullptr, signal, nullptr, nullptr, nullptr, napi_default, nullptr }
      };
      napi_define_properties(env, exports, 2, properties); return exports;
    }
    NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
  `)
  await run('xcrun', ['clang++', '-std=c++17', '-fobjc-arc', '-bundle', '-undefined', 'dynamic_lookup', '-DNAPI_VERSION=8',
    '-I', resolve(dirname(process.execPath), '../include/node'), '-framework', 'AppKit', fixtureSource, '-o', fixtureModule])
  await writeFile(bootstrap, `
    const assert = require('node:assert/strict');
    const { app, BrowserWindow } = require('electron');
    const bridge = require(${JSON.stringify(join(root, 'resources/bin/capture-bridge.node'))});
    const paste = require(${JSON.stringify(join(root, 'resources/bin/paste-bridge.node'))});
    const fixture = require(${JSON.stringify(fixtureModule)});
    app.setPath('userData', ${JSON.stringify(data)});
    app.setPath('logs', ${JSON.stringify(join(directory, 'logs'))});
    app.disableHardwareAcceleration();
    void app.whenReady().then(() => {
      app.setActivationPolicy('accessory');
      const options = { show: false, frame: false, width: 240, height: 160, skipTaskbar: true,
        webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false } };
      const panel = new BrowserWindow({ ...options, type: 'panel' });
      const ordinary = new BrowserWindow(options);
      try {
        assert.equal(panel.isVisible(), false);
        const settings = paste.systemSettingsWindowState(ordinary.getNativeWindowHandle());
        assert.equal(typeof settings.visible, 'boolean');
        assert.equal(typeof settings.managerOnActiveSpace, 'boolean');
        for (const value of [undefined, {}, Buffer.alloc(1), Buffer.alloc(8)]) assert.throws(() => paste.systemSettingsWindowState(value), /应用窗口/);
        const handle = ordinary.getNativeWindowHandle();
        paste.keepBelowSystemSettings(handle);
        const originalBehavior = fixture.behavior(handle);
        let notifications = 0;
        paste.observeSystemSettingsWindow(handle, () => { notifications++; paste.stopObservingSystemSettingsWindow(); });
        paste.keepBelowSystemSettings(handle);
        assert.equal(ordinary.isVisible(), false, '隐藏窗口不会因维护权限页下方层级而显示');
        assert.equal(fixture.behavior(handle).hides, false, '权限页期间原窗口不会随应用停用隐藏');
        assert.equal(fixture.behavior(handle).noAnimation, true, '权限页期间关闭窗口进出场动画');
        fixture.signal();
        assert.equal(notifications, 1, '原生事件同步进入真实 Node-API 回调，可在回调内部安全取消');
        assert.deepEqual(fixture.behavior(handle), originalBehavior, '取消后还原窗口属性');
        fixture.signal();
        assert.equal(notifications, 1, '取消后移除原生事件订阅');
        paste.observeSystemSettingsWindow(handle, () => { notifications += 10; });
        paste.observeSystemSettingsWindow(handle, () => { notifications++; });
        fixture.signal();
        assert.equal(notifications, 2, '重复观察只保留最新回调');
        paste.stopObservingSystemSettingsWindow();
        paste.stopObservingSystemSettingsWindow();
        assert.deepEqual(fixture.behavior(handle), originalBehavior);
        for (const value of [undefined, {}, Buffer.alloc(1), Buffer.alloc(8)]) assert.throws(() => paste.observeSystemSettingsWindow(value, () => {}), /应用窗口/);
        for (const value of [undefined, {}, Buffer.alloc(1), Buffer.alloc(8)]) assert.throws(() => paste.keepBelowSystemSettings(value), /应用窗口/);
        assert.throws(() => paste.observeSystemSettingsWindow(handle, null), /事件回调/);
        bridge.prepareCaptureWindow(panel.getNativeWindowHandle());
        bridge.prepareCaptureWindow(panel.getNativeWindowHandle());
        assert.equal(panel.isVisible(), false, '准备窗口不会显示界面');
        assert.equal(panel.isFocused(), false, '准备窗口不会取得键盘焦点');
        assert.throws(() => bridge.prepareCaptureWindow(ordinary.getNativeWindowHandle()), /非激活面板/);
        assert.throws(() => bridge.focusCaptureWindow(ordinary.getNativeWindowHandle()), /非激活面板/);
        for (const name of ['prepareCaptureWindow', 'focusCaptureWindow']) {
          for (const value of [undefined, {}, Buffer.alloc(1), Buffer.alloc(8)]) assert.throws(() => bridge[name](value), /截图窗口/);
        }
        assert.ok(BrowserWindow.getAllWindows().every(window => !window.isVisible() && !window.isFocused()));
        console.log('✓ 真实 Electron 隐藏面板准备、原生权限事件同步回调、回调内取消、重复订阅清理及窗口属性还原通过；未显示窗口或改变焦点');
        app.exit(0);
      } finally { panel.destroy(); ordinary.destroy(); }
    }).catch(error => { console.error(error.stack); app.exit(1); });
  `)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = await run(join(bundle, 'Contents/MacOS/Electron'), [bootstrap], { env, timeout: 25_000, maxBuffer: 1_000_000 })
  assert.match(result.stdout, /真实 Electron 隐藏面板准备/)
  process.stdout.write(result.stdout)
} catch (error) {
  if (error.stderr) process.stderr.write(error.stderr)
  throw error
} finally { await rm(directory, { recursive: true, force: true }) }
