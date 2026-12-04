import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 监听程序独立运行，自动粘贴模块加载在应用主进程内。
if (process.platform === 'darwin') {
  const root = fileURLToPath(new URL('../', import.meta.url))
  mkdirSync(`${root}resources/bin`, { recursive: true })
  const compile = (args) => {
    const result = spawnSync('xcrun', args, { stdio: 'inherit' })
    if (result.error) throw result.error
    if (result.status !== 0) process.exit(result.status ?? 1)
  }
  compile([
    'swiftc', '-target', 'arm64-apple-macos13.0', '-O', '-module-cache-path', '/private/tmp/shitie-swift-module-cache',
    join(root, 'native/clipboard-watcher.swift'), '-o', join(root, 'resources/bin/clipboard-watcher')
  ])
  // 基础模块保持 macOS 13 部署目标，不能随构建电脑版本抬高。
  // Node-API 使用稳定 ABI，直接使用本机 Node 头文件，无需下载 Electron 头文件。
  const includeDirectory = [
    resolve(dirname(process.execPath), '../include/node'),
    '/opt/homebrew/include/node', '/usr/local/include/node'
  ].find((candidate) => existsSync(join(candidate, 'node_api.h')))
  if (!includeDirectory) throw new Error('未找到 Node-API 头文件，请使用完整安装的 Node.js 构建。')
  compile([
    'clang++', '-mmacosx-version-min=13.0', '-std=c++17', '-O2', '-fobjc-arc', '-bundle', '-undefined', 'dynamic_lookup',
    '-DNAPI_VERSION=8', '-I', includeDirectory, '-framework', 'AppKit', '-framework', 'ApplicationServices',
    join(root, 'native/paste-bridge.mm'), '-o', join(root, 'resources/bin/paste-bridge.node')
  ])
  compile([
    'clang++', '-mmacosx-version-min=13.0', '-std=c++17', '-O2', '-fobjc-arc', '-bundle', '-undefined', 'dynamic_lookup',
    '-DNAPI_VERSION=8', '-I', includeDirectory, '-framework', 'AppKit',
    join(root, 'native/clipboard-bridge.mm'), '-o', join(root, 'resources/bin/clipboard-bridge.node')
  ])
  // 使用系统可见窗口列表提供自动框选，不申请额外辅助功能权限。
  compile([
    'clang++', '-mmacosx-version-min=13.0', '-std=c++17', '-O2', '-fobjc-arc', '-bundle', '-undefined', 'dynamic_lookup',
    '-DNAPI_VERSION=8', '-I', includeDirectory, '-framework', 'AppKit', '-framework', 'CoreGraphics',
    join(root, 'native/capture-bridge.mm'), '-o', join(root, 'resources/bin/capture-bridge.node')
  ])
  // 数字识别使用系统 Vision，只在点击合计时加载，保持截图启动路径轻量。
  const sdk = spawnSync('xcrun', ['--show-sdk-path'], { encoding: 'utf8' })
  if (sdk.status !== 0) throw new Error('未找到 macOS SDK。')
  // 长截图按需加载 ScreenCaptureKit，仅采集画面，保持 macOS 13 部署目标。
  compile([
    'clang++', '-mmacosx-version-min=13.0', '-std=c++17', '-O2', '-fobjc-arc', '-bundle', '-undefined', 'dynamic_lookup',
    '-isystem', join(sdk.stdout.trim(), 'usr/include/c++/v1'),
    '-DNAPI_VERSION=8', '-I', includeDirectory, '-framework', 'AppKit', '-framework', 'ScreenCaptureKit', '-framework', 'CoreGraphics', '-framework', 'CoreMedia', '-framework', 'CoreVideo',
    join(root, 'native/scroll-capture.mm'), '-o', join(root, 'resources/bin/scroll-capture.node')
  ])
  compile([
    'clang++', '-mmacosx-version-min=13.0', '-std=c++17', '-O2', '-fobjc-arc', '-bundle', '-undefined', 'dynamic_lookup',
    '-isystem', join(sdk.stdout.trim(), 'usr/include/c++/v1'),
    '-DNAPI_VERSION=8', '-I', includeDirectory, '-framework', 'Foundation', '-framework', 'Vision', '-framework', 'ImageIO',
    join(root, 'native/capture-ocr.mm'), '-o', join(root, 'resources/bin/capture-ocr.node')
  ])
  // 系统翻译需要 macOS 15 的 SwiftUI 会话，延迟加载以保留旧系统的剪贴板与截图功能。
  compile([
    'swiftc', '-swift-version', '5', '-O', '-parse-as-library', '-emit-library', '-target', 'arm64-apple-macos15.0',
    '-module-cache-path', '/private/tmp/shitie-swift-module-cache', '-module-name', 'ShitieTranslation',
    '-Xlinker', '-install_name', '-Xlinker', '@loader_path/translation-service.dylib',
    join(root, 'native/translation-model.swift'), join(root, 'native/translation-window.swift'), join(root, 'native/translation-scroll.swift'), join(root, 'native/translation-selection.swift'), join(root, 'native/translation-shortcut.swift'), join(root, 'native/translation-services.swift'), join(root, 'native/translation-service.swift'),
    '-o', join(root, 'resources/bin/translation-service.dylib')
  ])
  compile([
    'clang++', '-mmacosx-version-min=13.0', '-std=c++17', '-O2', '-fobjc-arc', '-bundle', '-undefined', 'dynamic_lookup',
    '-DNAPI_VERSION=8', '-I', includeDirectory, '-framework', 'AppKit',
    '-isystem', join(sdk.stdout.trim(), 'usr/include/c++/v1'),
    join(root, 'native/translation-bridge.mm'), '-o', join(root, 'resources/bin/translation-bridge.node')
  ])
  // 清理旧版粘贴子程序，防止被误打包或继续调用。
  rmSync(join(root, 'resources/bin/paste-bridge'), { force: true })
}
