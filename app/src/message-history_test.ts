import assert from 'node:assert/strict'
import test from 'node:test'
import { formatMessageTime, messageTime, resendableUserMessage, messageHistoryMarkers, type HistoryMessage } from './message-history.ts'
import { parseLiveSessionMessage } from './chat-events.ts'

test('resend targets only a trailing human message and preserves its attachments', () => {
  assert.equal(resendableUserMessage([]), undefined)
  const message = { role: 'user', content: '', media: ['media:photo.png'] }
  assert.equal(resendableUserMessage([{ role: 'assistant', content: 'Previous reply' }, message]), message)
  assert.equal(resendableUserMessage([message, { role: 'assistant', content: 'Done' }]), undefined)
})

test('I/O and background notifications never become resend prompts or fallback content', () => {
  const answered = [{ role: 'user', content: 'Record a sample' }, { role: 'assistant', content: 'Saved recording.wav' }]
  for (const message of [
    { role: 'user', content: 'I/O completed', isSystemEvent: true },
    { role: 'user', content: 'exec finished', isSystemEvent: true },
    { role: 'user', content: 'Compacted history', isSummary: true },
    { role: 'user', content: 'Tool result', event: 'tool_result' },
    { role: 'tool', content: 'Output' },
    { role: 'user', content: 'Delegated handoff', sessionSource: { id: 'web:chat-admin' } },
  ]) {
    assert.equal(resendableUserMessage([...answered, message]), undefined)
    assert.equal(resendableUserMessage([message]), undefined)
  }
  assert.equal(resendableUserMessage([
    ...answered,
    { role: 'user', content: 'I/O completed', isSystemEvent: true },
    { role: 'user', content: 'exec finished', isSystemEvent: true },
  ]), undefined)
})

test('history keeps intermediate and final replies at their original chat indexes', () => {
  const messages: HistoryMessage[] = [
    { role: 'user', content: 'Start', senderName: 'Alice' },
    { role: 'assistant', content: 'Checking\n now' },
    { role: 'assistant', content: 'exec', event: 'tool_call' },
    { role: 'tool', content: 'Output', event: 'tool_result' },
    { role: 'assistant', content: ' ', reasoningContent: 'Thinking' },
    { role: 'assistant', content: '', media: ['image.png'] },
    { role: 'assistant', content: 'Error', isError: true },
    { role: 'assistant', content: 'Summary', isSummary: true },
    { role: 'command', content: 'Mode changed' },
    { role: 'assistant', content: 'Done', timestamp: '2026-09-20T01:00:00Z' },
  ]
  assert.deepEqual(messageHistoryMarkers(messages), [
    { index: 0, kind: 'user', source: 'Alice', label: 'User message', preview: 'Start', timestamp: undefined },
    { index: 1, kind: 'assistant', source: 'Assistant', label: 'Assistant message', preview: 'Checking now', timestamp: undefined },
    { index: 9, kind: 'assistant', source: 'Assistant', label: 'Assistant message', preview: 'Done', timestamp: messages[9].timestamp },
  ])
})

test('history rail excludes tools, summaries and unrelated system events while preserving indexes and times', () => {
  assert.deepEqual(messageHistoryMarkers([
    { role: 'user', content: 'First\n question', timestamp: '2026-09-10T02:00:00Z' },
    { role: 'assistant', content: 'Response' },
    { role: 'user', content: 'Scheduled event', isSystemEvent: true },
    { role: 'user', content: 'Old summary', isSummary: true },
    { role: 'tool', content: 'Tool result' },
    { role: 'user', content: 'Tool metadata', event: 'tool_result' },
    { role: 'user', content: 'Second question' },
  ]).map(({ index, preview, timestamp }) => ({ index, preview, timestamp })), [
    { index: 0, preview: 'First question', timestamp: '2026-09-10T02:00:00Z' },
    { index: 1, preview: 'Response', timestamp: undefined },
    { index: 6, preview: 'Second question', timestamp: undefined },
  ])
})

