// roo.test.mjs — Roo Code 源：转换核心 + 发现层 + import_chat 集成。
// Roo Code 是 Cline 的 fork：任务转写与 Cline 旧版同构（tasks/<id>/api_conversation_history.json），
// 元数据在任务目录内的 history_item.json。本文件覆盖 Roo 相对 Cline 的三处差异
// （<task> 包裹 / XML 时代的工具结果 / 占位与摘要轮）与发现层接线。自包含合成数据。
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { convertRooJson, parseRooHistoryItem, rooHistoryItemPath, rooTaskTitle, unwrapRooTask } from '../lib/convert/roo.mjs'
import { SOURCES } from '../lib/discovery/registry.mjs'
import { clineSource, rooSource } from '../lib/discovery/cline.mjs'
import { discoverSessions, clearScanCache, clearInflightScans } from '../lib/discovery.mjs'
import { memoryHost, FAKE_HOME as HOME, j } from './_support/discovery-host.mjs'
import { apply } from '../lib/index.mjs'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { makeCtx, chatDef } from './_support/fake-host.mjs'
import { assertEnvelopeHygiene } from './_support/envelope.mjs'
import { freshDshHome } from './_support/tmp-db.mjs'
import { hostAbs } from './_support/host-path.mjs'

beforeEach(() => {
  process.env.DSH_HOME = freshDshHome('dsh-home-')
  clearScanCache()
  clearInflightScans()
})

const TASK_ID = 'roo-task-0001'
const TS = 1787131157250

function userTurn(text, extra = {}) {
  return { id: 'u', ts: TS, role: 'user', content: [{ type: 'text', text }], ...extra }
}
function assistantTurn(text, extra = {}) {
  return { id: 'a', ts: TS + 1, role: 'assistant', content: [{ type: 'text', text }], ...extra }
}

// ---- 纯函数 ----

test('history_item 路径与解析：任务目录内、容错', () => {
  assert.equal(
    rooHistoryItemPath('/g/tasks/t1/api_conversation_history.json'),
    '/g/tasks/t1/history_item.json',
  )
  assert.equal(rooHistoryItemPath('C:\\g\\tasks\\t1\\api_conversation_history.json'), 'C:\\g\\tasks\\t1\\history_item.json')
  assert.equal(parseRooHistoryItem('{"id":"t1","ts":1,"task":"标题","workspace":"/w"}').workspace, '/w')
  assert.equal(parseRooHistoryItem('not json'), null)
  assert.equal(parseRooHistoryItem('[]'), null)
  assert.equal(parseRooHistoryItem(''), null)
})

test('标题取 task 首行（deja firstLineTrim 同口径）', () => {
  assert.equal(rooTaskTitle({ task: '第一行\n第二行' }), '第一行')
  assert.equal(rooTaskTitle({ task: '   ' }), '')
  assert.equal(rooTaskTitle(null), '')
})

test('<task> 包裹与系统注入块都剥掉（只剩人写的话）', () => {
  assert.equal(unwrapRooTask('<task>问一句</task>'), '问一句')
  assert.equal(
    unwrapRooTask('<system-reminder>环境</system-reminder><task>真问题</task>'),
    '真问题',
  )
  assert.equal(unwrapRooTask('没有包裹的正文'), '没有包裹的正文')
})

// ---- 转换 ----

test('现代形态：<task> 剥离、占位轮与摘要轮剔除', () => {
  const raw = JSON.stringify([
    userTurn('<system-reminder data-role="user-context">env</system-reminder><task>帮我改配置</task>'),
    assistantTurn('好的'),
    userTurn('[Sliding window truncation: 3 messages hidden]', { isTruncationMarker: true }),
    assistantTurn('## Conversation Summary\n压缩摘要', { isSummary: true }),
  ])
  const out = convertRooJson(raw, { clineId: TASK_ID })
  assert.equal(out.turns.length, 1)
  assert.equal(out.turns[0].prompt, '帮我改配置')
  assert.equal(out.turns[0].steps.length, 1)
  assert.equal(out.turns[0].steps[0].content[0].text, '好的')
})

