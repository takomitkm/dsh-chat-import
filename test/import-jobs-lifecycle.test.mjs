// test/import-jobs-lifecycle.test.mjs — 后台导入 job 的生命周期/竞态（lib/import-jobs.mjs）
//
// 失效模式清单（每组至少一条）：
//   1. dispose 与异步 plan 完成交错 → 卸载后不得借失效 ctx 新建 job；
//   2. 指纹漏掉 cwd / 预算 / workspace 等执行语义 → 不同导入误复用同一 job；
//   3. byPath 有序计划被当成无序集合 → 顺序不同的执行计划误复用；
//   4. 取消后继续启动 next group / 归档未成功来源 → 副作用超出用户意图；
//   5. 部分成功结果不可查询 → 用户看不到已落盘的内容。
// 全部用 Deferred Promise 控制时序，不依赖固定 sleep。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createImportJobs, fingerprint, normalizedExecution } from '../lib/import-jobs.mjs'

const deferred = () => {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}
const settled = (p) => p.then(() => {}, () => {})
const tick = () => new Promise((r) => setTimeout(r, 0))

function plan({ path = '/p/a', cwd = '', budget = 100, target = 'dsh', force = false, sessionIds = ['s1'], format = 'claude' } = {}) {
  const byPath = new Map([[path, { format, sourcePath: path, sessionIds }]])
  return {
    body: { items: [{ source: 'claude-code', sourcePath: path, sessionId: sessionIds[0], cwd }], target, archiveSources: false },
    target,
    transfer: target !== 'dsh',
    transferCwd: cwd,
    byPath,
    total: 1,
    importOptions: { force, replace: false, budget, budgetSource: 'param' },
  }
}

// ── dispose 状态机 ────────────────────────────────────────────────────────────

test('dispose 后 start 拒绝，重复 dispose 幂等，已有 job 标记取消', async () => {
  const jobs = createImportJobs()
  const gate = deferred()
  const { job } = jobs.start(plan(), async (j) => { await gate.promise; return { cancelled: j.cancelled } })
  jobs.dispose()
  jobs.dispose()
  assert.equal(jobs.isDisposed(), true)
  assert.equal(jobs.get(job.id).cancelled, true)
  assert.throws(() => jobs.start(plan(), () => { throw new Error('disposed manager 不应运行 runner') }), /disposed/)
  gate.resolve()
  await settled(gate.promise)
  await tick()
  assert.equal(jobs.get(job.id).output.cancelled, true)
})

test('dispose 与异步 plan 完成竞态：await 期间卸载，完成后的 start 必须被拒绝', async () => {
  // 模拟路由：prepareImportPlan 是 await，resolve 之后才调用 start（真实事故窗口）
  const jobs = createImportJobs()
  const planGate = deferred()
  const route = (async () => {
    await planGate.promise
    return jobs.start(plan(), () => { throw new Error('失效 ctx 不应执行 runner') })
  })()
  let disposed
  try {
    jobs.dispose()
    planGate.resolve()
    await route
    assert.fail('dispose 后完成的 plan 不应成功 start')
  } catch (err) {
    disposed = err
  }
  assert.match(String(disposed), /disposed/)
  assert.equal(jobs.isDisposed(), true)
})

// ── 执行语义指纹 ──────────────────────────────────────────────────────────────

test('相同执行语义复用同一个活动 job；不同 cwd / 预算 / force 不复用', async () => {
  const jobs = createImportJobs()
  const gate = deferred()
  const first = jobs.start(plan(), async () => { await gate.promise; return { ok: true, results: [] } })
  const same = jobs.start(plan(), () => { throw new Error('相同计划不应再跑 runner') })
  assert.equal(same.created, false)
  assert.equal(same.job.id, first.job.id)
  for (const diff of [
    plan({ cwd: '/project/B' }),
    plan({ budget: 200 }),
    plan({ force: true }),
    plan({ target: 'claude' }),
  ]) {
    const created = jobs.start(diff, async () => ({ ok: true, results: [] }))
    assert.equal(created.created, true, '不同执行语义不得复用活动 job')
  }
  gate.resolve()
  await settled(gate.promise)
  await tick()
})

test('指纹纳入完整执行语义：transferCwd / byPath 顺序 / 预算钳制 / workspace 选项', () => {
  const base = plan()
  const fp = (p) => fingerprint(p)
  assert.notEqual(fp(base), fp(plan({ cwd: '/other' })), 'cwd 不同 → 导出位置不同')
  assert.notEqual(fp(base), fp(plan({ budget: 400 })), '预算不同 → 裁剪行为不同')
  assert.notEqual(fp(base), fp(plan({ sessionIds: ['s2'] })), '会话集合不同')
  assert.notEqual(fp(base), fp(plan({ format: 'codex' })), 'format 不同')
  const reordered = plan()
  reordered.byPath = new Map([
    ['/p/b', { format: 'claude', sourcePath: '/p/b', sessionIds: ['s2'] }],
    ['/p/a', { format: 'claude', sourcePath: '/p/a', sessionIds: ['s1'] }],
  ])
  assert.notEqual(fp(base), fp(reordered), 'Map 插入顺序 = 实际执行顺序，不能当无序集合')

  const withClamp = plan()
  withClamp.importOptions.budgetClampedFrom = 1_000_000
  assert.notEqual(fp(base), fp(withClamp), '预算钳制来源改变上报语义')

  const withWorkspace = plan()
  withWorkspace.importOptions = { ...withWorkspace.importOptions, workspaceMode: 'dedicated', workspaceDir: '/w', restamp: 'end' }
  assert.notEqual(fp(base), fp(withWorkspace), 'workspace 归组行为不同')

  const archive = plan()
  archive.body.archiveSources = true
  assert.notEqual(fp(base), fp(archive), '归档副作用不同')

  // 相同语义、不同原始 body 杂项不得影响指纹（不把整个 body 塞进去）
  const noisy = plan()
  noisy.body.requestId = 'ignored'
  noisy.body.extra = { anything: true }
  assert.equal(fp(base), fp(noisy), '不影响执行语义的字段应稳定忽略')
  assert.deepEqual(normalizedExecution(base).groups, [['/p/a', 'claude', ['s1']]])
})

// ── 取消后进度保留 ────────────────────────────────────────────────────────────

test('取消后的 job 仍保留部分成功的 processed/results/output（进度 API 可查）', async () => {
  // 真实 runImportGroups 的取消副作用见 index-panel.test.mjs 的路由级用例；
  // 这里只钉 job 状态机：取消不改变已落盘部分的计数与结果。
  const jobs = createImportJobs()
  const gate = deferred()
  const { job } = jobs.start(plan(), async (j) => {
    j.processed = 1
    j.results = [{ sourcePath: '/p/a', status: 'imported' }]
    await gate.promise
    return { ok: true, cancelled: j.cancelled, results: j.results }
  })
  jobs.dispose()
  gate.resolve()
  await settled(gate.promise)
  await tick()
  const done = jobs.get(job.id)
  assert.equal(done.cancelled, true)
  assert.equal(done.done, true)
  assert.equal(done.processed, 1)
  assert.deepEqual(done.results, [{ sourcePath: '/p/a', status: 'imported' }])
  assert.equal(done.output.cancelled, true)
  assert.deepEqual(done.output.results, done.results)
})

