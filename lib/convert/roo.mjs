// lib/convert/roo.mjs — Roo Code 任务转写 → DSH 会话（纯函数，复用 Cline 转换器）
//
// Roo Code（VS Code 扩展 rooveterinaryinc.roo-cline）是 Cline 的 fork，任务目录与转写格式
// 与 Cline 旧版同构：
//   <globalStorage>/tasks/<taskId>/api_conversation_history.json  转写（数组，Cline 形状）
//   <globalStorage>/tasks/<taskId>/history_item.json              元数据（id/ts/task/workspace）
// 转写解析因此全量复用 lib/convert/cline.mjs 的 legacyTask 分支；本模块只处理 Roo 自己的
// 三处差异（deja-vu roo.go / roo_legacy.go 同口径，2026-11-02 核实）：
//
// 1. isTruncationMarker / isSummary 两个标记轮
//    前者是滑动窗口的占位提示（"[Sliding window truncation: N messages hidden …]"），
//    后者是自动压缩生成的摘要轮。两者都不是人的话：占位轮留着会被当成一条用户提问，
//    摘要轮留着会在中间插一条假的助手轮。Roo 只压缩「模型可见范围」、转写文件仍保全量
//    历史，所以剔除它们不丢内容。
//
// 2. <task> 包裹
//    Roo 把人类的话包在 <task>…</task> 里（Cline 旧版存的是裸文本），不剥会把标签
//    当正文读进提示词。
//
// 3. XML 时代（整个任务没有任何 tool_use / tool_result 块）
//    那时工具结果是**文本里的 XML**："[tool] Result: …" 段落是工具打印的，人写的话在
//    <feedback>…</feedback> 里，或作为回答类工具（ask_followup_question /
//    attempt_completion）的正文。文本原样进提示词会把工具输出当成人话——这里按
//    deja-vu rooUserTurn 的口径把两者拆开，只把人的话留下。

import { convertClineJson } from './cline.mjs'
import { stripSystemReminders } from './inject.mjs'
import { skipResult } from './util.mjs'

/** <...>/tasks/<id>/api_conversation_history.json → 同目录的 history_item.json */
export function rooHistoryItemPath(apiPath) {
  const p = String(apiPath).replace(/[\\/]+$/, '')
  const sep = p.includes('\\') ? '\\' : '/'
  return p.replace(/[\\/][^\\/]*$/, '') + sep + 'history_item.json'
}

