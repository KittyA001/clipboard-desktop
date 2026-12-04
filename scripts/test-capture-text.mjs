import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { compileScript, parse } from 'vue/compiler-sfc'

// 在 Node 中运行真实 Vue 响应式和编辑脚本，不启动窗口、不读取真实屏幕或剪贴板。
const root = fileURLToPath(new URL('../', import.meta.url))
const directory = await mkdtemp(join(tmpdir(), 'shitie-capture-text-'))
const canvases = []
const exports = []
// 记录系统文字输入状态，覆盖 DOM 焦点切换与草稿提交的配合。
const textInputStates = []
class FakeElement {
  dataset = {}
  captured = null
  focus() { this.focused = true }
  setSelectionRange(start, end) { this.range = [start, end] }
  setPointerCapture(id) { this.captured = id }
  hasPointerCapture(id) { return this.captured === id }
  releasePointerCapture() { this.captured = null }
}
class FakeTextarea extends FakeElement {}
class FakeInput extends FakeElement {}
class FakeSelect extends FakeElement {}
class FakeButton extends FakeElement {}
class FakeContext {
  font = '10px sans-serif'
  painted = []
  rotations = []
  states = []
  save() { this.states.push({ font: this.font, fillStyle: this.fillStyle, strokeStyle: this.strokeStyle }) }
  restore() { Object.assign(this, this.states.pop()) }
  measureText(value) {
    const size = Number(this.font.match(/([\d.]+)px/)[1])
    return { width: [...value].length * size * 0.6, fontBoundingBoxAscent: size * 0.8, fontBoundingBoxDescent: size * 0.2 }
  }
  fillText(text, x, y) { this.painted.push({ text, x, y, font: this.font, color: this.fillStyle }) }
  rotate(radians) { this.rotations.push(radians) }
  getImageData() { return { data: new Uint8ClampedArray([10, 20, 30, 255]) } }
}
for (const method of ['beginPath', 'rect', 'clip', 'clearRect', 'setTransform', 'scale', 'translate', 'drawImage', 'strokeRect', 'moveTo', 'lineTo', 'stroke', 'fillRect', 'ellipse']) FakeContext.prototype[method] = function () {}
class FakeCanvas extends FakeElement {
  width = 0
  height = 0
  context = new FakeContext()
  constructor() { super(); canvases.push(this) }
  getContext() { return this.context }
  toDataURL() { return 'data:image/png;base64,dGVzdA==' }
}
globalThis.document = { createElement: tag => tag === 'canvas' ? new FakeCanvas() : new FakeElement() }
globalThis.window = { clipboardApi: { claimCapture: async () => {}, setCaptureTextInput: async active => { textInputStates.push(active) }, finishCapture: async (...args) => exports.push(args) } }
globalThis.Image = class { src = ''; decode() { return Promise.resolve() } }
globalThis.HTMLTextAreaElement = FakeTextarea
globalThis.HTMLInputElement = FakeInput
globalThis.HTMLSelectElement = FakeSelect
globalThis.HTMLButtonElement = FakeButton
globalThis.innerWidth = 960
globalThis.innerHeight = 640
globalThis.devicePixelRatio = 2
globalThis.requestAnimationFrame = () => 1
globalThis.cancelAnimationFrame = () => {}

