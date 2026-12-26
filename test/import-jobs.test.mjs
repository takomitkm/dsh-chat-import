// test/import-jobs.test.mjs — 后台导入 job 的生命周期（lib/import-jobs.mjs）
//
// 事故背景：331 个会话的同步大 POST 在宿主桥超时后前端假报错、服务端仍跑完。
// job 表把长连接换成短请求 + 轮询；这里的用例钉住四件事：
//   1. 创建即返回、done=false → 进度可读 → done=true 带 output；
//   2. 相同请求指纹的活跃 job 复用（连点不叠加导入），跑完后不再复用；
//   3. runner 抛错进 job.error 而不是变成未捕获 rejection；
//   4. dispose 取消所有活跃 job（插件 scope 销毁时不再继续写盘）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createImportJobs } from '../lib/import-jobs.mjs'

const plan = (id = 'a') => ({
  body: { items: [{ source: 'claude-code', sourcePath: '/p/' + id }], target: 'dsh', archiveSources: false },
  target: 'dsh',
  total: 1,
  importOptions: { force: false, replace: false },
})

const tick = () => new Promise((r) => setTimeout(r, 20))

test('导入 job：创建即返回，runner 推进 processed/results，完成后带 output', async () => {
  const jobs = createImportJobs()
  let release
  const gate = new Promise((r) => { release = r })
  const { job, created } = jobs.start(plan(), async (j) => {
    j.processed = 0
    j.results = []
    await gate
    j.processed = 1
    j.results = [{ status: 'imported', sourcePath: '/p/a' }]
    return { ok: true, results: j.results }
  })
  assert.equal(created, true)
  assert.equal(jobs.get(job.id).done, false)
  assert.equal(jobs.get(job.id).processed, 0)
  release()
  await tick()
  const done = jobs.get(job.id)
  assert.equal(done.done, true)
  assert.equal(done.processed, 1)
  assert.deepEqual(done.output.results, [{ status: 'imported', sourcePath: '/p/a' }])
  assert.equal(done.error, null)
})

test('导入 job：相同指纹的活跃 job 复用，跑完后新请求另建 job', async () => {
  const jobs = createImportJobs()
  let release
  const gate = new Promise((r) => { release = r })
  const first = jobs.start(plan('x'), async () => { await gate; return { ok: true, results: [] } })
  const second = jobs.start(plan('x'), async () => { assert.fail('复用的 job 不应再跑 runner') })
  assert.equal(second.created, false)
  assert.equal(second.job.id, first.job.id)
  const other = jobs.start(plan('y'), async () => ({ ok: true, results: [] }))
  assert.equal(other.created, true, '不同 items 不复用')
  release()
  await tick()
  const third = jobs.start(plan('x'), async () => ({ ok: true, results: [] }))
  assert.equal(third.created, true, '已完成的 job 不复用')
})

test('导入 job：runner 抛错进 job.error，不变成未捕获异常', async () => {
  const jobs = createImportJobs()
  const { job } = jobs.start(plan(), async () => { throw new Error('boom') })
  await tick()
  assert.equal(jobs.get(job.id).done, true)
  assert.equal(jobs.get(job.id).error, 'boom')
})

test('导入 job：dispose 取消活跃 job（组间检查 job.cancelled 停）', async () => {
  const jobs = createImportJobs()
  let release
  const gate = new Promise((r) => { release = r })
  const { job } = jobs.start(plan(), async (j) => { await gate; return { cancelled: j.cancelled } })
  jobs.dispose()
  assert.equal(jobs.get(job.id).cancelled, true)
  release()
  await tick()
  assert.equal(jobs.get(job.id).output.cancelled, true)
})

test('导入 job：未知 jobId 返回 null（路由据此 400）', () => {
  const jobs = createImportJobs()
  assert.equal(jobs.get('no-such-job'), null)
})
