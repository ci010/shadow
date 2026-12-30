import assert from 'node:assert/strict'
import test from 'node:test'
import { parseSessionMessage } from './message-author.ts'
import { parseSessionDetails } from './session-details.ts'
import { memberReport, memberReportLabel, teamAssignment } from './team-history.ts'
import { i18n } from './i18n.ts'

const parent = 'web:coordinator'
const header = `Delegation team:${'a'.repeat(64)}. Use call for leaf work, not asynchronous delegation during this assignment. Finish with report({content, success}); no duplicate message.`
const message = { role: 'user', content: [{ type: 'text', text: `<sender id="${parent}" source="session" />` }, { type: 'text', text: `${header}\nRead **the evidence**.` }] }

test('delegation instructions stay in diagnostics; only a known coordinator envelope is projected', () => {
  const row = { role: message.role, ...parseSessionMessage(message)! }
  assert.equal(teamAssignment(row, parent), 'Read **the evidence**.')
  assert.equal(teamAssignment(row, 'web:other'), undefined)
  assert.equal(teamAssignment(row, undefined), undefined)
  assert.equal(teamAssignment({ ...row, sessionSource: undefined }, parent), undefined)
  assert.equal(teamAssignment({ ...row, content: `User quote: ${row.content}` }, parent), undefined)
  assert.equal(teamAssignment({ ...row, content: row.content.replace('Finish with report', 'Finish with another tool') }, parent), undefined)
  assert.equal(parseSessionMessage(message)?.content, `${header}\nRead **the evidence**.`)
})

test('member results distinguish accepted report, negative report and exact review outcome', () => {
  const turnId = 'e823130be986'
  const rows = [
    { role: 'assistant', content: '', event: 'tool_call', toolCallId: 'c', toolCall: { name: 'report', arguments: { success: true } } },
    { role: 'assistant', content: 'Final result accepted.', event: 'tool_result', toolCallId: 'c' },
    { role: 'assistant', content: 'Report', responseContext: { version: 1 as const, turnId, responseId: `${turnId}:1`, userInvolved: false,
      source: { kind: 'session' as const, sessionId: parent } } },
  ]
  const details = { sessionId: 'member', name: 'Member', teamParentSessionId: parent, workdir: { kind: 'local', displayPath: null },
    usage: null, usageScope: 'session', context: { usedTokens: null, windowTokens: null } }
  assert.throws(() => parseSessionDetails({ ...details, teamReviews: { [turnId]: 'accepted' } }, 'member'))
  assert.throws(() => parseSessionDetails({ ...details, teamReviews: { unknown: 'passed' } }, 'member'))
  assert.equal(memberReport(rows, 2), undefined)
  assert.equal(memberReport(rows, 2, 'other'), undefined)
  assert.equal(memberReport(rows, 2, parent), 'submitted')
  assert.equal(memberReport(rows, 2, parent, { '111111111111': 'passed' }), 'submitted')
  for (const status of ['passed', 'changes', 'blocked'] as const) {
    const { teamReviews } = parseSessionDetails({ ...details, teamReviews: { [turnId]: status } }, 'member')
    assert.equal(memberReport(rows, 2, parent, teamReviews), status)
  }
  rows[0].toolCall!.arguments.success = false
  assert.equal(memberReport(rows, 2, parent), 'failed')
  rows[1].toolCallId = 'different'
  assert.equal(memberReport(rows, 2, parent), undefined)
})

test('review labels and revision details are localized', () => {
  const old = i18n.global.locale.value
  try {
    i18n.global.locale.value = 'zh-CN'
    const row = { role: 'user', sessionSource: { id: parent }, content: `${header}\n目标\nReview criteria: 标准\nRequested changes: 修订` }
    assert.equal(teamAssignment(row, parent), '目标\n\n**验收标准**\n\n标准\n\n**修改要求**\n\n修订')
    assert.equal(memberReportLabel('passed'), '已通过验收')
    assert.equal(memberReportLabel('submitted'), '已提交结果')
  } finally { i18n.global.locale.value = old }
})