test('empty and media-only histories have honest previews without fabricated dates', () => {
  assert.deepEqual(messageHistoryMarkers([]), [])
  assert.equal(messageHistoryMarkers([{ role: 'user', content: '' }])[0].preview, 'Attachment')
  assert.equal(formatMessageTime(), 'Time unavailable')
  assert.equal(formatMessageTime('not a timestamp'), 'Time unavailable')
})

test('session events and live sender envelopes are neither navigable nor resendable', () => {
  const messages = [
    '<sender source="session" id="web:review" name="Reviewer" intent="progress"/>Checking changes',
    '<event type="subagent-complete" source="Worker" source-session-id="task:worker"/>Finished\n review',
    '<event type="message" source="Reviewer" sourceSessionId="web:review"/>A question',
    '<event type="subagent-failed" source="Legacy worker"/>',
    '<event type="heartbeat" source="scheduler"/>Wake up',
  ].map(content => {
    const parsed = parseLiveSessionMessage({ role: 'user', content, timestamp: '2026-09-20T01:00:00Z' })
    assert(parsed)
    return parsed
  })
  assert.deepEqual(messageHistoryMarkers(messages), [])
  for (const message of messages) assert.equal(resendableUserMessage([message]), undefined)
})

test('hover times use local calendar days for Today, Yesterday and older dates', () => {
  const now = new Date(2026, 8, 11, 0, 30)
  assert.equal(formatMessageTime(new Date(2026, 8, 11, 0, 0).toISOString(), now, 'en-US'), 'Today, 00:00')
  assert.equal(formatMessageTime(new Date(2026, 8, 10, 23, 48).toISOString(), now, 'en-US'), 'Yesterday, 23:48')
  assert.equal(formatMessageTime(new Date(2026, 8, 9, 12, 5).toISOString(), now, 'en-US'), 'Sep 9, 12:05')
  assert.equal(formatMessageTime(new Date(2025, 8, 9, 12, 5).toISOString(), now, 'en-US'), 'Sep 9, 2025, 12:05')
})

test('Yesterday spans month and year boundaries without assuming a fixed 24-hour offset', () => {
  const now = new Date(2027, 0, 1, 0, 1)
  assert.equal(formatMessageTime(new Date(2026, 11, 31, 23, 59).toISOString(), now, 'en-US'), 'Yesterday, 23:59')
})

test('message footers include relative calendar dates and expose the full date and timezone', () => {
  const timestamp = new Date(2026, 0, 3, 9, 7).toISOString()
  const now = new Date(2026, 0, 3, 10)
  const time = messageTime(timestamp, 'en-US', now)
  assert.equal(time.dateTime, timestamp)
  assert.equal(time.label, 'today 09:07')
  assert.match(time.title, /2026/)
  assert.match(time.title, /Jan 3/)
  assert.equal(messageTime(new Date(2026, 0, 3, 0, 0).toISOString(), 'en-US', now).label, 'today 00:00')
})

test('missing or invalid historical timestamps never turn into current time', () => {
  for (const timestamp of [undefined, '', 'invalid']) {
    const time = messageTime(timestamp)
    assert.equal(time.dateTime, undefined)
    assert.equal(time.label, 'Time unavailable')
  }
})

test('footer dates use a four-calendar-day window, full years, and localized day labels', () => {
  const now = new Date(2027, 0, 2, 0, 1)
  const label = (year: number, month: number, day: number, locale = 'en-US') =>
    messageTime(new Date(year, month, day, 23, 48).toISOString(), locale, now).label
  assert.equal(label(2027, 0, 1), 'yesterday 23:48')
  assert.equal(label(2026, 11, 31), '2 days ago 23:48')
  assert.equal(label(2026, 11, 30), '3 days ago 23:48')
  assert.equal(label(2026, 11, 29), 'Dec 29, 2026 23:48')
  assert.equal(label(2027, 0, 3), 'Jan 3, 2027 23:48')
  assert.equal(label(2027, 0, 1, 'zh-CN'), '昨天 23:48')
  assert.equal(label(2026, 11, 31, 'zh-CN'), '2天前 23:48')
  assert.equal(label(2026, 11, 29, 'zh-CN'), '2026年12月29日 23:48')
})
