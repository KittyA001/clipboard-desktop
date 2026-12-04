import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import ts from 'typescript'

// 使用隐藏 Electron 进程解码生成结果，不创建窗口或访问真实剪贴板。
const root = fileURLToPath(new URL('../', import.meta.url))
const run = promisify(execFile)
const directory = await mkdtemp(join(tmpdir(), 'shitie-image-output-'))
try {
  const bundle = join(directory, 'Image Output Tests.app')
  await run('ditto', ['--clone', join(root, 'node_modules/electron/dist/Electron.app'), bundle])
  await run('python3', ['-c', 'import plistlib,sys; p=sys.argv[1]; d=plistlib.load(open(p,"rb")); d.update(LSUIElement=True,CFBundleIdentifier="local.shitie.image-output-tests"); plistlib.dump(d,open(p,"wb"))', join(bundle, 'Contents/Info.plist')])
  await run('codesign', ['--force', '--deep', '--sign', '-', bundle])
  const modules = join(directory, 'electron/main')
  await mkdir(modules, { recursive: true })
  await mkdir(join(directory, 'shared'), { recursive: true })
  for (const file of ['electron/main/image-processing', 'shared/image-processing']) {
    const compiled = ts.transpileModule(await readFile(join(root, `${file}.ts`), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
    await writeFile(join(directory, `${file}.js`), compiled)
  }
  const bootstrap = join(directory, 'bootstrap.cjs')
  await writeFile(bootstrap, `
    const assert = require('node:assert/strict');
    const { readFile, writeFile } = require('node:fs/promises');
    const { join } = require('node:path');
    const { app, nativeImage, BrowserWindow } = require('electron');
    app.setPath('userData', ${JSON.stringify(join(directory, 'data'))});
    app.setPath('logs', ${JSON.stringify(join(directory, 'logs'))});
    void app.whenReady().then(async () => {
      app.setActivationPolicy('accessory');
      const { readProcessedImage } = require('./electron/main/image-processing.js');
      const { validateImageDimensions } = require('./shared/image-processing.js');
      const root = ${JSON.stringify(root)};
      for (const [name, format, size] of [['image-tools-resized.png', 'png', [320,200]], ['image-tools-result-zh-CN.jpg', 'jpeg', [160,90]]]) {
        const bytes = await readFile(join(root, 'artifacts', name));
        const result = readProcessedImage({data:new Uint8Array(bytes),format,name:'测试照片.'+(format==='png'?'png':'jpg')});
        assert.equal(result.bytes.compare(bytes), 0, '校验不修改真实编码字节');
        assert.deepEqual([result.width,result.height],size);
        assert.equal(result.name,'测试照片-processed.'+(format==='png'?'png':'jpg'));
        const target = join(${JSON.stringify(directory)},result.name);
        await writeFile(target,result.bytes);
        const decoded = nativeImage.createFromBuffer(await readFile(target));
        assert.deepEqual([decoded.getSize().width,decoded.getSize().height],size,'真实落盘后仍可解码并保留目标尺寸');
        const pixel = decoded.toBitmap();
        assert.equal(pixel[3],format==='png'?0:255,'PNG 透明度和 JPEG 不透明结果正确');
        assert.throws(()=>readProcessedImage({data:bytes,format:format==='png'?'jpeg':'png',name:'wrong.jpg'}),/图片处理结果无效/,'扩展名不能伪装真实图片编码');
        assert.throws(()=>readProcessedImage({data:bytes,format,name:'bad\\0.png'}),/图片处理结果无效/);
      }
      for (const value of [undefined,{}, {data:new Uint8Array(),format:'png',name:'empty.png'}, {data:new Uint8Array([1,2,3]),format:'png',name:'invalid.png'}, {data:'arbitrary',format:'png',name:'invalid.png'}]) assert.throws(()=>readProcessedImage(value),/图片处理结果无效/);
      for (const size of [[0,100],[-1,100],[1.5,100],[16385,1],[10000,10000],[NaN,1]]) assert.throws(()=>validateImageDimensions(...size),/图片宽高须为/);
      const bytes = await readFile(join(root,'artifacts/image-tools-resized.png'));
      assert.equal(readProcessedImage({data:bytes,format:'png',name:'../../测试.png'}).name,'测试-processed.png','建议文件名不包含来源路径');
      assert.equal(BrowserWindow.getAllWindows().length,0);
      console.log('✓ 隐藏 Electron 原生校验：PNG/JPEG 真正落盘和解码、像素尺寸、透明度、中文文件名、编码不一致及非法结果拒绝通过；未创建窗口或使用剪贴板');
      app.exit(0);
    }).catch(error=>{console.error(error.stack);app.exit(1)});
  `)
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const result = await run(join(bundle, 'Contents/MacOS/Electron'), [bootstrap], { env, timeout: 25_000 })
  process.stdout.write(result.stdout)
} catch (reason) {
  if (reason.stdout) process.stdout.write(reason.stdout)
  if (reason.stderr) process.stderr.write(reason.stderr)
  throw reason
} finally { await rm(directory, { recursive: true, force: true }) }
