// test/panel-import-lifecycle.test.mjs — 面板导入轮询的真实状态机与时序
//
// 从发布产物 lib/client.js 切出真实函数/方法，注入可控 postJson/sleep/localStorage/
// AbortController，在一个最小假 React runtime 里跑：不靠读源码正则、不靠固定 20ms 等待。
// 失效模式：暂时故障清恢复信息、旧轮询器重复收尾、卸载不终止循环、旧 Toast 绕过互斥、
// 过期 job 静默成功、abort 不打断请求/sleep、HTTP 分类混淆（200+ok:false 当 running、
// 429 当终态）、退避不复位、启动拒绝占死互斥锁、starting 记录被新任务覆盖、
// 重挂载不用原 requestId 重试。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

function slice(startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  assert.notEqual(start, -1, 'bundle 缺少 ' + startMarker)
  const end = source.indexOf(endMarker, start)
  assert.notEqual(end, -1, startMarker + ' 没有结束标记 ' + endMarker)
  return source.slice(start, end + endMarker.length)
}

// 按花括号配对切出顶层函数（不能用第一个 "\n    }"：内层 if 也是同缩进收尾）。
function topFn(startMarker) {
  const start = source.indexOf(startMarker)
  assert.notEqual(start, -1, 'bundle 缺少 ' + startMarker)
  // 函数声明的 body 起点是参数列表 ")" 后的第一个 "{"；箭头函数则是 "=>" 后。
  const arrow = source.indexOf('=>', start)
  const closeParen = source.indexOf(')', start)
  const open = arrow >= 0 && arrow < closeParen
    ? source.indexOf('{', arrow)
    : source.indexOf('{', closeParen)
  let depth = 0
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1)
  }
  assert.fail(startMarker + ' 花括号未闭合')
}

const line = (marker) => slice(marker, ';')

// 顶层纯 helper（真实 bundle 源码）
const helpersCode = [
  line('const IMPORT_POLL_MS = '),
  line('const IMPORT_POLL_MAX_FAILS = '),
  line('const IMPORT_POLL_BACKOFF_MAX_MS = '),
  line('const IMPORT_JOB_KEY = '),
  line('const IMPORT_JOB_STATE_VERSION = '),
  line('const IMPORT_START_REFUSAL_STATUSES = '),
  topFn('function classifyImportPoll('),
  topFn('function importBackoffMs('),
  topFn('function settleImportPoll('),
  topFn('function allowImportStart('),
  topFn('function sleepAbortable('),
  topFn('function newImportRequestId('),
  topFn('function normalizedJobOpts('),
  topFn('function writeImportJob('),
  topFn('function saveImportStarting('),
  topFn('function saveImportRunning('),
  topFn('function loadImportJob('),
  topFn('function clearImportJob('),
  topFn('function importStartBody('),
  topFn('function isImportStartRefusal('),
].join('\n')

// 记录每次退避时长的 sleepAbortable 替身，默认立即放行（让循环自己跑完，无泵时序 flake）。
// 「真 sleepAbortable 被 abort 打断」由卸载用例拿真实现跑（见 abort 用例）。
function makeSleepRecorder(opts = {}) {
  const waits = []
  const auto = opts.auto !== false
  const sleepAbortable = (ms) => new Promise((resolve) => {
    const entry = { ms, resolve }
    waits.push(entry)
    if (auto) setImmediate(() => resolve(true))
  })
  return {
    waits,
    sleeps: () => waits.map((w) => w.ms),
    sleepAbortable,
    releaseAll() { const q = waits.splice(0); for (const w of q) w.resolve(true) },
    count() { return waits.length },
    last() { return waits.length ? waits[waits.length - 1].ms : null },
  }
}

function makeStore() {
  const map = new Map()
  const writes = []
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); writes.push(String(v)) },
    removeItem: (k) => map.delete(k),
    raw: map,
    writes,
  }
}

const t = (key, vars) => key + (vars ? JSON.stringify(vars) : '')
const errorText = (err) => (err && err.message) || String(err)
const { AbortController } = globalThis
const setImmediate = globalThis.setImmediate
const AbortSignal = globalThis.AbortSignal

