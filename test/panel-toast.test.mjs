// panel-toast.test.mjs — 导入落点 Toast 的契约：
//   1. 归组信息（workspace / workspaceCreated / ungrouped）→ 一句「落到哪了」的文案，
//      没有落点信息时返回空串（不弹噪音）；
//   2. ToastHost 注册进官方 shell.overlay（与宿主自己的 toast 同一个槽）；
//   3. 官方 Toast 是 require 来的（@deepseek-ai/dsh-client-ui-primitives），**必须包在
//      try/catch 里并有自绘兜底**——插件支持 dsh ≥ 0.1.5-rc.1，旧宿主没有该包时不能把
//      面板整个拖垮（见 docs/architecture.md D17）。
//
// 为什么第 1 条直接取源码求值而不是断源码文本：文案是纯函数（只依赖 t），把它从
// bundle 里切出来跑，测的是真正会执行的那份逻辑；面板没有 DOM 测试环境，其余三条
// 只能读源码（沿用 panel-layout.test.mjs 的做法）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// core.autocrlf=true 的 Windows 检出会把 bundle 变成 CRLF；按 LF 切函数前先归一
const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

/** 取出 bundle 里 4 空格基准缩进的顶层函数源码（函数体到同样缩进的收尾 `}`）。 */
function topLevelFunction(name) {
  const start = source.indexOf('function ' + name + '(')
  assert.notEqual(start, -1, 'lib/client.js 缺少函数 ' + name)
  const end = source.indexOf('\n    }\n', start)
  assert.notEqual(end, -1, name + ' 没有可识别的收尾')
  return source.slice(start, end + '\n    }'.length)
}

// 字典替身：只需 {name} 插值，与 i18n.js 的 fill 同语义
const t = (key, vars) => {
  const dict = {
    'toast.landed': '导入完成 → {where}',
    'toast.newWorkspace': '（本次新建该工作区）',
    'toast.ungrouped': '；另有 {n} 个未归组（侧栏「未分组」）',
    'toast.written': '已写入 {where}',
    'result.separator': '，',
  }
  const raw = dict[key]
  assert.ok(raw !== undefined, '缺少字典键 ' + key)
  return String(raw).replace(/\{(\w+)\}/g, (_, k) => String(vars && vars[k] !== undefined ? vars[k] : ''))
}

const landingToast = new Function('t', topLevelFunction('landingToast') + '\nreturn landingToast;')(t)

test('落点文案：单一工作区 + 本次新建 + 未归组计数', () => {
  const line = landingToast([
    { status: 'imported', workspace: 'C:\\x\\dsh-chat-import-workspace', workspaceMode: 'dedicated', workspaceCreated: true },
  ], t)
  assert.equal(line, '导入完成 → C:\\x\\dsh-chat-import-workspace（本次新建该工作区）')
})

test('落点文案：多个落点去重、最多列两个并省略', () => {
  const line = landingToast([
    { workspace: 'D:\\a' },
    { workspace: 'D:\\b' },
    { workspace: 'D:\\a' },
    { workspace: 'D:\\c' },
  ], t)
  assert.equal(line, '导入完成 → D:\\a，D:\\b …')
})

test('落点文案：未归组会在同一句里点名', () => {
  const line = landingToast([
    { workspace: 'D:\\a' },
    { status: 'imported', ungrouped: 2, ungroupedReason: 'cwd-is-home' },
  ], t)
  assert.equal(line, '导入完成 → D:\\a；另有 2 个未归组（侧栏「未分组」）')
})

test('落点文案：转投（非 DSH 目标）落点是写出的文件', () => {
  const line = landingToast([
    { status: 'imported', transferred: 1, files: [{ filePath: 'C:\\out\\sess.jsonl' }] },
  ], t)
  assert.equal(line, '已写入 C:\\out\\sess.jsonl')
})

test('落点文案：无落点信息（全部幂等跳过 / 失败）时不弹提示', () => {
  assert.equal(landingToast([], t), '')
  assert.equal(landingToast([{ status: 'already-imported' }], t), '')
  assert.equal(landingToast([{ status: 'failed', error: 'boom' }], t), '')
})

