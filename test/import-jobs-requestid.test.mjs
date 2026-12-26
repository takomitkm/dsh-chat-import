// test/import-jobs-requestid.test.mjs — requestId 幂等启动协议（lib/import-jobs.mjs 单元层）
//
// 事故形状：服务端已创建 Job、客户端却没收到响应（网络断/进程被杀）。没有幂等协议时
// 客户端重试 = 第二份任务 = 双份导入副作用。requestId 是「同一个客户端请求的重试」的
// 身份；fingerprint 是「不同请求之间的执行语义去重」——两者必须分开、不得互替。
// 失效族（每条至少一个用例）：
//   1. 同 requestId + 同语义 → 返回原 job，runner 只执行一次（含响应丢失后的重发）；
//   2. 原 job 已完成但仍在 retention 内 → requestId 找回原结果，不另建不重跑；
//   3. 同 requestId + 不同 fingerprint → conflict（路由映射 409），不得静默复用；
//   4. 不同 requestId 走原有 fingerprint 活跃去重（语义不因 requestId 而回退）；
//   5. requestId 映射与 job 清扫一致：job 被清 → 映射同清，不会指向幽灵 job；
//   6. 查找+挂接+创建在同步临界区内：连续两次同 requestId 调用不产生第二个 job；
//   7. 无 requestId 的请求行为与旧版逐字一致（兼容通道）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createImportJobs } from '../lib/import-jobs.mjs'

const plan = (id = 'a', extra = {}) => ({
  body: { items: [{ source: 'claude-code', sourcePath: '/p/' + id }], target: 'dsh', archiveSources: false, ...extra },
  target: 'dsh',
  total: 1,
  importOptions: { force: false, replace: false },
})

const tick = () => new Promise((r) => setTimeout(r, 10))
const runOnce = (tracker, runner) => async (j) => { tracker.push(1); return runner(j) }

test('同 requestId 重复 start：返回原 job、replayed 标记、runner 只执行一次', async () => {
  const jobs = createImportJobs()
  const runs = []
  let release
  const gate = new Promise((r) => { release = r })
  const first = jobs.start(plan('x'), runOnce(runs, async () => { await gate; return { ok: true, results: [] } }), 'req-1')
  // 模拟「服务端已接受、客户端没收到响应」后的原样重试
  const retry = jobs.start(plan('x'), () => { throw new Error('同 requestId 重试不得再跑 runner') }, 'req-1')
  assert.equal(retry.created, false)
  assert.equal(retry.replayed, true, 'requestId 命中要可与 fingerprint 复用区分')
  assert.equal(retry.job.id, first.job.id)
  release()
  await tick()
  assert.equal(runs.length, 1, 'runner 必须只执行一次')
})

test('requestId 命中原 job 已完成（retention 内）：返回原结果、不重跑', async () => {
  const jobs = createImportJobs()
  const runs = []
  const first = jobs.start(plan('x'), runOnce(runs, async () => ({ ok: true, results: [{ status: 'imported' }] })), 'req-2')
  await tick()
  assert.equal(jobs.get(first.job.id).done, true)
  const retry = jobs.start(plan('x'), () => { throw new Error('已完成 job 在 retention 内不得重跑') }, 'req-2')
  assert.equal(retry.replayed, true)
  assert.equal(retry.job.id, first.job.id)
  assert.equal(retry.job.done, true)
  assert.deepEqual(retry.job.output, { ok: true, results: [{ status: 'imported' }] })
  assert.equal(runs.length, 1)
})

test('同 requestId + 不同 fingerprint：返回 conflict，绝不建第二条 job 也绝不误复用', async () => {
  const jobs = createImportJobs()
  const runs = []
  const first = jobs.start(plan('x'), runOnce(runs, async () => ({ ok: true, results: [] })), 'req-3')
  await tick()
  const conflict = jobs.start(plan('y'), () => { throw new Error('conflict 时不得执行 runner') }, 'req-3')
  assert.equal(conflict.conflict, true)
  assert.equal(conflict.job, undefined, 'conflict 不能把旧 job 当结果返回')
  assert.notEqual(first.job.id, undefined)
  // conflict 不污染映射：原 requestId 仍能找回原 job
  const again = jobs.start(plan('x'), () => { throw new Error('原语义重试应命中') }, 'req-3')
  assert.equal(again.replayed, true)
  assert.equal(again.job.id, first.job.id)
})