// 提取真正的方法体（去掉外层 function 声明），用 new Function 在注入的依赖作用域里求值。
function panelRuntime(deps, store) {
  const h = new Function('window', helpersCode + `
    return { IMPORT_POLL_MS, IMPORT_POLL_MAX_FAILS, IMPORT_POLL_BACKOFF_MAX_MS,
      IMPORT_JOB_KEY, IMPORT_START_REFUSAL_STATUSES,
      classifyImportPoll, importBackoffMs, settleImportPoll, allowImportStart, sleepAbortable,
      newImportRequestId, normalizedJobOpts, saveImportStarting, saveImportRunning,
      loadImportJob, clearImportJob, importStartBody, isImportStartRefusal };
  `)({ localStorage: store })

  // 只截取函数体：从签名末尾的 "=> {" 之后，到与函数同缩进的 "\n      };" 之前。
  const bodyOf = (startMarker) => {
    const start = source.indexOf(startMarker)
    assert.notEqual(start, -1, startMarker + ' 未找到')
    const arrow = source.indexOf('=>', start)
    const open = source.indexOf('{', arrow)
    let depth = 0
    for (let i = open; i < source.length; i++) {
      if (source[i] === '{') depth++
      else if (source[i] === '}' && --depth === 0) return source.slice(open + 1, i)
    }
    assert.fail(startMarker + ' 花括号未闭合')
  }
  // 挂载重连 effect：截 useEffect 回调的函数体（从 loadImportJob 到该 effect 的收尾 "}, []);"）。
  const mountStart = source.indexOf('const saved = loadImportJob();')
  assert.notEqual(mountStart, -1, '挂载重连 effect 未找到')
  const mountEnd = source.indexOf('}, []);', mountStart)
  assert.notEqual(mountEnd, -1, '挂载重连 effect 没有收尾')
  const mountBody = source.slice(mountStart, mountEnd)

  const finishImportBody = bodyOf('const finishImport = (data, items,')
  const pollBody = bodyOf('const pollImportJob = async (jobId, total, items, opts, onSettled) => {')
  const beginBody = bodyOf('const beginImportRecord = async (rec, signal, markSettled, isReconnect) => {')
  const doImportBody = bodyOf('const doImport = async (items,')

  const env = {
    window: { localStorage: store },
    t, errorText, AbortController,
    IMPORT_POLL_MS: h.IMPORT_POLL_MS,
    IMPORT_POLL_MAX_FAILS: h.IMPORT_POLL_MAX_FAILS,
    classifyImportPoll: h.classifyImportPoll,
    importBackoffMs: h.importBackoffMs,
    settleImportPoll: h.settleImportPoll,
    allowImportStart: h.allowImportStart,
    sleepAbortable: deps.sleepAbortable || h.sleepAbortable,
    finishImport: deps.finishImport || (() => {}),
    clearImportJob: h.clearImportJob,
    saveImportStarting: h.saveImportStarting,
    saveImportRunning: h.saveImportRunning,
    loadImportJob: h.loadImportJob,
    newImportRequestId: h.newImportRequestId,
    importStartBody: h.importStartBody,
    isImportStartRefusal: h.isImportStartRefusal,
    // postJson 走可变分发器：测试可构造后再替换（如「首轮丢响应、重试幂等」的场景）
    postJson: (...args) => dispatcher.postJson(...args),
    target: deps.target || 'dsh',
    importBusyRef: deps.importBusyRef || { current: false },
    activeJobRef: deps.activeJobRef || { current: null },
    panelControllers: deps.panelControllers || { current: new Set() },
    setResult: deps.setResult || (() => {}),
    setProgress: deps.setProgress || (() => {}),
    setImporting: deps.setImporting || (() => {}),
    showAppToast: deps.showAppToast || (() => {}),
    setSelected: deps.setSelected || (() => {}),
    setItems: deps.setItems || (() => {}),
    setEpoch: deps.setEpoch || (() => {}),
    panelMountedRef: deps.panelMountedRef || { current: true },
    finishOnceRef: deps.finishOnceRef || { current: new Set() },
  }
  const dispatcher = { postJson: deps.postJson || (async () => { throw new Error('no postJson') }) }
  env.postJson = (...args) => dispatcher.postJson(...args)
  const keys = Object.keys(env)
  // 按 bundle 里的真实签名构造箭头函数：poll/begin/doImport 必须是 async，且 doImport 的
  // opts 是解构默认值（不能在 new Function 的参数表里重复声明）。
  // 面板内互相引用的函数（doImport→beginImportRecord→pollImportJob）在编译期作额外参数注入。
  const make = (extra, prefix, params, body) => {
    const names = [...keys, ...Object.keys(extra)]
    return new Function(...names,
      prefix + 'function anonymous(' + params + ') {' + body + '\n}; return anonymous'
    )(...names.map((k) => (k in extra ? extra[k] : env[k])))
  }
  const pollImportJob = make({}, 'async ', 'jobId, total, items, opts, onSettled', pollBody)
  const beginImportRecord = make({ pollImportJob }, 'async ', 'rec, signal, markSettled, isReconnect', beginBody)
  const fns = { pollImportJob, beginImportRecord }
  return {
    helpers: h,
    env,
    dispatcher,
    finishImport: make(fns, '', 'data, items, opts', finishImportBody),
    pollImportJob: (...args) => pollImportJob(...args),
    beginImportRecord: (...args) => beginImportRecord(...args),
    doImport: make(fns, 'async ', 'items, { replace = false, force = false, archiveSources = false, workspace = null } = {}', doImportBody),
    mountEffect: make(fns, '', '', mountBody),
  }
}

