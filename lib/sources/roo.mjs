// lib/sources/roo.mjs — Roo Code 任务元数据读取（host 面）
//
// Roo Code 是 Cline 的 fork，转写与任务目录同构（tasks/<taskId>/api_conversation_history.json，
// 由 convert/roo.mjs → convertClineJson 处理）。元数据位置不同：Cline 用全局
// state/taskHistory.json，Roo 把每个任务的 {id, ts, task, workspace} 写在**任务目录内**的
// history_item.json（deja-vu roo.go 的 rooHistoryItem 同源，2026-11-02 核实）。
//
// 本模块只负责读 history_item.json → 导入参数（标题 / cwd / 创建时间）；路径与解析的纯函数
// 在 convert/roo.mjs，发现层与本模块共用同一份口径。

import { clineLegacyTaskIdFromPath } from '../convert/cline.mjs'
import { parseRooHistoryItem, rooHistoryItemPath, rooTaskTitle } from '../convert/roo.mjs'

/**
 * 单任务导入参数：{ legacyTask, clineId, title?, cwd?, createdAt? }。
 * history_item 缺失/不可读时只给 id —— 标题由转换器按首问兜底。
 */
export async function rooDeriveArgs(ctx, target) {
  const p = target.displayPath || ctx.fs.processPath(target)
  const id = clineLegacyTaskIdFromPath(p)
  const args = { legacyTask: true }
  if (id) args.clineId = id
  let item = null
  try {
    item = parseRooHistoryItem(await ctx.fs.readText(await ctx.fs.resolve(rooHistoryItemPath(p))))
  } catch {
    // history_item 缺失 / 不可读：保持最小参数集，标题走首问兜底
  }
  if (!item) return args
  const title = rooTaskTitle(item)
  if (title) args.title = title
  if (typeof item.workspace === 'string' && item.workspace.trim()) args.cwd = item.workspace.trim()
  if (Number.isFinite(item.ts) && item.ts > 0) args.createdAt = item.ts
  return args
}