test('不同 requestId 仍走 fingerprint 活跃去重；replayed 与 fingerprint 复用可区分', async () => {
  const jobs = createImportJobs()
  const runs = []
  let release
  const gate = new Promise((r) => { release = r })
  const first = jobs.start(plan('x'), runOnce(runs, async () => { await gate; return { ok: true, results: [] } }), 'req-a')
  // 另一入口（如同指纹的第二次点击，各自带新 requestId）→ fingerprint 活跃复用，不是 replay
  const dup = jobs.start(plan('x'), () => { throw new Error('相同活跃指纹不应新跑') }, 'req-b')
  assert.equal(dup.created, false)
  assert.equal(dup.replayed, false, 'fingerprint 复用不是 requestId 重放')
  assert.equal(dup.job.id, first.job.id)
  release()
  await tick()
})

test('requestId 映射与 job 清扫一致：job 被清后同 requestId 开新任务，不指向幽灵', async () => {
  // 注入短 retention + 可控时钟，避免真等 5 分钟
  let now = 1_000_000
  const jobs = createImportJobs({ idleMs: 1000, now: () => now })
  const runs = []
  const first = jobs.start(plan('x'), runOnce(runs, async () => ({ ok: true, results: [] })), 'req-4')
  await tick()
  assert.equal(first.job.done, true)
  // 推进时钟越过 retention：下一次任何操作触发清扫
  now += 2000
  const fresh = jobs.start(plan('x'), runOnce(runs, async () => ({ ok: true, results: [] })), 'req-4')
  assert.equal(fresh.created, true, '原 job 已清扫：requestId 不再命中，正常新建')
  assert.notEqual(fresh.job.id, first.job.id)
  assert.equal(fresh.replayed, false, '清扫后新建不得冒充重放')
  assert.equal(runs.length, 2, '清扫后是新任务，语义上重新执行')
  // 旧 jobId 已不可查（映射与表同步清）
  assert.equal(jobs.get(first.job.id), null)
})

test('同步临界区：连续两次同 requestId 调用（中间无任何 await 点）只建一个 job', async () => {
  const jobs = createImportJobs()
  const runs = []
  let release
  const gate = new Promise((r) => { release = r })
  const a = jobs.start(plan('x'), runOnce(runs, async () => { await gate; return { ok: true } }), 'req-5')
  const b = jobs.start(plan('x'), () => { throw new Error('第二次不得建 job') }, 'req-5')
  assert.equal(a.created, true)
  assert.equal(b.created, false)
  assert.equal(b.replayed, true)
  assert.equal(b.job.id, a.job.id)
  assert.equal(runs.length, 1)
  release()
  await tick()
})

test('不带 requestId：行为与旧版一致——活跃按指纹复用、完成后不复用、无 replayed 语义', async () => {
  const jobs = createImportJobs()
  let release
  const gate = new Promise((r) => { release = r })
  const first = jobs.start(plan('x'), async () => { await gate; return { ok: true, results: [] } })
  const dup = jobs.start(plan('x'), () => { throw new Error('活跃复用不应再跑') })
  assert.equal(dup.created, false)
  assert.equal(dup.job.id, first.job.id)
  release()
  await tick()
  const after = jobs.start(plan('x'), async () => ({ ok: true, results: [] }))
  assert.equal(after.created, true, '无 requestId 时完成后另建（旧语义保留）')
})

test('requestId 只在成功建 job 时挂接：disposed 后 start 抛错不留下指向空表的映射', async () => {
  const jobs = createImportJobs()
  jobs.dispose()
  assert.throws(() => jobs.start(plan('x'), () => ({}), 'req-disposed'), /disposed/)
})