const terminalOutput = { ok: true, results: [] }
// runningBody 返回 postJson 的完整响应（调用方直接 return，不再包一层）。
const runningBody = (processed = 0, total = 3) => ({ ok: true, status: 200, data: { ok: true, done: false, processed, total } })

// 1. 单次失败后恢复
test('轮询：单次失败后恢复为 completed，清 localStorage，收尾一次', async () => {
  const store = makeStore()
  const calls = []
  let cleared = 0
  const rt = panelRuntime({
    postJson: async (path, body, parse, signal) => {
      calls.push({ body, signal })
      if (calls.length === 1) throw new Error('bridge glitch')
      return { ok: true, data: { ok: true, done: true, output: terminalOutput }, status: 200 }
    },
  }, store)
  rt.helpers.saveImportRunning({ requestId: 'r1', jobId: 'import-1-a', items: [], opts: {} })
  await rt.pollImportJob('import-1-a', 1, [], { signal: new AbortController().signal }, () => { cleared++; rt.helpers.clearImportJob() })
  assert.equal(cleared, 1)
  assert.equal(rt.helpers.loadImportJob(), null)
  assert.equal(calls.length, 2)
  // 轮询 fetch 必须收到生命周期 signal（abort 能真正打断在途请求，而不是等响应回来）
  assert.ok(calls.every((c) => c.signal && c.signal instanceof AbortSignal), 'progress POST 必须透传 signal')
})

