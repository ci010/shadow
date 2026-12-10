import assert from 'node:assert/strict'
import test from 'node:test'
import {
  FOLLOW_UP_OPTION_MIME,
  activeFollowUpOptions,
  followUpOptions,
  hasFollowUpOptionDrag,
  insertFollowUpOptionText,
  readFollowUpOptionDrag,
  startFollowUpOptionDrag,
} from './followup-options.ts'
import { messageAttachments } from './message-attachments.ts'

const idle = { streaming: false, requestBusy: false, hasActiveAsk: false, viewingHistory: false, isExecution: false }

test('activeFollowUpOptions disables options only after a real user reply', () => {
  const first = { role: 'assistant', attachmentBody: messageAttachments('Done.\n\nOPTION: Run tests\nOPTION: Ship it') }
  const second = { role: 'user', attachmentBody: messageAttachments('Run tests') }
  const third = { role: 'assistant', attachmentBody: messageAttachments('Tests passed.\n\nOPTION: Commit\nOPTION: Inspect diff') }

  assert.deepEqual(activeFollowUpOptions([first], 0, idle), ['Run tests', 'Ship it'])
  assert.equal(activeFollowUpOptions([first, second], 0, idle), undefined)
  assert.equal(activeFollowUpOptions([first, second, third], 0, idle), undefined)
  assert.deepEqual(activeFollowUpOptions([first, second, third], 2, idle), ['Commit', 'Inspect diff'])
})

test('activeFollowUpOptions stays interactive when non-user messages arrive after the options', () => {
  const first = { role: 'assistant', attachmentBody: messageAttachments('Ready.\n\nOPTION: Continue\nOPTION: Stop') }
  const backgroundEvent = { role: 'user', isSystemEvent: true, attachmentBody: messageAttachments('Background task finished') }
  const peerMessage = { role: 'user', sessionSource: { id: 'sub:1' }, attachmentBody: messageAttachments('Subagent update') }
  const assistantNotice = { role: 'assistant', attachmentBody: messageAttachments('Background task completed.') }

  assert.deepEqual(activeFollowUpOptions([first, backgroundEvent], 0, idle), ['Continue', 'Stop'])
  assert.deepEqual(activeFollowUpOptions([first, backgroundEvent, peerMessage, assistantNotice], 0, idle), ['Continue', 'Stop'])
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

test('follow-up option drag helpers round-trip option text and append cleanly into composer input', () => {
  const store = new Map<string, string>()
  const data = {
    effectAllowed: 'none' as DataTransfer['effectAllowed'],
    get types() { return Array.from(store.keys()) },
    setData(type: string, value: string) { store.set(type, value) },
    getData(type: string) { return store.get(type) ?? '' },
  }

  assert.equal(startFollowUpOptionDrag(data, '检查 git diff'), true)
  assert.equal(data.effectAllowed, 'copy')
  assert.equal(hasFollowUpOptionDrag(data), true)
  assert.equal(store.get(FOLLOW_UP_OPTION_MIME), '检查 git diff')
  assert.equal(readFollowUpOptionDrag(data), '检查 git diff')

  assert.deepEqual(insertFollowUpOptionText('', '检查 git diff'), { text: '检查 git diff', caret: '检查 git diff'.length })
  assert.deepEqual(insertFollowUpOptionText('先做这个', '检查 git diff'), { text: '先做这个\n检查 git diff', caret: '先做这个\n检查 git diff'.length })
  assert.deepEqual(insertFollowUpOptionText('先做这个 ', '检查 git diff'), { text: '先做这个 检查 git diff', caret: '先做这个 检查 git diff'.length })
})
