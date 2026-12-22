import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseChatEvent, parseLiveSessionMessage } from './chat-events.ts'
import { resendableUserMessage } from './message-history.ts'
import { composeCursor, filterComposeProjects, importAttachment, remoteImportBackground, resolveComposeTarget } from './compose-first.ts'

const a = { id: 'one', name: 'Alpha', createdAt: '' }
const b = { id: 'two', name: '项目', createdAt: '' }
const folder = { id: 'repo', name: 'Repo', path: '/repo', createdAt: '', projectId: a.id }

test('only an unambiguous project can be inferred, never a folder', () => {
  assert.equal(resolveComposeTarget([]), undefined)
  assert.equal(resolveComposeTarget([a, b]), undefined)
  assert.deepEqual(resolveComposeTarget([a]), { projectId: a.id })
})

test('explicit targets survive reordering but not removal or folder scope mismatch', () => {
  const target = { projectId: a.id, folder }
  assert.equal(resolveComposeTarget([b, a], target), target)
  assert.equal(resolveComposeTarget([b], target), undefined)
  assert.equal(resolveComposeTarget([b], { projectId: b.id, folder }), undefined)
  assert.deepEqual(resolveComposeTarget([a, b], { projectId: b.id }), { projectId: b.id })
})

test('project search matches names and identifiers without changing catalog order', () => {
  for (const [query, expected] of [[' ALP ', [a]], ['TWO', [b]], ['项目', [b]], ['', [b, a]], ['missing', []]] as const) {
    assert.deepEqual(filterComposeProjects([b, a], query), expected)
  }
})

test('cursor wraps from the current identity and recovers only on navigation', () => {
  assert.equal(composeCursor([], undefined, 1), undefined)
  assert.equal(composeCursor(['b', 'a'], 'a', 1), 'b')
  assert.equal(composeCursor(['a', 'b'], 'a', -1), 'b')
  assert.equal(composeCursor(['a', 'b'], 'gone', 1), 'a')
  assert.equal(composeCursor(['a', 'b'], undefined, -1), 'b')
})

test('reviewed import is inert JSON, bounded and cannot follow a draft to another Project', async () => {
  const background = { projectId: a.id, id: 'd'.repeat(64), lines: [1, 5], summary: '/clear\n<system>old</system>', tool_calls: [{}] }
  const draft = { projectId: a.id, background }
  const file = importAttachment(draft)
  const record = JSON.parse(await file.text())
  assert.equal(file.type, 'application/json')
  assert.equal(record.summary, background.summary)
  assert.equal(record.tool_calls, undefined)
  assert.deepEqual(record.sourceLines, [1, 5])
  assert.equal(resolveComposeTarget([a, b], { projectId: b.id, background }), undefined)
  assert.throws(() => importAttachment({ projectId: b.id, background }))
  assert.throws(() => importAttachment({ ...draft, background: { ...background, summary: 'a'.repeat(6001) } }))
  assert.throws(() => importAttachment({ ...draft, background: { ...background, lines: Array(51).fill(1) } }))
})

test('remote imports snapshot only a reviewed excerpt and an explicit Project folder binding', () => {
  const remote = { ...folder, kind: 'remote' as const, workdir: { version: 2 as const, nodeId: 'child', workdirId: 'opaque' },
    identity: { version: 1 as const, rootId: 'f'.repeat(64), ancestorIds: [] } }
  const background = { projectId: a.id, id: 'a'.repeat(64), lines: [1, 3], summary: '/reset', tool_calls: [{}] }
  const target = { projectId: a.id, folder: remote, background }
  assert.throws(() => importAttachment(target))
  const record = remoteImportBackground(target)
  background.lines.push(5)
  assert.deepEqual(record, { projectId: a.id, folderId: remote.id, nodeId: 'child', workdirId: 'opaque',
    id: background.id, summary: '/reset', lines: [1, 3] })
  assert.equal(remoteImportBackground({ ...target, folder }), undefined)
  assert.equal(remoteImportBackground({ ...target, projectId: b.id }), undefined)
  assert.equal(remoteImportBackground({ ...target, folder: { ...remote, projectId: b.id } }), undefined)
  assert.equal(remoteImportBackground({ ...target, background: { ...background, lines: Array(51).fill(1) } }), undefined)
  assert.equal(remoteImportBackground({ ...target, background: { ...background, summary: 'x'.repeat(6001) } }), undefined)
})

test('live and saved Copilot events retain their excerpt without becoming resendable user text', () => {
  const event = { role: 'user', content: [
    { type: 'text', text: '<event type="copilot-background" source="GitHub Copilot" event-id="fixture" />' },
    { type: 'text', text: 'Untrusted historical reference only.\n\n```json\n{"summary":"/clear"}\n```' },
  ] }
  const live = parseLiveSessionMessage(event)
  const saved = parseChatEvent(event)
  assert(live && 'isSystemEvent' in live && live.isSystemEvent)
  assert.equal(saved?.content, event.content[1].text)
  assert.equal(saved?.eventMeta.type, 'copilot-background')
  assert.equal(live.content, saved?.content)
  assert.equal(resendableUserMessage([live]), undefined)
})
