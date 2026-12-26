// test/import-jobs-idempotent-routes.test.mjs — requestId 幂等启动协议（路由层真实链路）
//
// 钉住的关键场景（审查最高优先级）：
//   服务端已接受请求（job 已建、runner 已开跑）→ 响应在回路上丢失（本用例 = 客户端丢弃
//   invoke 的返回值：handler 已完整执行、job 已在服务端存在，客户端对此一无所知）→
//   客户端用同一 requestId 重发 → 服务端返回**同一个 jobId**（replayed:true）→ 导入
//   runner 全程只执行一次（以真实落盘的 DSH 会话计数为证）→ 完成后的 job 在 retention
//   内仍可按 requestId 找回原结果。
// 另有：同 requestId 换语义 → 409；无 requestId 的旧客户端与连点去重语义不变；
//       并发同 requestId 汇合到同一 job。
// 走 registerPanelRoutes 的真实路由 + invokeImportRoute（fake req/res），虚拟 fs 夹具
// 与 index-panel.test.mjs 的 REQ-41 单选导入同源（claude JSONL → 真实 imported）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.mjs'
import { registerPanelRoutes } from '../lib/panel.mjs'
import { clearScanCache } from '../lib/discovery.mjs'
import { freshDshHome } from './_support/tmp-db.mjs'
import { makeCtx } from './_support/fake-host.mjs'
import { invokeImportRoute } from './_support/index-fixtures.mjs'

// 与 index-panel.test.mjs 的 REQ-41 单选导入同一个虚拟 fs 形状（cwd 写进 meta → workspace attach）
function claudeTree(id) {
  const root = 'D:\\demo\\claude\\projects'
  const src = root + '\\proj-a\\' + id + '.jsonl'
  const content = [
    '{"sessionId":"' + id + '","type":"user","cwd":"D:\\\\demo\\\\claude-proj","message":{"role":"user","content":"帮我重构这个模块"}}',
    '{"sessionId":"' + id + '","type":"assistant","message":{"role":"assistant","content":"好"}}',
  ].join('\n')
  return { root, src, tree: { [root]: 'dir', [root + '\\proj-a']: 'dir', [src]: content } }
}

function setup(tree) {
  process.env.DSH_HOME = freshDshHome('dsh-home-reqid-')
  clearScanCache()
  const routes = []
  const ws = { register(def) { routes.push(def); return () => {} } }
  const made = makeCtx(tree)
  // apply(ctx) 内部 registerTools 填充 IMPORT_SPECS（importDiscoveryItem 的分发前提）；
  // 没有它所有导入都会以「未知格式」失败，造成「只执行一次」的假绿。
  apply(made.ctx)
  const dispose = registerPanelRoutes(made.ctx, ws, mkdtempSync(join(tmpdir(), 'dsh-reqid-reg-')))
  const invoke = async (path, body) => invokeImportRoute(routes.find((r) => r.path === path), body)
  return { persistence: made.persistence, invoke, dispose }
}

const waitDone = async (invoke, jobId, limit = 400) => {
  for (let i = 0; i < limit; i++) {
    const out = (await invoke('/api-import/import/progress', { jobId })).data
    if (out.done) return out
    await new Promise((r) => setTimeout(r, 0))
  }
  assert.fail('job 未进入终态：' + jobId)
}

test('requestId 幂等：已受理+丢响应 → 同 requestId 重发返回同一 job，导入只执行一次', async () => {
  const { root, src, tree } = claudeTree('sess-reqid-1')
  const { persistence, invoke, dispose } = setup(tree)
  const body = { items: [{ source: 'claude-code', sourcePath: src }], target: 'dsh', async: true, requestId: 'req-client-1' }

  // 服务端已受理（handler 完整执行、job 已建、runner 已开跑），客户端丢弃返回值 = 响应丢失
  await invoke('/api-import/import', body)
  assert.equal(persistence.sessions.size >= 0, true)

  // 面板重挂路径：同一 requestId 原样重发 → 必须拿回同一个 job
  const retry = await invoke('/api-import/import', body)
  assert.equal(retry.res.status, 200)
  assert.equal(retry.data.ok, true)
  assert.ok(retry.data.jobId, '重试拿到 jobId')
  assert.equal(retry.data.replayed, true, '重放必须显式可辨')
  assert.equal(retry.data.created, false, '重试不得新建')

  // 等原 job 完成；真实导入确已落盘，且只落一次
  const done = await waitDone(invoke, retry.data.jobId)
  assert.equal(done.done, true)
  assert.equal(done.output.ok, true)
  assert.deepEqual(done.output.results.map((r) => r.status), ['imported'],
    '服务端确实执行了导入（不是 failed / skipped 的假绿）')
  assert.equal(persistence.sessions.size, 1, '落盘 1 个会话（导入只执行一次）')
  const sessionId = [...persistence.sessions.keys()][0]

  // 完成后的 job 在 retention 内仍可按 requestId 找回原结果（不重跑、不另建）
  const afterDone = await invoke('/api-import/import', body)
  assert.equal(afterDone.data.jobId, retry.data.jobId, 'retention 内完成后仍返回原 job')
  assert.equal(afterDone.data.replayed, true)
  const doneAgain = await waitDone(invoke, afterDone.data.jobId)
  assert.equal(doneAgain.done, true)
  assert.equal(doneAgain.output.results[0].sessionId, sessionId, '找回的是原结果，不是重导另铸的新会话')
  assert.equal(persistence.sessions.size, 1, '导入 runner 全程只执行一次：重试后落盘会话数不变')
  void root
  await dispose()
})