test('ToastHost 注册进官方 shell.overlay（与宿主自己的 toast 同一个槽）', () => {
  assert.match(source, /ctx\.slots\.inject\("shell\.overlay"/, 'ToastHost 必须经 slots.inject 挂到 shell.overlay')
  assert.match(source, /id: "chat-import\.landing-toast"/, 'overlay 条目要带自己的 id')
  assert.match(source, /locale: LOCALE_NS/, 'overlay 条目要声明字典命名空间（文案随语言切换）')
})

test('官方 Toast 是 require 来的，且缺包时退回自绘横幅', () => {
  assert.match(source, /require\("@deepseek-ai\/dsh-client-ui-primitives"\)/, '应复用官方 primitives 的 Toast')
  const tryAt = source.indexOf('require("@deepseek-ai/dsh-client-ui-primitives")')
  const guardAt = source.lastIndexOf('try {', tryAt)
  assert.notEqual(guardAt, -1, 'require 必须包在 try 里（旧宿主没有该包）')
  assert.match(source, /catch \{\s*\n\s*\/\/[^\n]*\n\s*HostToast = null;/, 'catch 要落到 HostToast = null')
  assert.match(source, /function FallbackToast\(/, '必须有无 primitives 时的自绘横幅')
  assert.match(source, /\bh\(FallbackToast/, 'HostToast 缺席时渲染自绘横幅')
})

test('Toast 生命周期：显式给 holdMs，且新提示用 key 重开一条', () => {
  assert.match(source, /const TOAST_HOLD_MS = \d+;/, 'holdMs 必须是常量而非 undefined（否则官方 Toast 不会自动消失）')
  assert.match(source, /const TOAST_ACTION_HOLD_MS = \d+;/, '带动作的提示要有自己的（更长的）holdMs')
  assert.match(source, /holdMs = actions\.length > 0 \? TOAST_ACTION_HOLD_MS : TOAST_HOLD_MS/, '按是否有动作选 holdMs')
  assert.match(source, /holdMs,/, '要把 holdMs 传给官方 Toast')
  assert.match(source, /key: toast\.seq/, '用递增 seq 当 key，连续导入才会重开横幅')
  assert.match(source, /onDone: \(\) => setToast\(null\)/, '官方 Toast 结束后要清掉本地状态')
})

test('面板内自绘黄条已并入官方 Toast（动作按钮 = 原来的「忽略警告」）', () => {
  // 面板里不再有底部浮层：状态、JSX、样式三处都不该再出现
  assert.doesNotMatch(source, /skippedToast/, 'DiscoveryPanel 不应再有 skippedToast 状态')
  assert.doesNotMatch(source, /style\.toast\b/, '面板里不应再画自绘 toast')
  assert.doesNotMatch(source, /toastText:|toastAction:/, 'styles.js 里不应再留旧浮层样式')
  // 跳过提示与动作走同一条官方 Toast（动作透传给官方组件）
  assert.match(source, /const skipLine = skipped\.length > 0 \? t\("toast\.skipped"/, '跳过条数要进 Toast 文案')
  assert.match(source, /label: t\("toast\.ignore"\), onClick: \(\) => doImport\(skipped, \{ force: true(?:, fromToast: true)? \}\)/, '动作 = 用 force 重导这批会话')
  assert.match(source, /\.\.\.\(actions\.length > 0 \? \{ actions \} : \{\}\)/, '有动作时把 actions 透传给官方 Toast')
})

test('导入成功路径把落点提示推给 Toast（面板不在眼前时也能看到）', () => {
  assert.match(source, /showAppToast\(toastText, toastActions\.length > 0 \? toastActions : null\)/, '导入结果处理里要调用落点提示并带动作')
})

test('被忽略墓碑挡下时给动作出口（Toast 的「仍然导入」= force 越权重试）', () => {
  // 结果行与 Toast 都要点名「被忽略」，并说明永久解除走 /unignore
  assert.match(source, /const ignoredLine = ignored\.length > 0\s*\n\s*\? t\("toast\.ignored"/, '被忽略的条数要进 Toast 文案')
  assert.match(source, /label: t\("toast\.forceImport"\), onClick: \(\) => doImport\(ignored, \{ force: true(?:, fromToast: true)? \}\)/, '动作 = 用 force 越权重导这批会话')
  assert.match(source, /const ignored = force \? \[\] : ignoredItems\(data\.results, items\)/, 'force 轮本身不再提示（否则点了按钮又弹一条）')
})


test('批量导入走后台 job：async:true 创建 + 轮询 progress，单次轮询失败不误判导入失败', () => {
  // 331 个会话的同步长 POST 在宿主桥超时后假报错、服务端却继续跑完（真实事故）。
  // 这里钉住修复形状：短 POST 建 job → 轮询 → 只有 job.done 才收尾。
  assert.match(source, /async: true,/, '创建导入请求必须带 async:true 走后台 job')
  assert.match(source, /postJson\("\/api-import\/import\/progress", \{ jobId \}\)/, '轮询短请求拿进度')
  assert.match(source, /if \(kind === "disconnected"\)/, '连续轮询失败只进 disconnected 分支')
  assert.match(source, /kind === "disconnected"[\s\S]{0,300}保留 localStorage/, 'disconnected 明确保留恢复信息，不进终态清理')
  assert.match(source, /error\.import\.pending/, '轮询失败用「可能仍在后台」文案，不再一口咬定失败')
  assert.match(source, /if \(kind === "running"\)/, '未完成就继续轮询')
  assert.match(source, /if \(d\.error\) return "failed"/, '只有 job 自己报 error 才是真失败')
})

test('面板重开接上未完成的后台导入：jobId+items 持久化 + 挂载时续轮询', () => {
  // 上次导入没跑完就关掉/切走面板：回来时应按持久化的 jobId 续上，而不是一片空白。
  assert.match(source, /const IMPORT_JOB_KEY = "chat-import\.activeImportJob"/, '持久化键')
  assert.match(source, /saveImportJob\(jobId, items, opts\)/, '创建 job 后记住 jobId + 会话清单 + 选项')
  assert.match(source, /const saved = loadImportJob\(\)/, '挂载时读回未完成的 job')
  assert.match(source, /pollImportJob\(saved\.jobId, 0, saved\.items, \{ \.\.\.saved\.opts, reconnect: true, signal: controller\.signal \}/, '重连用存下的 items/opts/信号续轮询')
  // 重连的 items/opts 还原后走完整 finishImport：Toast 的「仍然导入」force 动作可重建
  assert.match(source, /finishImport\(d\.output, items, \{ \.\.\.options, keepSelection: !!options\.reconnect \}\)/, '重连完成走完整收尾（含 force 动作），但保留当前选择')
  assert.match(source, /if \(!keepSelection\) setSelected\(new Map\(\)\)/, '重连不清用户当前选择')
  assert.match(source, /clearImportJob\(\)/, '完成/失败后清掉持久化键')
})

test('导入 job 持久化：save/load 往返、旧格式兼容、坏数据丢弃', () => {
  // 从 bundle 切出常量 + 三个函数，注入假 localStorage 直接跑真逻辑
  const start = source.indexOf('const IMPORT_JOB_KEY = "chat-import.activeImportJob";')
  assert.notEqual(start, -1, '缺少 IMPORT_JOB_KEY')
  const clearAt = source.indexOf('function clearImportJob(', start)
  const end = source.indexOf('\n    }', clearAt) + '\n    }'.length
  const code = source.slice(start, end)
  const store = new Map()
  const fakeWindow = {
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
  }
  const fns = new Function('window', code + '\nreturn { saveImportJob, loadImportJob, clearImportJob };')(fakeWindow)

  const items = [{ source: 'claude-code', sourcePath: '/p/a', sessionId: 's1' }]
  const opts = { force: true, archiveSources: false, workspace: { id: 'w1', name: 'Proj', path: '/ignored' } }
  fns.saveImportJob('import-7-abc', items, opts)
  const loaded = fns.loadImportJob()
  assert.equal(loaded.jobId, 'import-7-abc')
  assert.deepEqual(loaded.items, items, 'items 原样往返（重连时据此重建 force 动作）')
  assert.deepEqual(loaded.opts, { force: true, archiveSources: false, workspace: { id: 'w1', name: 'Proj' } }, 'opts 只留 id/name')

  // 旧格式：纯 jobId 字符串仍能读（没有 items → 不重建 Toast 动作，但不丢重连本身）
  store.set('chat-import.activeImportJob', 'import-2-def')
  const legacy = fns.loadImportJob()
  assert.equal(legacy.jobId, 'import-2-def')
  assert.deepEqual(legacy.items, [])

  // 坏数据：丢弃而不是把垃圾当 jobId 去请求
  store.set('chat-import.activeImportJob', '{not json')
  assert.equal(fns.loadImportJob(), null)
  store.set('chat-import.activeImportJob', JSON.stringify({ jobId: '' }))
  assert.equal(fns.loadImportJob(), null)

  fns.clearImportJob()
  assert.equal(fns.loadImportJob(), null)
})
