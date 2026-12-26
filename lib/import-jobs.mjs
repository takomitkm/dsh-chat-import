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
//
// requestId 幂等启动协议（与 fingerprint 正交，两者不得混为一谈）：
// - fingerprint：不同请求之间的执行语义去重——相同语义的活跃 job 复用（连点不叠加）。
// - requestId：同一个客户端请求的重试身份——「服务端已建 job、客户端丢了响应」时，
//   客户端用同一 requestId 重试拿回原 job（哪怕已完成，只要在 retention 内），runner
//   绝不二次执行；同 requestId 换语义（fingerprint 不同）是协议冲突，返回 conflict
//   （路由映射 HTTP 409），既不误复用也不另建。映射与 job 同表同节奏清扫。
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
 * 创建导入 job 表。start(plan, run, requestId?) 建 job 并在后台执行 run(job)；run 每完成
 * 一组调用 job.processed = i（由调用方写入，见 panel.mjs 的 onProgress）。
 * requestId（可选，同一客户端请求的重试身份）命中时返回原 job 且绝不重跑 runner；
 * 命中语义不符返回 { conflict: true }。start 全程同步（无 await 点）：requestId 查找、
 * fingerprint 去重与建表在同一临界区完成，并发调用不可能各建一份。
 * dispose() 标记所有 job 取消并拒绝后续 start，保持幂等。runner 在组间检查
 * job.cancelled 后停（best-effort，当前组不保证立即中断）。
 * opts.idleMs / opts.now 仅测试注入（清扫节奏与可清理性必须可验证）；默认与旧版一致。
 */
export function createImportJobs(opts = {}) {
  const idleMs = Number.isFinite(opts.idleMs) && opts.idleMs > 0 ? opts.idleMs : JOB_IDLE_MS
  const clock = typeof opts.now === 'function' ? opts.now : Date.now
  const jobs = new Map()
  // requestId → { jobId, fingerprint }：映射与 job 表同生命周期清扫（见 sweep），
  // 不允许指向已被回收的幽灵 job。
  const byRequestId = new Map()
  let seq = 0
  let disposed = false

  function sweep(now) {
    for (const [id, job] of jobs) if (job.done && now - job.lastActive > idleMs) jobs.delete(id)
    for (const [rid, ref] of byRequestId) if (!jobs.has(ref.jobId)) byRequestId.delete(rid)
  }

  function findActive(fp) {
    for (const job of jobs.values()) {
      if (job.fingerprint === fp && !job.done) return job
    }
    return null
  }

  /** 新建/复用活 job。disposed 后永不建新 job；dispose 与 start 之间由调用方以
   * plan 生命周期对账，路由拿到 disposed 错误返回明确失败。 */
  function start(plan, run, requestId) {
    if (disposed) throw new Error('import job manager disposed')
    const now = clock()
    const fp = fingerprint(plan)
    sweep(now)
    // 1. requestId 命中优先于 fingerprint 去重：这是「同一请求的重试」，不是「同语义的新请求」。
    const rid = typeof requestId === 'string' && requestId && requestId.length <= 128 ? requestId : ''
    if (rid) {
      const ref = byRequestId.get(rid)
      if (ref) {
        const job = jobs.get(ref.jobId)
        if (job) {
          // 原 job 仍在表内（含 retention 内已完成的）：语义不符是协议冲突，绝不静默复用/覆盖。
          if (job.fingerprint !== fp) return { conflict: true }
          job.lastActive = now
          return { job, created: false, replayed: true }
        }
        byRequestId.delete(rid) // 映射悬空（job 已清扫）：下面按新请求处理并覆盖映射
      }
    }
    // 2. 不同 requestId / 无 requestId：仍按执行语义指纹复用活跃 job（连点去重语义不变）。
    const active = findActive(fp)
    if (active) {
      active.lastActive = now
      if (rid) byRequestId.set(rid, { jobId: active.id, fingerprint: fp })
      return { job: active, created: false, replayed: false }
    }
    const id = 'import-' + (++seq) + '-' + now.toString(36)
    const job = {
      id,
      fingerprint: fp,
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
    if (rid) byRequestId.set(rid, { jobId: id, fingerprint: fp })
    ;(async () => {
      try {
        job.output = await run(job)
      } catch (err) {
        job.error = String((err && err.message) || err)
      } finally {
        job.done = true
        job.lastActive = clock()
      }
    })()
    return { job, created: true, replayed: false }
  }

  function get(id) {
    const job = jobs.get(id)
    if (!job) return null
    job.lastActive = clock()
    return job
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const job of jobs.values()) job.cancelled = true
  }

  return { start, get, dispose, isDisposed: () => disposed }
}
