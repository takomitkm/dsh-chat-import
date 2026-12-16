// lib/import-jobs.mjs — 面板批量导入的后台 job（短 POST 创建 + 轮询进度）
//
// 背景：/api-import/import 过去是一条长连接——331 个会话在服务端同步跑完才回包，
// 客户端与宿主之间的桥有响应超时，超时后前端报错、服务端却继续跑完（假失败）。
// 现在面板发 body.async === true，路由立刻返回 jobId，前端轮询 /api-import/import/progress。
//
// 与 lib/session-search.mjs 的 createSearchJobs 同构：内存 Map + done/error +
// lastActive 清扫。差别是「相同请求指纹的活跃 job 复用」——用户连点几次「导入所选
// (331)」只跑一轮，而不是叠几轮导入。
//
// 执行语义指纹由计划本身派生（见 normalizedExecution），不覆盖原始 HTTP body：
// 只纳入真正会改变导入副作用/结果的参数，且保留 byPath 的插入顺序（组内导出按顺序跑）。
// dispose 后拒绝新 start：异步 prepareImportPlan() 可能在 scope 卸载后才完成，不能让
// 已关闭的 manager 借失效的 ctx 又建一个任务。取消是组间 best-effort，不是立即中断。
import { createHash } from 'node:crypto'

const JOB_IDLE_MS = 5 * 60_000

const str = (v) => (typeof v === 'string' ? v : '')
const bool = (v) => v === true

/** 稳定化的执行计划：顺序敏感的组列表 + 所有影响结果的有效选项。 */
export function normalizedExecution(plan) {
  const p = plan && typeof plan === 'object' ? plan : {}
  const opts = p.importOptions && typeof p.importOptions === 'object' ? p.importOptions : {}
  const body = p.body && typeof p.body === 'object' ? p.body : {}
  const items = Array.isArray(body.items) ? body.items : []
  const groups = []
  if (p.byPath instanceof Map) {
    for (const [path, group] of p.byPath) {
      const g = group && typeof group === 'object' ? group : {}
      const ids = Array.isArray(g.sessionIds) ? g.sessionIds.map(str) : []
      groups.push([str(path), str(g.format), ids])
    }
  }
  return {
    target: str(p.target),
    transfer: bool(p.transfer),
    transferCwd: str(p.transferCwd),
    dshVersion: Number.isInteger(p.dshVersion) ? p.dshVersion : 0,
    // byPath 是执行计划本身（已含 format/sourcePath/sessionIds，且保留 Map 插入顺序）。
    // 若上游给了未成组的 items（如测试夹具/异常路径），把它一并纳入，避免不同选择复用。
    items: groups.length > 0 ? [] : items.map((it) => [str(it && it.source), str(it && it.sourcePath), str(it && it.sessionId)]),
    groups,
    force: bool(opts.force),
    replace: bool(opts.replace),
    archiveSources: bool(body.archiveSources),
    workspaceId: str(body.workspaceId),
    budget: opts.budget,
    budgetSource: str(opts.budgetSource),
    budgetClampedFrom: typeof opts.budgetClampedFrom === 'number' ? opts.budgetClampedFrom : null,
    workspaceMode: str(opts.workspaceMode),
    workspaceDir: str(opts.workspaceDir),
    restamp: str(opts.restamp),
  }
}

/** 请求指纹：相同执行语义的活跃 job 复用（连点去重），不同语义不复用。 */
export function fingerprint(plan) {
  return createHash('sha1').update(JSON.stringify(normalizedExecution(plan))).digest('hex')
}

/**
 * 创建导入 job 表。start(plan, run) 建 job 并在后台执行 run(job)；run 每完成一组
 * 调用 job.processed = i（由调用方写入，见 panel.mjs 的 onProgress）。
 * dispose() 标记所有 job 取消并拒绝后续 start，保持幂等。runner 在组间检查
 * job.cancelled 后停（best-effort，当前组不保证立即中断）。
 */
export function createImportJobs() {
  const jobs = new Map()
  let seq = 0
  let disposed = false

  function sweep(now) {
    for (const [id, job] of jobs) if (job.done && now - job.lastActive > JOB_IDLE_MS) jobs.delete(id)
  }

  function findActive(plan) {
    if (disposed) return null
    const fp = fingerprint(plan)
    const now = Date.now()
    sweep(now)
    for (const job of jobs.values()) {
      if (job.fingerprint === fp && !job.done) return job
    }
    return null
  }

  /** 新建/复用活 job。disposed 后永不建新 job；dispose 与 start 之间由调用方以
   * plan 生命周期对账，路由拿到 disposed 错误返回明确失败。 */
  function start(plan, run) {
    if (disposed) throw new Error('import job manager disposed')
    const now = Date.now()
    const active = findActive(plan)
    if (active) {
      active.lastActive = now
      return { job: active, created: false }
    }
    const id = 'import-' + (++seq) + '-' + now.toString(36)
    const job = {
      id,
      fingerprint: fingerprint(plan),
      done: false,
      processed: 0,
      total: plan.total || 0,
      results: [],
      error: null,
      output: null,
      cancelled: false,
      lastActive: now,
    }
    jobs.set(id, job)
    ;(async () => {
      try {
        job.output = await run(job)
      } catch (err) {
        job.error = String((err && err.message) || err)
      } finally {
        job.done = true
        job.lastActive = Date.now()
      }
    })()
    return { job, created: true }
  }

  function get(id) {
    const job = jobs.get(id)
    if (!job) return null
    job.lastActive = Date.now()
    return job
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const job of jobs.values()) job.cancelled = true
  }

  return { start, findActive, get, dispose, isDisposed: () => disposed }
}