test('requestId + 不同 fingerprint → 409（不误复用、不另建）', async () => {
  const a = claudeTree('sess-reqid-a')
  const b = claudeTree('sess-reqid-b')
  const { persistence, invoke, dispose } = setup({ ...a.tree, ...b.tree })
  const first = await invoke('/api-import/import', {
    items: [{ source: 'claude-code', sourcePath: a.src }], target: 'dsh', async: true, requestId: 'req-409',
  })
  assert.equal(first.data.ok, true)
  await waitDone(invoke, first.data.jobId)
  assert.equal(persistence.sessions.size, 1)
  const conflict = await invoke('/api-import/import', {
    // 同一 requestId，却换了 items（执行语义 fingerprint 不同）：协议冲突
    items: [{ source: 'claude-code', sourcePath: b.src }], target: 'dsh', async: true, requestId: 'req-409',
  })
  assert.equal(conflict.res.status, 409, '同 requestId 不同语义必须是 409')
  assert.equal(conflict.data.requestIdConflict, true)
  assert.equal(conflict.data.ok, false)
  assert.equal(persistence.sessions.size, 1, '409 不触发任何新导入')
  // 原请求不受影响：同 requestId + 原语义仍能找回原 job
  const retry = await invoke('/api-import/import', {
    items: [{ source: 'claude-code', sourcePath: a.src }], target: 'dsh', async: true, requestId: 'req-409',
  })
  assert.equal(retry.data.jobId, first.data.jobId)
  assert.equal(retry.data.replayed, true)
  await dispose()
})

test('并发同 requestId（两个 POST 同时发出）：汇合到同一 job，至多一方新建', async () => {
  const { src, tree } = claudeTree('sess-reqid-r')
  const { persistence, invoke, dispose } = setup(tree)
  const body = { items: [{ source: 'claude-code', sourcePath: src }], target: 'dsh', async: true, requestId: 'req-race' }
  const [a, b] = await Promise.all([invoke('/api-import/import', body), invoke('/api-import/import', body)])
  assert.equal(a.data.jobId, b.data.jobId, '并发同 requestId 必须汇合到同一 job')
  assert.notEqual(a.data.created && b.data.created, true, '至多一方是新建')
  const done = await waitDone(invoke, a.data.jobId)
  assert.equal(done.done, true)
  assert.deepEqual(done.output.results.map((r) => r.status), ['imported'], '真实导入发生')
  assert.equal(persistence.sessions.size, 1, '并发重试不产生重复会话')
  const retry = await invoke('/api-import/import', body)
  assert.equal(retry.data.jobId, a.data.jobId)
  await waitDone(invoke, retry.data.jobId)
  assert.equal(persistence.sessions.size, 1, '重试不新增任何落盘')
  await dispose()
})

test('旧客户端（无 requestId）与连点去重语义不变；不同 requestId 相同语义活跃期仍按指纹合并', async () => {
  const a = claudeTree('sess-reqid-c')
  const b = claudeTree('sess-reqid-d')
  const third = claudeTree('sess-reqid-c2')
  const { invoke, dispose } = setup({ ...a.tree, ...b.tree, ...third.tree })
  const items = [{ source: 'claude-code', sourcePath: a.src }]
  const legacy1 = await invoke('/api-import/import', { items, target: 'dsh', async: true })
  const legacy2 = await invoke('/api-import/import', { items, target: 'dsh', async: true })
  assert.equal(legacy2.data.jobId, legacy1.data.jobId, '无 requestId：活跃同指纹仍复用（既有语义）')
  assert.equal(legacy2.data.replayed, false, 'fingerprint 复用不冒充 requestId 重放')
  const done1 = await waitDone(invoke, legacy1.data.jobId)
  assert.deepEqual(done1.output.results.map((r) => r.status), ['imported'])

  // 两个入口各自带新 requestId、相同语义（用未导入过的 c2 会话）→ 活跃期按指纹去重
  const slow = { items: [
    { source: 'claude-code', sourcePath: third.src },
    { source: 'claude-code', sourcePath: b.src },
  ], target: 'dsh', async: true }
  const p1 = await invoke('/api-import/import', { ...slow, requestId: 'req-x' })
  const p2 = await invoke('/api-import/import', { ...slow, requestId: 'req-y' })
  assert.equal(p2.data.jobId, p1.data.jobId, '不同 requestId 相同语义：活跃指纹去重不变')
  assert.equal(p2.data.replayed, false)
  const done2 = await waitDone(invoke, p1.data.jobId)
  assert.deepEqual(done2.output.results.map((r) => r.status), ['imported', 'imported'])
  await dispose()
})
