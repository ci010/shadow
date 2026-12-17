import assert from 'node:assert/strict'
import test from 'node:test'
import { i18n } from './i18n.ts'
import { formatWorkflowSchedule, scheduleDetails, scheduleOutcome, scheduleRunDetails } from './workflow-schedule.ts'
import { parseWorkflows, workflowTargetSession, type WorkflowDefinition, type WorkflowRun } from './workflows.ts'

test('intervals choose the largest exact unit and daily cron preserves wall time, in both locales', () => {
  try {
    i18n.global.locale.value = 'zh-CN'
    for (const [input, expected] of [['every 1800000ms','每30分钟'],['every60s','每1分钟'],['every 2h','每2小时'],['every 12h','每12小时'],['every 3d','每3天'],['every 90s','每90秒'],['every 1500ms','每1500毫秒'],['0 3 * * *','每天03:00']]) assert.equal(formatWorkflowSchedule(input!), expected)
    i18n.global.locale.value = 'en'
    assert.equal(formatWorkflowSchedule('every 60s'), 'Every 1 minute')
    assert.equal(formatWorkflowSchedule('every 120m'), 'Every 2 hours')
    assert.equal(formatWorkflowSchedule('0 3 * * *'), 'Daily at 03:00')
    for (const input of ['0 9 * * 1','*/15 1-5 * * 1,3','every 0s','every 1.5h','60 24 * * *','every 999999999999999999d']) assert.equal(formatWorkflowSchedule(input), input)
  } finally { i18n.global.locale.value = 'en' }
})
test('only explicit fixed targets get node links, never workflow IDs or fresh policy guesses', () => {
  const definition: WorkflowDefinition = { id:'not-a-session', revision:1, enabled:true, owner:'web:owner', source:{kind:'schedule',id:'clock'},nodes:[] }
  assert.equal(workflowTargetSession({kind:'schedule-action', action:'session',job:{target:{sessionId:'web:fixed'}}},definition),'web:fixed')
  assert.equal(workflowTargetSession({kind:'inbox'},definition),'web:owner')
  for (const node of [{kind:'schedule-action',action:'agent',job:{session:'fresh'}},{kind:'schedule-action',action:'program',job:{source:'learning'}},{kind:'record'},{kind:'host-action'}]) assert.equal(workflowTargetSession(node,definition),undefined)
})

function scheduled(job: Record<string, unknown>): WorkflowDefinition {
  return { id: 'daily', revision: 1, enabled: true, source: { kind: 'schedule', id: 'clock' },
    nodes: [{ kind: 'schedule-action', action: 'agent', job: { id: 'daily', schedule: '0 9 * * *', ...job } }] }
}
const values = (rows: ReturnType<typeof scheduleDetails>) => Object.fromEntries(rows.map(({ label, value }) => [label, value]))

test('current schedule uses live timing; admitted settings never borrow the current clock or target overrides', () => {
  const source = { kind: 'schedule', id: 'clock', enabled: true, nextAt: Date.parse('2030-01-01T01:00:00Z'), timezone: 'Asia/Shanghai', timingKind: 'cron' }
  const fresh = scheduled({ session: 'fresh', model: 'provider/model', folderId: 'folder', timeoutMs: 2500, maxInferenceRequests: 3, maxToolCalls: 0,
    task: 'Check CI', originSessionId: 'web:origin', notification: { mode: 'on-change' }, attention: { mode: 'auto', criteria: 'Release blocked' } })
  const rows = values(scheduleDetails(fresh, source))
  assert.equal(rows['Time zone'], 'Asia/Shanghai')
  assert.match(rows['Next run'], /9:00:00/)
  assert.equal(rows.Model, 'provider/model')
  assert.equal(rows['Reasoning effort'], 'Inherited')
  assert.equal(rows.Workspace, 'folder')
  assert.equal(rows['Run timeout'], '2,500 ms')
  assert.equal(rows['Maximum inference requests'], '3')
  assert.equal(rows['Maximum tool calls'], '0')
  assert.equal(rows['Notification target'], 'web:origin')
  assert.equal(rows['Attention policy'], 'Automatic')
  assert.equal(rows['Attention criteria'], 'Release blocked')
  assert.equal(values(scheduleDetails(fresh, { ...source, enabled: false }))['Next run'], 'Paused')
  const fixed = scheduled({ target: { sessionId: 'web:t' }, model: 'ignore', reasoningEffort: 'high' })
  const admitted = values(scheduleDetails(fixed))
  assert.equal(admitted.Model, 'Set by target session')
  assert.equal(admitted['Reasoning effort'], 'Set by target session')
  assert.equal(admitted['Next run'], undefined)
  assert.equal(admitted['Time zone'], 'Server default')
  assert.equal(formatWorkflowSchedule('at 2030-01-01T01:00:00Z'), 'Once at 2030-01-01T01:00:00Z')
  assert.equal(formatWorkflowSchedule('at tomorrow'), 'at tomorrow')
})