try {
  const source = await readFile(join(root, 'src/components/CaptureEditor.vue'), 'utf8')
  const { descriptor } = parse(source)
  const script = compileScript(descriptor, { id: 'background-capture-text' })
  const bundle = await build({
    stdin: { contents: script.content, loader: 'ts', resolveDir: join(root, 'src/components') },
    bundle: true, platform: 'node', format: 'esm', write: false, charset: 'utf8',
    define: { __VUE_OPTIONS_API__: 'false', __VUE_PROD_DEVTOOLS__: 'false', __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false', 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'background-vue', setup(plugin) {
      plugin.onResolve({ filter: /^vue$/ }, () => ({ path: 'vue', namespace: 'background-vue' }))
      plugin.onLoad({ filter: /.*/, namespace: 'background-vue' }, () => ({ resolveDir: root, contents: `export {ref,computed,reactive,watch,nextTick} from ${JSON.stringify(join(root, 'node_modules/vue/dist/vue.runtime.esm-bundler.js'))}; export const defineComponent=value=>value; export const onMounted=()=>{}; export const onBeforeUnmount=()=>{};` }))
      plugin.onResolve({ filter: /\.vue$/ }, () => ({ path: 'icon', namespace: 'background-icon' }))
      plugin.onLoad({ filter: /.*/, namespace: 'background-icon' }, () => ({ contents: 'export default {}' }))
    } }]
  })
  const modulePath = join(directory, 'capture-text.mjs')
  await writeFile(modulePath, bundle.outputFiles[0].text)
  const component = await import(pathToFileURL(modulePath).href)
  const editor = component.default.setup({}, { expose() {} })
  const tick = async () => { await new Promise(resolve => setImmediate(resolve)) }
  editor.surface.value = new FakeElement()
  editor.layer.value = new FakeCanvas()
  editor.textInput.value = new FakeTextarea()
  editor.session.value = { language: 'zh-CN', width: 1920, height: 1280, displayWidth: 960, displayHeight: 640, cursor: { x: 0, y: 0 }, windows: [] }
  editor.selection.value = { x: 100, y: 80, width: 400, height: 300 }
  editor.ready.value = true
  const event = (x, y, type = 'pointerdown') => ({ button: 0, pointerId: 1, clientX: x, clientY: y, type, target: new FakeElement(), preventDefault() {} })

  editor.setTool('text')
  editor.onPointerDown(event(160, 120))
  await tick()
  assert.deepEqual(editor.textDraft.value.points[0], { x: 160, y: 120 }, '点击原位显示文字光标')
  assert.equal(editor.textInput.value.focused, true)
  assert.deepEqual(textInputStates, [true], '创建标注时启用系统输入焦点，不依赖浏览器是否重复派发 focusin')
  editor.onTextInputFocus({ target: editor.textInput.value })
  editor.onTextInputBlur({ relatedTarget: new FakeTextarea() })
  editor.onTextInputFocus({ target: new FakeTextarea() })
  assert.deepEqual(textInputStates, [true], '标注、提取文字和表格输入框之间切换不重复激活窗口')
  editor.onTextInputBlur({ relatedTarget: new FakeButton() })
  editor.onTextInputFocus({ target: editor.textInput.value })
  assert.deepEqual(textInputStates, [true, false, true], '转向工具按钮时退出系统输入状态，返回输入框后重新启用')
  const id = editor.textDraft.value.id
  editor.textDraft.value.text = '中文输入\nHello'
  editor.changeTextStyle({ fontFamily: 'Arial, sans-serif', fontSize: 32, bold: true, italic: true, underline: true })
  editor.color.value = '#123456'
  const style = editor.textObjectStyle(editor.textDraft.value)
  assert.equal(style.left, '60px')
  assert.equal(style.top, '40px')
  assert.equal(style.fontWeight, 700)
  assert.equal(style.fontStyle, 'italic')
  assert.equal(style.textDecoration, 'underline')
  assert.equal(style.color, '#123456')
  editor.finishText()
  assert.equal(textInputStates.at(-1), false, '提交草稿后恢复截图层级，即使移除 textarea 时没有 focusout')
  assert.equal(editor.annotations.value.length, 1)
  assert.equal(editor.annotations.value[0].text, '中文输入\nHello')
  assert.equal(editor.annotations.value[0].textStyle.fontSize, 32)
  const originalHistory = editor.historyIndex.value
  editor.editText(editor.annotations.value[0])
  editor.finishText()
  await tick()
  assert.equal(textInputStates.at(-1), false, '已提交的草稿不会被延后的聚焦回调重新激活')
  assert.equal(editor.historyIndex.value, originalHistory, '未修改文字不产生无效撤销记录')

  editor.onTextPointerDown(event(165, 125), editor.annotations.value[0])
  editor.onPointerUp(event(165, 125, 'pointerup'))
  assert.equal(editor.textDraft.value.id, id, '单击已有文字进入原对象编辑')
  editor.textDraft.value.text = '编辑后的文字'
  editor.finishText()
  assert.equal(editor.annotations.value.length, 1, '编辑替换原文字，不生成重叠副本')
  editor.undo()
  assert.equal(editor.annotations.value[0].text, '中文输入\nHello')
  editor.redo()
  assert.equal(editor.annotations.value[0].text, '编辑后的文字')

  editor.onTextPointerDown(event(165, 125), editor.annotations.value[0])
  editor.onPointerMove(event(215, 165, 'pointermove'))
  assert.deepEqual(editor.annotations.value[0].points[0], { x: 160, y: 120 }, '拖动期间不修改历史快照')
  assert.deepEqual(editor.movingText.value.points[0], { x: 210, y: 160 })
  editor.onPointerUp(event(215, 165, 'pointerup'))
  assert.deepEqual(editor.annotations.value[0].points[0], { x: 210, y: 160 })
  editor.undo()
  assert.deepEqual(editor.annotations.value[0].points[0], { x: 160, y: 120 })
  editor.redo()
  assert.deepEqual(editor.annotations.value[0].points[0], { x: 210, y: 160 })
  editor.onTextPointerDown(event(215, 165), editor.annotations.value[0])
  editor.onPointerMove(event(240, 180, 'pointermove'))
  editor.onPointerUp(event(0, 0, 'pointercancel'))
  assert.deepEqual(editor.annotations.value[0].points[0], { x: 210, y: 160 }, '取消拖动保留原位')

  editor.changeTextStyle({ fontSize: 40 })
  editor.color.value = '#abcdef'
  await tick()
  assert.equal(editor.annotations.value[0].color, '#abcdef')
  editor.undo()
  await tick()
  assert.equal(editor.color.value, '#123456', '撤销后同步文字颜色工具栏')
  editor.redo()
  await tick()
  assert.equal(editor.color.value, '#abcdef')
  assert.equal(editor.textStyle.value.fontSize, 40)
  editor.changeTextStyle({ fontSize: 0 })
  assert.equal(editor.textStyle.value.fontSize, 40)
  editor.changeTextStyle({ fontSize: NaN })
  assert.equal(editor.textStyle.value.fontSize, 40)

  const key = (key, target = editor.surface.value, extra = {}) => ({ key, target, isComposing: false, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, preventDefault() {}, ...extra })
  editor.editText(editor.annotations.value[0])
  editor.changeTextStyle({ fontSize: 88 })
  editor.color.value = '#111111'
  editor.onKeydown(key('Escape', editor.textInput.value))
  assert.equal(editor.textDraft.value, null)
  assert.equal(editor.textStyle.value.fontSize, 40, '取消编辑恢复原文字属性')
  assert.equal(editor.color.value, '#abcdef')
  editor.onKeydown(key('ArrowRight'))
  assert.deepEqual(editor.annotations.value[0].points[0], { x: 210.5, y: 160 }, 'Retina 微调文字移动一个实际像素')
  assert.deepEqual(editor.selection.value, { x: 100, y: 80, width: 400, height: 300 }, '微调文字不移动截图选区')
  editor.editText(editor.annotations.value[0])
  editor.textDraft.value.text = '中文输入法'
  editor.onKeydown(key('Enter', editor.textInput.value, { isComposing: true, metaKey: true }))
  assert.ok(editor.textDraft.value !== null, '输入法确认候选词不能结束编辑或截屏')
  editor.onKeydown(key('Enter', editor.textInput.value, { metaKey: true }))
  assert.equal(editor.textDraft.value, null)
  assert.equal(editor.annotations.value[0].text, '中文输入法')

  editor.editText(editor.annotations.value[0])
  editor.textDraft.value.text = ''
  editor.finishText()
  assert.equal(editor.annotations.value.length, 0, '清空文字可删除对象')
  editor.undo()
  assert.equal(editor.annotations.value.length, 1)
  editor.setTool('rectangle')
  assert.equal(editor.textObjectStyle(editor.annotations.value[0]).pointerEvents, 'none', '绘图工具可以在文字上继续标注')
  editor.setTool('text')
  editor.onPointerDown(event(180, 220))
  editor.finishText()
  assert.equal(editor.annotations.value.length, 1, '空白点击不会创建空文字记录')

  // 三角控制点复用同一个缩放入口；拖动只预览，松开后形成一条历史记录。
  editor.editText(editor.annotations.value[0])
  editor.textDraft.value.text = '缩放文字'
  editor.finishText()
  const original = structuredClone(JSON.parse(JSON.stringify(editor.annotations.value[0])))
  const rect = editor.textObjectStyle(original, false)
  const left = parseFloat(rect.left), top = parseFloat(rect.top), width = parseFloat(rect.width), height = parseFloat(rect.height)
  let historyBeforeTransform = editor.historyIndex.value
  editor.onTextTransformDown(event(left + width, top + height), original, 'se')
  editor.onPointerMove(event(left + width * 2, top + height * 2, 'pointermove'))
  assert.deepEqual(JSON.parse(JSON.stringify(editor.annotations.value[0])), original, '缩放预览不修改历史对象')
  assert.equal(editor.movingText.value.textStyle.fontSize, 80)
  assert.equal(editor.textStyle.value.fontSize, 80, '工具栏实时显示缩放后的字号')
  editor.onPointerUp(event(left + width * 2, top + height * 2, 'pointerup'))
  assert.equal(editor.historyIndex.value, historyBeforeTransform + 1)
  assert.equal(editor.annotations.value[0].textStyle.fontSize, 80)
  editor.undo()
  assert.equal(editor.annotations.value[0].textStyle.fontSize, 40)
  editor.redo()
  assert.equal(editor.annotations.value[0].textStyle.fontSize, 80)

  // 在缩放之后旋转文字，确认操作框、输入框和导出使用同一角度。
  const enlarged = editor.annotations.value[0]
  const enlargedBox = editor.textObjectStyle(enlarged, false)
  const center = { x: parseFloat(enlargedBox.left) + parseFloat(enlargedBox.width) / 2, y: parseFloat(enlargedBox.top) + parseFloat(enlargedBox.height) / 2 }
  historyBeforeTransform = editor.historyIndex.value
  editor.onTextTransformDown(event(center.x, center.y - 60), enlarged, 'rotate')
  editor.onPointerMove(event(center.x + 60, center.y, 'pointermove'))
  assert.equal(editor.movingText.value.rotation, 90)
  assert.equal(editor.annotations.value[0].rotation, 0)
  editor.onPointerUp(event(center.x + 60, center.y, 'pointerup'))
  assert.equal(editor.historyIndex.value, historyBeforeTransform + 1)
  assert.equal(editor.annotations.value[0].rotation, 90)
  assert.equal(editor.textObjectStyle(editor.annotations.value[0]).transform, 'rotate(90deg)')
  editor.undo()
  assert.equal(editor.annotations.value[0].rotation, 0)
  editor.redo()
  assert.equal(editor.annotations.value[0].rotation, 90)

  // 取消缩放、Esc 和捕获丢失都回到原对象；控制按钮不会被选区裁剪。
  for (const cancellation of ['pointercancel', 'Escape', 'lostpointercapture']) {
    historyBeforeTransform = editor.historyIndex.value
    editor.onTextTransformDown(event(center.x, center.y), editor.annotations.value[0], 'nw')
    editor.onPointerMove(event(center.x - 40, center.y - 30, 'pointermove'))
    if (cancellation === 'Escape') editor.onKeydown(key('Escape'))
    else if (cancellation === 'lostpointercapture') editor.onTextCaptureLost({ pointerId: 1 })
    else editor.onPointerUp(event(0, 0, 'pointercancel'))
    assert.equal(editor.historyIndex.value, historyBeforeTransform)
    assert.equal(editor.movingText.value, null)
    assert.equal(editor.textStyle.value.fontSize, 80)
  }
  const outside = { ...editor.annotations.value[0], points: [{ x: -20, y: -20 }] }
  for (const handle of ['nw', 'sw', 'se', 'ne', 'rotate']) {
    const control = editor.textControlPointStyle(outside, handle)
    assert.ok(parseFloat(control.left) >= 12 && parseFloat(control.left) <= 948)
    assert.ok(parseFloat(control.top) >= 12 && parseFloat(control.top) <= 628)
  }
  editor.editText(editor.annotations.value[0])
  editor.textDraft.value.text = '删除前最后输入的文字'
  editor.deleteSelectedText()
  assert.equal(editor.annotations.value.length, 0, '删除按钮在文字输入中也能删除整个对象')
  assert.equal(editor.textDraft.value, null)
  assert.equal(editor.selectedText.value, null)
  editor.undo()
  assert.equal(editor.annotations.value[0].rotation, 90, '删除可撤销并恢复角度和字号')
  assert.equal(editor.annotations.value[0].text, '删除前最后输入的文字', '撤销删除保留尚未结束输入的内容')

  editor.editText(editor.annotations.value[0])
  editor.textDraft.value.text = '导出文字\n第二行'
  await editor.finish('copy')
  assert.equal(exports.length, 1)
  assert.equal(exports[0][1], 'copy')
  assert.deepEqual(exports[0][2], { x: 100, y: 80, width: 400, height: 300 })
  const output = canvases.at(-1)
  assert.equal(output.width, 800)
  assert.equal(output.height, 600)
  assert.deepEqual(output.context.painted.map(value => value.text), ['导出文字', '第二行'])
  assert.ok(output.context.painted.every(value => value.font === 'italic 700 80px Arial, sans-serif' && value.color === '#abcdef'))
  assert.deepEqual(output.context.rotations, [Math.PI / 2], '导出保留最终文字旋转角度')
  assert.equal(editor.annotations.value.length, 1)
  console.log('✓ 原位输入、中文输入法、文字编辑移动、缩放旋转及取消、删除、属性、撤销重做、边缘控制点与旋转多行导出通过后台验证')
} finally {
  await rm(directory, { recursive: true, force: true })
  for (const key of ['document', 'window', 'Image', 'HTMLTextAreaElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLButtonElement', 'innerWidth', 'innerHeight', 'devicePixelRatio', 'requestAnimationFrame', 'cancelAnimationFrame']) delete globalThis[key]
}