// 2+3. 连续失败 / HTTP 5xx 都保留 localStorage
test('轮询：连续三次网络失败与 HTTP 5xx 都不清恢复信息、不报导入失败', async () => {
  for (const mode of ['throw', '5xx']) {
    const store = makeStore()
    const seen = []
    let cleared = 0
    // 用真实 bundle 的 sleepAbortable/setTimeout：退避 400+800+1600ms，测试轮询到第 4 次
    // 成功即自行退出；用请求计数轮询推进，不用固定 sleep。
    let attempts = 0
    const rt = panelRuntime({
      postJson: async () => {
        attempts++
        if (attempts > 3) return { ok: true, data: { ok: true, done: true, output: terminalOutput }, status: 200 }
        if (mode === 'throw') throw new Error('offline')
        return { ok: false, error: 'HTTP 503', status: 503, data: {} }
      },
      setResult: (v) => seen.push(v),
      finishOnceRef: { current: new Set() },
    }, store)
    rt.helpers.saveImportRunning({ requestId: 'r2', jobId: 'import-2-a', items: [{ sourcePath: '/p' }], opts: { force: true } })
    const controller = new AbortController()
    const loop = rt.pollImportJob('import-2-a', 1, [], { signal: controller.signal }, () => { cleared++ })
    for (let i = 0; i < 400 && attempts < 3; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(rt.helpers.loadImportJob().jobId, 'import-2-a', mode + ' 不得删除 jobId')
    assert.equal(cleared, 0, mode + ' 不得当作终态收尾')
    assert.ok(seen.some((v) => String(v).includes('error.import.pending')), mode + ' 必须报「状态未知」而不是失败/成功')
    // 第四次恢复成功 → 明确终态，loop 自行退出（abort 只用于兜底，不作为退出条件）
    for (let i = 0; i < 400 && attempts < 4; i++) await new Promise((r) => setTimeout(r, 10))
    await loop
    assert.equal(cleared, 1, mode + ' 恢复后正常收尾一次')
  }
})

// 4. 过期 job
test('轮询：jobMissing 识别为 expired，清失效记录并明确提示状态无法恢复', async () => {
  const store = makeStore()
  const seen = []
  let cleared = 0
  const rt = panelRuntime({
    postJson: async () => ({ ok: true, status: 200, data: { ok: true, jobMissing: true, done: true } }),
    setResult: (v) => seen.push(v),
  }, store)
  rt.helpers.saveImportRunning({ requestId: 'r3', jobId: 'import-3-a', items: [], opts: {} })
  await rt.pollImportJob('import-3-a', 1, [], { signal: new AbortController().signal }, () => { cleared++; rt.helpers.clearImportJob() })
  assert.equal(rt.helpers.loadImportJob(), null, '失效记录要清掉')
  assert.equal(cleared, 1)
  assert.ok(seen.some((v) => String(v).includes('expired')), '不能静默当成功/失败')
})

// 5+8+9+10. 卸载/abort 真正终止循环（sleep 与在途请求），且不取消服务端任务、不清 localStorage
test('轮询：卸载 abort 同时打断 sleep 与在途请求，不触发 clearImportJob，不取消服务端', async () => {
  const store = makeStore()
  const calls = []
  let cleared = 0
  const rt = panelRuntime({
    postJson: (path, body, parse, signal) => {
      calls.push({ path, body, signal })
      if (calls.length === 1) return Promise.resolve({ ok: true, status: 200, data: { ok: true, done: false, processed: 0, total: 3 } })
      // 第二次请求永不 resolve：这里只验证 sleep 阶段 abort 后不会再发请求。
      return new Promise(() => {})
    },
  }, store)
  rt.helpers.saveImportRunning({ requestId: 'r4', jobId: 'import-4-a', items: [], opts: {} })
  const controller = new AbortController()
  const loop = rt.pollImportJob('import-4-a', 3, [], { signal: controller.signal }, () => { cleared++ })
  await Promise.resolve(); await Promise.resolve()
  assert.equal(calls.length, 1, '第一次轮询在 sleep')
  // sleep 阶段 abort：立刻退出，不必等 400ms
  controller.abort()
  await loop
  assert.equal(calls.length, 1, '不再发后续请求')
  assert.equal(cleared, 0, '卸载不得清 localStorage')

  // 请求在途时 abort：signal 已透传进 postJson；fetch 因 abort 拒绝后循环立即退出，
  // 不更新、不收尾、不发取消请求（真实 fetch 的 abort 行为在 panel-requests 里验证）。
  const store2 = makeStore()
  const calls2 = []
  const rt2 = panelRuntime({
    postJson: (path, body, parse, signal) => new Promise((resolve, reject) => {
      calls2.push(signal)
      const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }),
  }, store2)
  const ctrl2 = new AbortController()
  const loop2 = rt2.pollImportJob('import-4-b', 1, [], { signal: ctrl2.signal }, () => { cleared++ })
  await Promise.resolve()
  assert.ok(calls2[0] === ctrl2.signal, '在途 fetch 必须挂上同一 signal')
  ctrl2.abort()
  await loop2 // AbortError 传播 → alive() 判假 → 立即退出
  assert.equal(cleared, 0, 'abort 后不得收尾')
  assert.equal(rt2.helpers.loadImportJob(), null, '无记录时 abort 也不得制造记录')
})

// 6+7. 面板重新挂载恢复同一 job；两个轮询器只收尾一次
test('轮询：重新挂载恢复同一 job；两个轮询器并发只 finishImport 一次', async () => {
  const store = makeStore()
  let finishes = 0
  const rt = panelRuntime({
    postJson: async () => ({ ok: true, status: 200, data: { ok: true, done: true, output: terminalOutput } }),
    finishImport: () => { finishes++ },
  }, store)
  rt.helpers.saveImportRunning({ requestId: 'r5', jobId: 'import-5-a', items: [], opts: {} })
  const c1 = new AbortController()
  const c2 = new AbortController()
  await Promise.all([
    rt.pollImportJob('import-5-a', 1, [], { reconnect: true, signal: c1.signal }, () => {}),
    rt.pollImportJob('import-5-a', 1, [], { reconnect: true, signal: c2.signal }, () => {}),
  ])
  assert.equal(finishes, 1, '同一 job 两个轮询器只收尾一次')
})

// 11+12. Toast force action 互斥：旧 Toast 不能绕过真实 busy，任务结束后可正常 force
test('Toast force action：新任务运行期间旧闭包不能启动第二个；任务结束后可正常启动', () => {
  const store = makeStore()
  const rt = panelRuntime({ postJson: async () => ({ ok: true, status: 200, data: {} }) }, store)
  const busyRef = { current: false }
  const activeJobRef = { current: null }
  const oldToastCall = () => ({
    items: [{ sourcePath: '/p' }], busyRef, activeJobRef, fromToast: true,
  })
  assert.equal(rt.helpers.allowImportStart(oldToastCall()), true, '无活动任务时 Toast action 可启动')
  busyRef.current = true
  assert.equal(rt.helpers.allowImportStart(oldToastCall()), false, '旧 Toast 不能绕过真实 busy 状态')
  activeJobRef.current = 'import-1'
  busyRef.current = false
  assert.equal(rt.helpers.allowImportStart(oldToastCall()), false, '活动 job 仍占锁时不能启动第二个')
  activeJobRef.current = null
  assert.equal(rt.helpers.allowImportStart(oldToastCall()), true, '任务明确结束后 force action 可正常启动')
})

// ── HTTP/协议分类（真实 classifyImportPoll，逐形状断言）─────────────────────

test('分类：网络异常/5xx/429/200+ok:false/畸形响应与全部明确终态各归其类', () => {
  const store = makeStore()
  const rt = panelRuntime({ postJson: async () => ({}) }, store)
  const C = rt.helpers.classifyImportPoll
  assert.equal(C(null, false), 'disconnected', 'fetch 抛错 = 暂时失联')
  assert.equal(C({ status: 503, ok: false, data: {} }, true), 'disconnected', 'HTTP 5xx ≠ 终态')
  assert.equal(C({ status: 500, ok: false, data: null }, true), 'disconnected', '空体 500 也是失联')
  assert.equal(C({ status: 429, ok: true, data: { ok: true, done: false } }, true), 'throttled', '429 走可重试通道')
  assert.equal(C({ status: 200, ok: false, data: { ok: false, error: 'x' } }, true), 'protocol',
    'HTTP 200 + ok:false 绝不能当正常 running')
  assert.equal(C({ status: 200, ok: true, data: null }, true), 'protocol', '200 非 JSON = 协议错误')
  assert.equal(C({ status: 200, ok: true, data: { ok: true } }, true), 'protocol', '缺 done 字段不得静默 running')
  assert.equal(C({ status: 200, ok: true, data: { ok: true, done: 'yes' } }, true), 'protocol', 'done 非布尔 = 协议外')
  assert.equal(C({ status: 200, ok: true, data: { ok: true, done: false, processed: 1 } }, true), 'protocol',
    'running 缺 total 也是协议错误')
  assert.equal(C({ status: 200, ok: true, data: { ok: true, done: true, cancelled: true } }, true), 'cancelled',
    '取消是明确终态，不要求带 output（部分结果保留在服务端）')
  assert.equal(C({ status: 200, ok: true, data: { ok: true, done: true, error: 'boom' } }, true), 'failed')
  assert.equal(C({ status: 200, ok: true, data: { ok: true, jobMissing: true, done: true } }, true), 'expired')
  assert.equal(C({ status: 200, ok: true, data: { ok: true, done: false, processed: 1, total: 3 } }, true), 'running')
  assert.equal(C({ status: 200, ok: true, data: { ok: true, done: true, output: terminalOutput } }, true), 'completed',
    'completed 必须带 output.results 才能收尾')
  assert.equal(C({ status: 200, ok: true, data: { ok: true, done: true } }, true), 'protocol',
    'done:true 无 output.results 无法收尾 = 协议错误')
})

test('分类：protocol/disconnected/throttled 连续失败走退避且保留记录，同窗只提示一次', async () => {
  const store = makeStore()
  const seen = []
  let cleared = 0
  const rec = makeSleepRecorder()
  let attempts = 0
  const midFlight = []
  const rt = panelRuntime({
    sleepAbortable: rec.sleepAbortable,
    postJson: async () => {
      attempts++
      if (attempts <= 6) {
        // 断连期间恢复信息必须原样保留（不能提前清）
        const live = rt.helpers.loadImportJob()
        midFlight.push(live && live.jobId)
        return { ok: true, status: 200, data: { ok: false, error: 'gateway echo' } }
      }
      return { ok: true, status: 200, data: { ok: true, done: true, output: terminalOutput } }
    },
    setResult: (v) => seen.push(v),
    finishOnceRef: { current: new Set() },
  }, store)
  rt.helpers.saveImportRunning({ requestId: 'rp', jobId: 'import-p-1', items: [], opts: {} })
  await rt.pollImportJob('import-p-1', 1, [], { signal: new AbortController().signal }, () => { cleared++; rt.helpers.clearImportJob() })
  // 退避逐步翻倍（封顶 15s），起始 400ms
  assert.deepEqual(rec.sleeps().slice(0, 3), [400, 800, 1600], 'protocol 退避按失败计数指数增长')
  assert.equal(rec.sleeps().every((ms) => ms <= rt.helpers.IMPORT_POLL_BACKOFF_MAX_MS), true, '退避不超上限')
  assert.deepEqual(midFlight, Array(6).fill('import-p-1'), 'protocol 期间恢复信息始终保留')
  assert.equal(seen.filter((v) => String(v).includes('error.import.pending')).length, 1, '同一断连窗只报一次状态未知（不刷屏）')
  assert.equal(rt.helpers.loadImportJob(), null, '恢复明确终态后清记录')
  assert.equal(cleared, 1, '终态收尾一次')
})

// ── 指数退避 ─────────────────────────────────────────────────────────────────

test('退避：首步 400ms，翻倍增长，封顶 15s，running 后复位', () => {
  const store = makeStore()
  const rt = panelRuntime({ postJson: async () => ({}) }, store)
  const B = rt.helpers.importBackoffMs
  assert.equal(rt.helpers.IMPORT_POLL_MS, 400)
  assert.equal(B(1), 400)
  assert.equal(B(2), 800)
  assert.equal(B(3), 1600)
  assert.equal(B(4), 3200)
  assert.equal(B(5), 6400)
  assert.equal(B(6), 12800)
  assert.equal(B(7), 15000, '封顶 15s')
  assert.equal(B(50), 15000, '超限不外溢')
  assert.equal(B(0), 400, '非法输入按首档兜底')
})

test('退避：连续 disconnected 间隔逐步增长；恢复 running 后回到 400ms', async () => {
  const store = makeStore()
  const rec = makeSleepRecorder()
  let attempts = 0
  const rt = panelRuntime({
    sleepAbortable: rec.sleepAbortable,
    postJson: async () => {
      attempts++
      if (attempts <= 2) throw new Error('bridge down')
      if (attempts <= 5) return runningBody(1, 3) // 有效 running
      return { ok: true, status: 200, data: { ok: true, done: true, output: terminalOutput } }
    },
    finishOnceRef: { current: new Set() },
  }, store)
  await rt.pollImportJob('import-b-1', 3, [], { signal: new AbortController().signal }, () => {})
  assert.deepEqual(rec.sleeps().slice(0, 4), [400, 800, 400, 400],
    '两次失败 400→800；恢复有效 running 即回 400 并保持')
})

// ── requestId 幂等启动（客户端侧真实流程）───────────────────────────────────

test('doImport：POST 之前先落 starting 记录，POST 携带 requestId；拿到 jobId 转 running', async () => {
  const store = makeStore()
  const posts = []
  const rec = makeSleepRecorder()
  const rt = panelRuntime({
    sleepAbortable: rec.sleepAbortable,
    postJson: async (path, body, parse, signal) => {
      posts.push({ path, body, signal })
      if (path === '/api-import/import') return { ok: true, status: 200, data: { ok: true, jobId: 'import-9-1', total: 2 } }
      return { ok: true, status: 200, data: { ok: true, done: true, output: terminalOutput } }
    },
  }, store)
  const items = [{ source: 'claude-code', sourcePath: '/p/a', sessionId: 's1' }]
  await rt.doImport(items, { force: true })
  const start = posts.find((p) => p.path === '/api-import/import')
  assert.ok(start, '发了启动 POST')
  assert.equal(start.body.async, true)
  assert.ok(/^req-/.test(start.body.requestId), '启动请求必须带 requestId')
  assert.equal(start.body.force, true, 'force 语义进 body')
  assert.equal(start.signal, undefined, '创建 POST 不挂 signal：服务端可能已受理，中断会丢 jobId')
  // POST 之前必须先落 starting 记录（丢响应时的唯一重试凭据），拿到 jobId 才转 running
  assert.match(store.writes[0], /"state":"starting"/, '第一条写入是 starting（POST 之前）')
  assert.equal(JSON.parse(store.writes[0]).jobId, '', 'starting 阶段还没有 jobId')
  assert.match(store.writes[1], /"state":"running"/, '收到 jobId 后转 running')
  assert.equal(JSON.parse(store.writes[1]).requestId, JSON.parse(store.writes[0]).requestId, 'requestId 全程不变')
  assert.equal(store.raw.get(rt.helpers.IMPORT_JOB_KEY), undefined, '明确终态后记录已清')
  assert.equal(rt.env.importBusyRef.current, false, '完成后锁释放')
})

test('doImport：启动响应丢失（网络异常）→ starting 记录保留、锁保留、新任务被 starting 守卫挡下', async () => {
  const store = makeStore()
  let attempts = 0
  const rt = panelRuntime({
    postJson: async (path) => {
      if (path !== '/api-import/import') return { ok: true, status: 200, data: { ok: true, done: true, output: terminalOutput } }
      attempts++
      throw new Error('bridge dropped after accept')
    },
  }, store)
  const items = [{ source: 'claude-code', sourcePath: '/p/a' }]
  await rt.doImport(items, {})
  assert.equal(attempts, 1)
  const saved = rt.helpers.loadImportJob()
  assert.equal(saved.state, 'starting', '响应丢失必须保留 starting 记录')
  assert.ok(saved.requestId, '记录里有 requestId')
  assert.equal(rt.env.importBusyRef.current, true, '「是否受理未知」期间锁保留')
  // 第二个任务（含旧 Toast 的 force）不能覆盖状态未知的 starting 记录
  await rt.doImport([{ source: 'claude-code', sourcePath: '/p/other' }], { force: true })
  assert.equal(attempts, 1, 'starting 守卫：不再发第二个启动 POST')
  const still = rt.helpers.loadImportJob()
  assert.equal(still.requestId, saved.requestId, '原 requestId 未被覆盖')
  assert.deepEqual(still.items, items, '原 items 未被覆盖')
})

test('doImport：HTTP 明确拒绝（400/403/409/503）→ 清记录 + 释放锁，可立即启动新任务', async () => {
  for (const status of [400, 403, 409, 503]) {
    const store = makeStore()
    const posts = []
    const rt = panelRuntime({
      postJson: async (path, body) => {
        posts.push({ path, requestId: body && body.requestId })
        if (path === '/api-import/import') return { ok: false, status, data: { ok: false, error: 'rejected ' + status } }
        return { ok: true, status: 200, data: { ok: true, done: true, output: terminalOutput } }
      },
    }, store)
    await rt.doImport([{ source: 'claude-code', sourcePath: '/p/a' }], {})
    assert.equal(rt.helpers.loadImportJob(), null, status + ' 明确拒绝后不得残留记录')
    assert.equal(rt.env.importBusyRef.current, false, status + ' 明确拒绝必须释放锁')
    // 锁已释放：下一条任务立刻可用（不卡死互斥）
    const rtBusy = rt.env.importBusyRef
    assert.equal(rt.helpers.allowImportStart({ items: [{ s: 1 }], busyRef: rtBusy, activeJobRef: rt.env.activeJobRef }), true)
  }
})

test('doImport：429/5xx/200 缺 jobId 是「是否受理未知」→ 保留 starting 与锁，不释放', async () => {
  for (const refusal of [
    { ok: false, status: 429, data: { ok: false } },
    { ok: false, status: 502, data: null },
    { ok: true, status: 200, data: { ok: true } }, // 200 但没带 jobId
  ]) {
    const store = makeStore()
    const rt = panelRuntime({
      postJson: async (path) => (path === '/api-import/import' ? refusal
        : { ok: true, status: 200, data: { ok: true, done: true, output: terminalOutput } }),
    }, store)
    await rt.doImport([{ source: 'claude-code', sourcePath: '/p/a' }], {})
    const saved = rt.helpers.loadImportJob()
    assert.ok(saved && saved.state === 'starting', JSON.stringify(refusal) + ' 不得清 starting 记录')
    assert.equal(rt.env.importBusyRef.current, true, JSON.stringify(refusal) + ' 锁保留（任务可能已在服务端排队）')
  }
})

test('重挂载：starting 记录用同一 requestId 重试，服务端幂等返回原 jobId，轮询到完成', async () => {
  const store = makeStore()
  const rec = makeSleepRecorder()
  // 模拟服务端：记住首次受理的 requestId → jobId；相同 requestId 重试返回同一 job，不同 requestId 才新建。
  const server = { requestId: null, jobId: 'import-77-1', total: 1, executions: 0 }
  const startPosts = []
  const mkRuntime = () => {
    const busyRef = { current: false }
    const activeRef = { current: null }
    const controllers = { current: new Set() }
    const rt = panelRuntime({
      sleepAbortable: rec.sleepAbortable,
      importBusyRef: busyRef, activeJobRef: activeRef, panelControllers: controllers,
      finishOnceRef: { current: new Set() },
    }, store)
    rt.dispatcher.postJson = async (path, body) => {
      if (path === '/api-import/import') {
        startPosts.push(body.requestId)
        if (server.requestId === null) { // 首次受理（响应随后丢失，见 firstRound）
          server.requestId = body.requestId
          server.executions += 1
          throw new Error('response lost after server accepted')
        }
        // 幂等：同 requestId 返回原 job，不重跑 runner
        assert.equal(body.requestId, server.requestId, '重挂载必须复用原 requestId')
        return { ok: true, status: 200, data: { ok: true, jobId: server.jobId, total: server.total, replayed: true } }
      }
      return { ok: true, status: 200, data: { ok: true, done: true, output: terminalOutput } }
    }
    return { rt, busyRef, activeRef, controllers }
  }
  // 第一轮：POST 前落 starting；服务端已受理但响应丢失 → starting 记录保留、从不转 running
  const first = mkRuntime()
  const items = [{ source: 'claude-code', sourcePath: '/p/a', sessionId: 's1' }]
  await first.rt.doImport(items, { force: true })
  const starting = store.raw.get('chat-import.activeImportJob')
  assert.ok(starting && starting.includes('"state":"starting"'), '第一轮以 starting 收场')
  assert.equal(startPosts.length, 1)
  assert.equal(first.busyRef.current, true, '响应丢失期间锁保留（是否受理未知）')

  // 「重新挂载」：新 runtime 读同一条记录，effect 走 starting 分支用原 requestId 重试
  const second = mkRuntime()
  const cleanup = second.rt.mountEffect()
  assert.equal(typeof cleanup, 'function', '挂载 effect 注册了 abort 清理')
  for (let i = 0; i < 200 && second.rt.helpers.loadImportJob() !== null; i++) await new Promise((r) => setImmediate(r))
  assert.equal(startPosts.length, 2, '重挂载用原 requestId 重发启动请求')
  assert.equal(startPosts[0], startPosts[1], 'requestId 逐字一致（幂等重试）')
  assert.equal(server.executions, 1, '导入 runner 只执行一次（重试未二次触发）')
  assert.equal(second.rt.helpers.loadImportJob(), null, '完成后清记录')
  assert.equal(second.busyRef.current, false, '完成后释放锁')
  assert.equal(second.activeRef.current, null, '完成后清 activeJobRef')
})

test('重挂载：running 记录直接按 jobId 接上轮询（不再发启动 POST）', async () => {
  const store = makeStore()
  const posts = []
  const rec = makeSleepRecorder()
  const busyRef = { current: false }
  const rt = panelRuntime({
    sleepAbortable: rec.sleepAbortable,
    importBusyRef: busyRef,
    finishOnceRef: { current: new Set() },
  }, store)
  rt.dispatcher.postJson = async (path) => {
    posts.push(path)
    return { ok: true, status: 200, data: { ok: true, done: true, output: terminalOutput } }
  }
  rt.helpers.saveImportRunning({ requestId: 'rr', jobId: 'import-88-1', items: [], opts: {} })
  rt.mountEffect()
  for (let i = 0; i < 200 && rt.helpers.loadImportJob() !== null; i++) await new Promise((r) => setImmediate(r))
  assert.deepEqual(posts, ['/api-import/import/progress'], '已有 jobId 只接轮询，不重复启动')
  assert.equal(rt.helpers.loadImportJob(), null, '完成即清')
  assert.equal(busyRef.current, false)
})

// legacy（v1 无 requestId 的 running 记录）兼容
test('兼容：v1 纯 jobId 记录按 running 恢复，v2 记录带 requestId', () => {
  const store = makeStore()
  const rt = panelRuntime({ postJson: async () => ({}) }, store)
  const KEY = rt.helpers.IMPORT_JOB_KEY
  store.raw.set(KEY, 'import-2-def')
  assert.equal(rt.helpers.loadImportJob().jobId, 'import-2-def')
  store.raw.set(KEY, JSON.stringify('import-2-def'))
  assert.equal(rt.helpers.loadImportJob().jobId, 'import-2-def')
  store.raw.set(KEY, JSON.stringify({ jobId: 'import-2-ghi', items: [{ source: 'x' }], opts: { force: true } }))
  const v1 = rt.helpers.loadImportJob()
  assert.equal(v1.jobId, 'import-2-ghi')
  assert.equal(v1.state, 'running', 'v1 记录视为 running（无 requestId 只能续轮询）')
  // starting 却没有 requestId = 坏数据（无法幂等重试，也不能凭空造 requestId 重放导入）
  store.raw.set(KEY, JSON.stringify({ v: 2, state: 'starting', requestId: '', jobId: '', items: [], opts: {} }))
  assert.equal(rt.helpers.loadImportJob(), null)
})

test('starting 守卫：allowImportStart + 记录双保险——busy 时新任务直接拒', async () => {
  const store = makeStore()
  let posts = 0
  const busyRef = { current: true }
  const rt = panelRuntime({
    importBusyRef: busyRef,
    postJson: async () => { posts++; return { ok: true, status: 200, data: { ok: true, done: true, output: terminalOutput } } },
  }, store)
  await rt.doImport([{ source: 'claude-code', sourcePath: '/p/a' }], {})
  assert.equal(posts, 0, 'busy 锁在，任何启动请求都不能发')
  assert.equal(rt.helpers.loadImportJob(), null, '被拒的调用不制造记录')
})

test('postJson signal 契约：进度轮询 abort 后不发服务端取消、不触发终态收尾', async () => {
  // 面板卸载路径（beginImportRecord 在 poll 中被 abort）：markSettled 不得被调用
  const store = makeStore()
  let cleared = 0
  let pollCount = 0
  const rt = panelRuntime({
    postJson: async (path, body, parse, signal) => {
      pollCount++
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        if (signal && signal.aborted) onAbort()
        else if (signal) signal.addEventListener('abort', onAbort, { once: true })
        else resolve({ ok: true, status: 200, data: runningBody(pollCount, 3) })
      })
    },
  }, store)
  rt.helpers.saveImportRunning({ requestId: 'rs', jobId: 'import-99-1', items: [], opts: {} })
  const controller = new AbortController()
  const loop = rt.pollImportJob('import-99-1', 3, [], { signal: controller.signal }, () => { cleared++; rt.helpers.clearImportJob() })
  await Promise.resolve()
  controller.abort()
  await loop
  assert.equal(cleared, 0, 'abort 不得触发终态收尾')
  assert.ok(rt.helpers.loadImportJob(), 'abort 不得删除恢复记录')
  assert.equal(pollCount, 1, 'abort 后不再发起后续轮询')
})