test('admitted policy distinguishes delivery and execution; notification and failure are separate facts', () => {
  const definition = scheduled({ session: 'fresh' })
  const run: WorkflowRun = { id: 'r', workflow: definition.id, definition, timestamp: '2030-01-01T01:00:00Z', status: 'completed',
    cursor: 1, attempts: 0, nextAt: 0, started: true, observation: { data: { trigger: 'trial' } },
    output: { notification: { status: 'failed', reason: 'not-admitted' } } }
  const snapshot = { projectId: 'fixture', definitions: [definition], runs: [run] }
  assert.equal(scheduleOutcome(parseWorkflows(snapshot, 'fixture').runs[0]!), 'Execution succeeded')
  assert.equal(scheduleOutcome({ ...run, definition: scheduled({ session: 'existing', target: { sessionId: 'web:t' } }) }), 'Delivered')
  assert.equal(scheduleOutcome({ ...run, definition: scheduled({}) }), undefined)
  assert.deepEqual(values(scheduleRunDetails(run)), { Trigger: 'Trial run', 'Notification result': 'Failed · not-admitted' })
  const blocked: WorkflowRun = { ...run, status: 'blocked', output: { execution: 'budget', notification: { status: 'failed', reason: 'unsafe details' } } }
  assert.equal(scheduleOutcome(blocked), undefined)
  assert.deepEqual(values(scheduleRunDetails(blocked)), { Trigger: 'Trial run', Execution: 'Budget exhausted', 'Notification result': 'Failed' })
  assert.throws(() => parseWorkflows({ ...snapshot, runs: [{ ...run, output: { notification: { status: 'bogus' } } }] }, 'fixture'))
})

test('one-time and elapsed schedules preserve exact instants, and status stays localized', () => {
  const anchor = '2030-04-01T01:02:03+08:00'
  const definition = scheduled({ session: 'fresh', schedule: 'every 2h', intervalAnchor: anchor, reasoningEffort: 'high' })
  const rows = values(scheduleDetails(definition))
  assert.equal(rows['Interval anchor'], anchor)
  assert.equal(rows['Time zone'], undefined)
  assert.equal(rows['Reasoning effort'], 'high')
  const run: WorkflowRun = { id: 'r', workflow: definition.id, definition, timestamp: anchor, status: 'blocked', cursor: 0,
    attempts: 1, nextAt: 0, started: true, observation: { data: { trigger: 'manual' } }, output: { execution: 'timeout' } }
  try {
    i18n.global.locale.value = 'zh-CN'
    assert.equal(formatWorkflowSchedule(`at ${anchor}`), `一次性触发：${anchor}`)
    assert.deepEqual(scheduleRunDetails(run).map(row => row.value), ['手动', '已超时'])
    assert.equal(scheduleOutcome({ ...run, status: 'completed', output: { execution: 'delivered' } }), '已投递')
  } finally { i18n.global.locale.value = 'en' }
})

test('debounced existing-session runs report buffering, not delivery, with or without a receipt', () => {
  const definition = scheduled({ session: 'existing', target: { sessionId: 'web:t' }, event: { type: 'cron-tick', delivery: { urgency: 'debounce' } } })
  const run: WorkflowRun = { id: 'r', workflow: definition.id, definition, timestamp: '2030-01-01T01:00:00Z', status: 'completed',
    cursor: 1, attempts: 0, nextAt: 0, started: true, output: { sessionId: 'web:t' } }
  assert.equal(scheduleOutcome(run), 'Buffered')
  assert.equal(scheduleOutcome({ ...run, output: { execution: 'delivered' } }), 'Delivered')
  const snapshot = parseWorkflows({ projectId: 'fixture', definitions: [definition], runs: [{ ...run, output: { execution: 'buffered' } }] }, 'fixture')
  try {
    i18n.global.locale.value = 'zh-CN'
    assert.equal(scheduleOutcome(snapshot.runs[0]!), '已缓冲')
  } finally { i18n.global.locale.value = 'en' }
})
