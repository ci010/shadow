import assert from 'node:assert/strict'
import test from 'node:test'
import { activeFollowUpOptions, followUpOptions } from './followup-options.ts'
import { messageAttachments } from './message-attachments.ts'

const idle = { streaming: false, requestBusy: false, hasActiveAsk: false, viewingHistory: false, isExecution: false }

test('activeFollowUpOptions returns options only for the latest idle assistant message', () => {
  const first = { role: 'assistant', attachmentBody: messageAttachments('Done.\n\nOPTION: Run tests\nOPTION: Ship it') }
  const second = { role: 'user', attachmentBody: messageAttachments('Run tests') }
  const third = { role: 'assistant', attachmentBody: messageAttachments('Tests passed.\n\nOPTION: Commit\nOPTION: Inspect diff') }

  assert.deepEqual(activeFollowUpOptions([first], 0, idle), ['Run tests', 'Ship it'])
  assert.equal(activeFollowUpOptions([first, second], 0, idle), undefined)
  assert.equal(activeFollowUpOptions([first, second, third], 0, idle), undefined)
  assert.deepEqual(activeFollowUpOptions([first, second, third], 2, idle), ['Commit', 'Inspect diff'])
})

test('followUpOptions preserves parsed options after content stripping and across follow-up turns', () => {
  const parsed = messageAttachments('Done.\n\nOPTION: Run tests\nOPTION: Ship it')
  const persisted = {
    role: 'assistant',
    options: parsed.options,
    attachmentBody: messageAttachments(parsed.text, parsed.paths),
  }
  const followUp = { role: 'user', attachmentBody: messageAttachments('Run tests') }

  assert.deepEqual(followUpOptions(persisted), ['Run tests', 'Ship it'])
  assert.deepEqual(activeFollowUpOptions([persisted], 0, idle), ['Run tests', 'Ship it'])
  assert.equal(activeFollowUpOptions([persisted, followUp], 0, idle), undefined)
})

test('activeFollowUpOptions hides options while running, waiting on ask, browsing history, or in read-only executions', () => {
  const latest = [{ role: 'assistant', attachmentBody: messageAttachments('Ready.\nOPTION: Proceed') }]
  assert.equal(activeFollowUpOptions(latest, 0, { ...idle, streaming: true }), undefined)
  assert.equal(activeFollowUpOptions(latest, 0, { ...idle, requestBusy: true }), undefined)
  assert.equal(activeFollowUpOptions(latest, 0, { ...idle, hasActiveAsk: true }), undefined)
  assert.equal(activeFollowUpOptions(latest, 0, { ...idle, viewingHistory: true }), undefined)
  assert.equal(activeFollowUpOptions(latest, 0, { ...idle, isExecution: true }), undefined)
})
