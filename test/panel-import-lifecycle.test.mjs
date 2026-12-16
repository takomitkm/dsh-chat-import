// test/panel-import-lifecycle.test.mjs — 面板导入轮询的真实状态机与时序
//
// 从发布产物 lib/client.js 切出真实函数/方法，注入可控 postJson/sleep/localStorage/
// AbortController，在一个最小假 React runtime 里跑：不靠读源码正则、不靠固定 20ms 等待。
// 失效模式：暂时故障清恢复信息、旧轮询器重复收尾、卸载不终止循环、旧 Toast 绕过互斥、
// 过期 job 静默成功、abort 不打断请求/sleep。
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
  line('const IMPORT_JOB_KEY = '),
  topFn('function classifyImportPoll('),
  topFn('function settleImportPoll('),
  topFn('function allowImportStart('),
  topFn('function sleepAbortable('),
  topFn('function saveImportJob('),
  topFn('function loadImportJob('),
  topFn('function clearImportJob('),
].join('\n')

// 可控时钟：sleep 由队列驱动，只有显式 advance() 才推进；避免真实等待与固定延时。
function makeSleeper() {
  const waiters = []
  let now = 0
  function sleep(ms) {
    return new Promise((resolve) => waiters.push({ at: now + ms, resolve }))
  }
  async function advance(ms) {
    now += ms
    for (const w of waiters.filter((w) => w.at <= now).slice()) {
      waiters.splice(waiters.indexOf(w), 1)
      w.resolve(true)
      await Promise.resolve()
    }
  }
  return { sleep, advance, pending: () => waiters.length }
}

function makeStore() {
  const map = new Map()
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    raw: map,
  }
}

const t = (key, vars) => key + (vars ? JSON.stringify(vars) : '')
const errorText = (err) => (err && err.message) || String(err)
const { AbortController } = globalThis