test('XML 时代：工具输出剔除，只留人写的话（<feedback> 与回答类工具）', () => {
  const raw = JSON.stringify([
    userTurn('[read_file] Result: 工具打印的文件内容\n<feedback>把这段删掉</feedback>'),
    assistantTurn('已删除'),
    userTurn('[ask_followup_question] Result: 还要改哪里？'),
  ])
  const out = convertRooJson(raw, { clineId: TASK_ID })
  assert.equal(out.turns.length, 2)
  assert.equal(out.turns[0].prompt, '把这段删掉')
  assert.equal(out.turns[1].prompt, '还要改哪里？')
})

test('非法输入：非 JSON / 非数组 → 跳过并计数', () => {
  const bad = convertRooJson('not json', { clineId: TASK_ID })
  assert.equal(bad.skipped, 1)
  const notArray = convertRooJson('{"a":1}', { clineId: TASK_ID })
  assert.equal(notArray.skipped, 1)
})

// ---- 注册与发现层 ----

test('注册表含 roo，且与 cline 的路径判据互斥', () => {
  assert.ok(SOURCES.some((s) => s.format === 'roo'))
  const rooPath = '/g/rooveterinaryinc.roo-cline/tasks/t1/api_conversation_history.json'
  const clinePath = '/g/saoudrizwan.claude-dev/tasks/t1/api_conversation_history.json'
  assert.equal(rooSource.matchFile(rooPath), 'only')
  assert.equal(clineSource.matchFile(rooPath), false)   // Roo 路径不让给 Cline
  assert.equal(clineSource.matchFile(clinePath), 'only')
  assert.equal(rooSource.matchFile(clinePath), false)
})

test('发现层：读 history_item.json 取标题 / 项目 / 时间', async () => {
  const root = join(HOME, 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline')
  const taskDir = join(root, 'tasks', TASK_ID)
  const api = join(taskDir, 'api_conversation_history.json')
  const files = new Map([
    [root, { type: 'dir' }],
    [join(root, 'tasks'), { type: 'dir' }],
    [taskDir, { type: 'dir' }],
    [api, {
      type: 'file',
      mtimeMs: 1786000002000,
      text: JSON.stringify([userTurn('<task>重构这个模块</task>'), assistantTurn('好')]),
    }],
    [join(taskDir, 'history_item.json'), {
      type: 'file',
      mtimeMs: 1786000002000,
      text: j({ id: TASK_ID, ts: TS, task: '重构这个模块\n更多细节', workspace: '/home/u/demo' }),
    }],
  ])
  const { sessions, total } = await discoverSessions({
    path: root, format: 'roo', host: memoryHost(files), imports: {},
  })
  assert.equal(total, 1)
  const s = sessions[0]
  assert.equal(s.format, 'roo')
  assert.equal(s.sessionId, TASK_ID)
  assert.equal(s.title, '重构这个模块')   // 首行
  assert.equal(s.project, 'demo')         // workspace basename
  assert.equal(s.cwd, '/home/u/demo')
  assert.equal(s.createdAt, TS)
})

test('发现层：路径自拒（非 Roo 根返回空）', async () => {
  const files = new Map([[join(HOME, 'elsewhere'), { type: 'dir' }]])
  const { total } = await discoverSessions({
    path: join(HOME, 'elsewhere'), format: 'roo', host: memoryHost(files), imports: {},
  })
  assert.equal(total, 0)
})

// ---- import_chat 集成 ----

test('import_roo 单文件导入：落盘、标题前缀 Roo Code、返回值符合 schema', async () => {
  const src = hostAbs('D:/demo/roo/tasks/') + TASK_ID + '/api_conversation_history.json'
  const { ctx, persistence } = makeCtx({ [src]: JSON.stringify([
    userTurn('<task>修一下构建</task>'),
    assistantTurn('好'),
  ]) })
  apply(ctx)
  const def = chatDef(ctx, 'roo')
  const value = await def.execute({ path: src })

  assert.equal(value.mode, 'single')
  assert.equal(value.sessionId, 'import-' + TASK_ID)
  assert.equal(value.turns, 1)
  assert.deepEqual(validateJsonSchemaValue(def.output.schema, value), [])

  const saved = persistence.sessions.get('import-' + TASK_ID)
  assert.ok(saved)
  assert.equal(saved.events.at(-1).type, 'session/title')
  assert.match(saved.events.at(-1).data.title, /^Roo Code · /)
  assert.ok(saved.events.every((e, i) => e.seq === i))
  assertEnvelopeHygiene(saved.events)
})
