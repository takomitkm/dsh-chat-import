// lib/import-jobs.mjs — 面板批量导入的后台 job（短 POST 创建 + 轮询进度）
//
// 背景：/api-import/import 过去是一条长连接——331 个会话在服务端同步跑完才回包，
// 客户端与宿主之间的桥有响应超时，超时后前端报错、服务端却继续跑完（假失败）。
// 现在面板发 body.async === true，路由立刻返回 jobId，前端轮询 /import/progress。
//
// 与 lib/session-search.mjs 的 createSearchJobs 同构：内存 Map + done/error +
// lastActive 清扫。差别是「相同请求指纹的活跃 job 复用」——用户连点几次「导入所选
// (331)」只跑一轮，而不是叠几轮导入。
import { createHash } from 'node:crypto'

const JOB_IDLE_MS = 5 * 60_000

/** 请求指纹：相同 items / target / 选项视为同一个 job（连点去重）。 */
function fingerprint(plan) {
  return createHash('sha1').update(JSON.stringify({
    target: plan.target,
    force: plan.importOptions.force === true,
    replace: plan.importOptions.replace === true,
    archiveSources: plan.body.archiveSources === true,
    workspaceId: typeof plan.body.workspaceId === 'string' ? plan.body.workspaceId : '',
    items: (plan.body.items || []).map((it) => [it && it.source, it && it.sourcePath, (it && it.sessionId) || '']),
  })).digest('hex')
}

/**
 * 创建导入 job 表。start(plan, run) 建 job 并在后台执行 run(job)；run 每完成一组
 * 调用 job.processed = i（由调用方写入，见 panel.mjs 的 onProgress）。
 * dispose() 标记所有 job 取消，runner 在组间检查 job.cancelled 后停。
 */
export function createImportJobs() {
  const jobs = new Map()
  let seq = 0

  function sweep(now) {
    for (const [id, job] of jobs) if (job.done && now - job.lastActive > JOB_IDLE_MS) jobs.delete(id)
  }

  function findActive(plan) {
    const fp = fingerprint(plan)
    const now = Date.now()
    sweep(now)
    for (const job of jobs.values()) {
      if (job.fingerprint === fp && !job.done) return job
    }
    return null
  }

  function start(plan, run) {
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
    for (const job of jobs.values()) job.cancelled = true
  }

  return { start, findActive, get, dispose }
}