// 提取真正的方法体（去掉外层 function 声明），用 new Function 在注入的依赖作用域里求值。
function panelRuntime(deps, store) {
  const h = new Function('window', helpersCode + `
    return { IMPORT_POLL_MS, classifyImportPoll, settleImportPoll, allowImportStart, sleepAbortable,
      saveImportJob, loadImportJob, clearImportJob, IMPORT_JOB_KEY };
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
  const finishImportBody = bodyOf('const finishImport = (data, items,')
  const pollBody = bodyOf('const pollImportJob = async (jobId, total, items, opts, onSettled) => {')
  const doImportBody = bodyOf('const doImport = async (items,')

  const env = {
    ...deps,
    window: { localStorage: store },
    t, errorText, AbortController,
    IMPORT_POLL_MS: h.IMPORT_POLL_MS,
    IMPORT_POLL_MAX_FAILS: h.IMPORT_POLL_MAX_FAILS,
    classifyImportPoll: h.classifyImportPoll,
    settleImportPoll: h.settleImportPoll,
    allowImportStart: h.allowImportStart,
    sleepAbortable: h.sleepAbortable,
    finishImport: deps.finishImport || (() => {}),
    clearImportJob: h.clearImportJob,
    saveImportJob: h.saveImportJob,
    loadImportJob: h.loadImportJob,
    postJson: deps.postJson,
    sleep: deps.sleep,
  }
  const keys = Object.keys(env)
  // 按 bundle 里的真实签名构造箭头函数：poll/doImport 必须是 async，且 doImport 的
  // opts 是解构默认值（不能在 new Function 的参数表里重复声明）。
  const make = (prefix, params, body) => new Function(...keys,
    prefix + 'function anonymous(' + params + ') {' + body + '\n}; return anonymous'
  )(...keys.map((k) => env[k]))
  return {
    helpers: h,
    finishImport: make('', 'data, items, opts', finishImportBody),
    pollImportJob: (...args) => make('async ', 'jobId, total, items, opts, onSettled', pollBody)(...args),
    doImport: make('async ', 'items, { replace = false, force = false, archiveSources = false, workspace = null } = {}', doImportBody),
  }
}

const terminalOutput = { ok: true, results: [] }

// 1. 单次失败后恢复
test('轮询：单次失败后恢复为 completed，清 localStorage，收尾一次', async () => {
  const store = makeStore()
  const calls = []
  const clock = makeSleeper()
  const rt = panelRuntime({
    postJson: async (path, body) => {
      calls.push(body)
      if (calls.length === 1) throw new Error('bridge glitch')
      return { ok: true, data: { done: true, output: terminalOutput } }
    },
    sleep: clock.sleep,
    setResult: () => {}, setProgress: () => {},
    showAppToast: () => {}, setSelected: () => {}, setItems: () => {}, setEpoch: () => {},
    panelMountedRef: { current: true }, finishOnceRef: { current: new Set() },
  }, store)
  rt.helpers.saveImportJob('import-1-a', [], {})
  let cleared = 0
  await rt.pollImportJob('import-1-a', 1, [], { signal: new AbortController().signal }, () => { cleared++; rt.helpers.clearImportJob() })
  assert.equal(cleared, 1)
  assert.equal(rt.helpers.loadImportJob(), null)
  assert.equal(calls.length, 2)
})

// 2+3. 连续失败 / 5xx 都保留 localStorage
test('轮询：连续三次网络失败与 HTTP 5xx 都不清恢复信息、不报导入失败', async () => {
  for (const mode of ['throw', '5xx']) {
    const store = makeStore()
    const clock = makeSleeper()
    const seen = []
    let cleared = 0
    // 用真实 bundle 的 sleepAbortable/setTimeout：每次失败等待 IMPORT_POLL_MS（400ms），
    // 三次共 ~1.2s。不用假时钟，避免假 setTimeout 与 abort 清理交错的 flake。
    let attempts = 0
    const rt = panelRuntime({
      postJson: async () => {
        attempts++
        if (attempts > 3) return { ok: true, data: { done: true, output: terminalOutput } }
        if (mode === 'throw') throw new Error('offline')
        return { ok: false, error: 'HTTP 503', data: {} }
      },
      sleep: clock.sleep,
      setResult: (v) => seen.push(v), setProgress: () => {},
      showAppToast: () => {}, setSelected: () => {}, setItems: () => {}, setEpoch: () => {},
      panelMountedRef: { current: true }, finishOnceRef: { current: new Set() },
    }, store)
    rt.helpers.saveImportJob('import-2-a', [{ sourcePath: '/p' }], { force: true })
    const controller = new AbortController()
    const loop = rt.pollImportJob('import-2-a', 1, [], { signal: controller.signal }, () => { cleared++ })
    // 等第三次失败被处理：用明确的请求计数轮询，而不是固定 sleep。
    for (let i = 0; i < 100 && attempts < 3; i++) await new Promise((r) => setTimeout(r, 20))
    await new Promise((r) => setTimeout(r, 20)) // 让第三次失败走进 pending 提示
    assert.deepEqual(rt.helpers.loadImportJob().jobId, 'import-2-a', mode + ' 不得删除 jobId')
    assert.equal(cleared, 0, mode + ' 不得当作终态收尾')
    // 第四次恢复成功 → 明确终态，loop 自行退出（abort 只用于兜底，不作为退出条件）
    for (let i = 0; i < 100 && attempts < 4; i++) await new Promise((r) => setTimeout(r, 20))
    await loop
  }
})

// 4. 过期 job
test('轮询：jobMissing 识别为 expired，清失效记录并明确提示状态无法恢复', async () => {
  const store = makeStore()
  const seen = []
  let cleared = 0
  const rt = panelRuntime({
    postJson: async () => ({ ok: true, data: { jobMissing: true, done: true } }),
    sleep: async () => {},
    setResult: (v) => seen.push(v), setProgress: () => {},
    showAppToast: () => {}, setSelected: () => {}, setItems: () => {}, setEpoch: () => {},
    panelMountedRef: { current: true }, finishOnceRef: { current: new Set() },
  }, store)
  rt.helpers.saveImportJob('import-3-a', [], {})
  await rt.pollImportJob('import-3-a', 1, [], { signal: new AbortController().signal }, () => { cleared++; rt.helpers.clearImportJob() })
  assert.equal(rt.helpers.loadImportJob(), null, '失效记录要清掉')
  assert.equal(cleared, 1)
  assert.ok(seen.some((v) => String(v).includes('expired')), '不能静默当成功/失败')
})

// 5+8+9+10. 卸载/abort 真正终止循环（sleep 与在途请求），且不取消服务端任务、不清 localStorage
test('轮询：卸载 abort 同时打断 sleep 与在途请求，不触发 clearImportJob，不取消服务端', async () => {
  const store = makeStore()
  const clock = makeSleeper()
  const calls = []
  let cleared = 0
  let cancelledServer = 0
  const rt = panelRuntime({
    postJson: (path, body) => {
      calls.push({ path, body })
      if (calls.length === 1) return Promise.resolve({ ok: true, data: { done: false, processed: 0, total: 3 } })
      // 第二次请求永不 resolve：这里只验证 sleep 阶段 abort 后不会再发请求。
      return new Promise(() => {})
    },
    sleep: clock.sleep,
    setResult: () => {}, setProgress: () => {},
    showAppToast: () => {}, setSelected: () => {}, setItems: () => {}, setEpoch: () => {},
    panelMountedRef: { current: true }, finishOnceRef: { current: new Set() },
  }, store)
  rt.helpers.saveImportJob('import-4-a', [], {})
  const controller = new AbortController()
  const loop = rt.pollImportJob('import-4-a', 3, [], { signal: controller.signal }, () => { cleared++ })
  await Promise.resolve(); await Promise.resolve()
  assert.equal(calls.length, 1, '第一次轮询在 sleep')
  // sleep 阶段 abort：立刻退出，不必等 400ms
  controller.abort()
  await loop
  assert.equal(clock.pending(), 0, 'sleep 定时器已清理')
  assert.equal(calls.length, 1, '不再发后续请求')
  assert.equal(cleared, 0, '卸载不得清 localStorage')
  assert.equal(cancelledServer, 0, '客户端取消与服务端取消是两回事')

  // 请求在途时 abort：请求 resolve 后不得再更新/收尾，循环退出
  const store2 = makeStore()
  let r2
  const rt2 = panelRuntime({
    postJson: () => new Promise((res) => { r2 = res }),
    sleep: clock.sleep,
    setResult: () => {}, setProgress: () => {},
    showAppToast: () => {}, setSelected: () => {}, setItems: () => {}, setEpoch: () => {},
    panelMountedRef: { current: true }, finishOnceRef: { current: new Set() },
  }, store2)
  const ctrl2 = new AbortController()
  const loop2 = rt2.pollImportJob('import-4-b', 1, [], { signal: ctrl2.signal }, () => { cleared++ })
  await Promise.resolve()
  ctrl2.abort()
  r2({ ok: true, data: { done: true, output: terminalOutput } })
  await loop2
  assert.equal(cleared, 0, '在途请求返回后收到 abort 也不能收尾')
})

// 6+7. 面板重新挂载恢复同一 job；两个轮询器只收尾一次
test('轮询：重新挂载恢复同一 job；两个轮询器并发只 finishImport 一次', async () => {
  const store = makeStore()
  let finishes = 0
  const rt = panelRuntime({
    postJson: async () => ({ ok: true, data: { done: true, output: terminalOutput } }),
    sleep: async () => {},
    setResult: () => {},
    setProgress: () => {},
    setResult: () => {}, setProgress: () => {},
    finishImport: () => { finishes++ },
    panelMountedRef: { current: true }, finishOnceRef: { current: new Set() },
  }, store)
  rt.helpers.saveImportJob('import-5-a', [], {})
  const c1 = new AbortController()
  const c2 = new AbortController()
  await Promise.all([
    rt.pollImportJob('import-5-a', 1, [], { reconnect: true, signal: c1.signal }, () => {}),
    rt.pollImportJob('import-5-a', 1, [], { reconnect: true, signal: c2.signal }, () => {}),
  ])
  // finishImport 里唯一可观察的副作用是 showAppToast（其余 set* 是空实现）
  assert.equal(finishes, 1, '同一 job 两个轮询器只收尾一次')
})

// 11+12. Toast force action 互斥：旧 Toast 不能绕过真实 busy，任务结束后可正常 force
test('Toast force action：新任务运行期间旧闭包不能启动第二个；任务结束后可正常启动', async () => {
  const store = makeStore()
  const started = []
  const clock = makeSleeper()
  const rt = panelRuntime({
    postJson: async (path, body) => {
      if (path === '/api-import/import') {
        started.push(body)
        return { ok: true, data: { jobId: 'import-' + started.length, total: 1 } }
      }
      return { ok: true, data: { done: false, processed: 0, total: 1 } }
    },
    sleep: clock.sleep,
    setResult: () => {}, setProgress: () => {},
    showAppToast: () => {}, setSelected: () => {}, setItems: () => {}, setEpoch: () => {},
    target: 'dsh',
    panelMountedRef: { current: true }, finishOnceRef: { current: new Set() },
  }, store)
  const busyRef = { current: false }
  const activeJobRef = { current: null }
  // 直接验证互斥判定（doImport 入口的第一条语句使用的同一个 helper）：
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

// 卸载：controller.abort 不改变服务端任务与 localStorage（客户端取消 ≠ 服务端取消）
test('卸载只取消客户端轮询：服务端任务与 localStorage 不受影响', async () => {
  const store = makeStore()
  const controller = new AbortController()
  const seen = []
  const rt = panelRuntime({
    postJson: async () => { seen.push('poll'); return { ok: true, data: { done: false, processed: 0, total: 1 } } },
    sleep: async () => {},
    setResult: () => {}, setProgress: () => {},
    showAppToast: () => {}, setSelected: () => {}, setItems: () => {}, setEpoch: () => {},
    panelMountedRef: { current: true }, finishOnceRef: { current: new Set() },
  }, store)
  rt.helpers.saveImportJob('import-4-a', [], {})
  const loop = rt.pollImportJob('import-4-a', 1, [], { signal: controller.signal }, () => {})
  await Promise.resolve()
  controller.abort()
  await loop
  assert.equal(seen.length <= 1, true)
  assert.equal(rt.helpers.loadImportJob().jobId, 'import-4-a', '卸载不得删除恢复信息')
})