/** history_item.json → 对象；缺失 / 非 JSON / 非对象 → null（调用方回退首问标题）。 */
export function parseRooHistoryItem(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

/** history_item 的 task 字段常是整段任务描述，标题取首行（deja firstLineTrim 同口径）。 */
export function rooTaskTitle(item) {
  if (!item || typeof item.task !== 'string') return ''
  const first = item.task.split(/\r?\n/, 1)[0] || ''
  return first.trim()
}

/** Roo 的占位/摘要轮判定：两个标记任一为 true 即剔除。 */
function isRooBookkeepingTurn(turn) {
  return !turn || typeof turn !== 'object' || turn.isTruncationMarker === true || turn.isSummary === true
}

const ROO_TASK_WRAP = /<task>([\s\S]*?)<\/task>/
const ROO_RESULT_HEADER = /^\[([a-z_]+)(?: for '[^']*')?\] Result:\s*/
const ROO_ANSWER_TOOLS = new Set(['ask_followup_question', 'attempt_completion'])
const ROO_FEEDBACK = /<feedback>\s*([\s\S]*?)\s*<\/feedback>/

/**
 * 剥掉 Roo 的两层壳：系统注入块（<system-reminder>…</system-reminder>，Roo 每次提问都带
 * 一大段环境信息）与 <task> 包裹（人类的话在标签里，Cline 侧没有这层）。
 * 只有 <task> 时剥它；没有 <task> 时保留其余正文（剥完注入块即止）。
 */
export function unwrapRooTask(text) {
  const stripped = stripSystemReminders(String(text))
  const m = ROO_TASK_WRAP.exec(stripped)
  if (!m) return stripped.trim()
  const before = stripped.slice(0, m.index)
  const after = stripped.slice(m.index + m[0].length)
  return (before + m[1] + after).trim()
}

/** 整个任务有没有原生工具块；没有 → XML 时代（工具结果在文本里）。 */
function isRooXmlEra(turns) {
  for (const turn of turns) {
    const blocks = turn && Array.isArray(turn.content) ? turn.content : []
    for (const block of blocks) {
      if (block && (block.type === 'tool_use' || block.type === 'tool_result')) return false
    }
  }
  return true
}

/**
 * XML 时代：把一段 user 文本拆成「工具打印的」与「人写的」。
 * 命中 "[tool] Result:" 的段落算工具输出（其中 <feedback> 是人写的，单独取出）；
 * 回答类工具（ask_followup_question / attempt_completion）的正文算人写的。
 */
function rooHumanWordsFromXmlText(text) {
  const parts = []
  let rest = String(text)
  let guard = 0
  while (rest && guard < 50) {
    guard += 1
    const m = ROO_RESULT_HEADER.exec(rest)
    if (!m) {
      const head = rest.split(/\n\s*\n/, 1)[0] || ''
      if (head.trim()) parts.push(head.trim())
      break
    }
    const before = rest.slice(0, m.index)
    if (before.trim()) parts.push(before.trim())
    rest = rest.slice(m.index + m[0].length)
    if (ROO_ANSWER_TOOLS.has(m[1])) {
      // 回答类工具：正文就是人的答复，算人写的话
      const next = rest.search(/\n\s*\[([a-z_]+)(?: for '[^']*')?\] Result:/)
      const chunk = next >= 0 ? rest.slice(0, next) : rest
      if (chunk.trim()) parts.push(chunk.trim())
      rest = next >= 0 ? rest.slice(next) : ''
      continue
    }
    // 工具输出段：其中的 <feedback> 是人写的（批准 / 否定 / 补充）
    const next = rest.search(/\n\s*\[([a-z_]+)(?: for '[^']*')?\] Result:/)
    const chunk = next >= 0 ? rest.slice(0, next) : rest
    const fb = ROO_FEEDBACK.exec(chunk)
    if (fb && fb[1].trim()) parts.push(fb[1].trim())
    rest = next >= 0 ? rest.slice(next) : ''
  }
  return parts.join('\n').trim()
}

/** user 轮的文本块 → 人写的话（XML 时代拆工具输出，其余时代只剥 <task>）。 */
function rooUserText(blocks, xmlEra) {
  const out = []
  for (const block of blocks) {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') continue
    const text = xmlEra ? rooHumanWordsFromXmlText(block.text) : block.text
    if (!text.trim()) continue
    const unwrapped = unwrapRooTask(text)
    if (unwrapped.trim()) out.push(unwrapped)
  }
  return out.join('\n\n')
}

/** 把 Roo 的轮数组规范化成 Cline 转换器认识的形状。 */
function normalizeRooTurns(turns) {
  const xmlEra = isRooXmlEra(turns)
  return turns.map((turn) => {
    if (!turn || turn.role !== 'user' || !Array.isArray(turn.content)) return turn
    const blocks = turn.content
    const hasToolResult = blocks.some((b) => b && b.type === 'tool_result')
    if (hasToolResult) return turn
    const text = rooUserText(blocks, xmlEra)
    if (!text) return turn
    return { ...turn, content: [{ type: 'text', text }] }
  })
}

/**
 * Roo Code 任务转写（api_conversation_history.json）→ DSH 会话。
 * @param {string} raw 文件原文（JSON 数组）
 * @param {object} args 同 convertClineJson；legacyTask 由本模块强制置 true
 */
export function convertRooJson(raw, args = {}) {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return skipResult('not a Roo Code task (invalid JSON)', { skipped: 1 })
  }
  if (!Array.isArray(parsed)) {
    return skipResult('not a Roo Code task (expected a message array)', { skipped: 1 })
  }
  const kept = parsed.filter((turn) => !isRooBookkeepingTurn(turn))
  const normalized = normalizeRooTurns(kept)
  return convertClineJson(JSON.stringify(normalized), { ...args, legacyTask: true })
}
