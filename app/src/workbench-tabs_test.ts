import assert from 'node:assert/strict'
import test from 'node:test'
import { createWorkbenchConversationTabs, isChatDraftTab, isChatSessionTab } from './workbench-tabs.ts'

const folderA = { id: 'folder-a', name: 'Folder A', path: '/synthetic/a', createdAt: '2026-09-14T00:00:00Z' }
const folderB = { id: 'folder-b', name: 'Folder B', path: '/synthetic/b', createdAt: '2026-09-14T00:00:00Z' }

test('reuses the single empty draft per Project even after earlier drafts were promoted to sessions', () => {
  const store = createWorkbenchConversationTabs()
  const first = store.openDraft('p')
  assert.equal(isChatDraftTab(first), true)
  assert.equal(first.kind, 'chat-draft')

  // Promote the first draft to a session (key stays stable).
  const promoted = store.promoteDraft(first.key, 'web:chat-1')
  assert.equal(promoted, first)
  assert.equal(isChatSessionTab(promoted), true)
  assert.equal(promoted.kind, 'chat-session')
  assert.equal(promoted.sessionId, 'web:chat-1')

  // Opening a second draft allocates a new UUID-suffixed key.
  const second = store.openDraft('p')
  assert.notEqual(second.key, first.key)
  assert.equal(store.tabs.length, 2)

  // Calling openDraft repeatedly must reuse that UUID-suffixed empty draft instead of spawning duplicates.
  assert.equal(store.openDraft('p'), second)
  assert.equal(store.openDraft('p', { folder: folderA }), second)
  assert.equal(second.folder, folderA)
  assert.equal(second.draftRevision, 1)
  assert.equal(store.openDraft('p', { folder: folderB }), second)
  assert.equal(second.folder, folderB)
  assert.equal(second.draftRevision, 2)
  assert.equal(store.openDraft('p', { openRemote: true }), second)
  assert.equal(second.openRemote, true)
  assert.equal(second.folder, undefined)
  assert.equal(second.draftRevision, 3)
  assert.equal(store.tabs.length, 2)
})

test('dirty or isolated drafts are preserved and a new reusable empty draft slot is allocated on demand', () => {
  const store = createWorkbenchConversationTabs()
  const dirtyKeys = new Set<string>()
  const openKeys = new Set<string>()
  const opts = () => ({
    isOpen: (tab: { key: string }) => openKeys.has(tab.key),
    isEmpty: (tab: { key: string }) => !dirtyKeys.has(tab.key),
  })

  const first = store.openDraft('p', opts())
  openKeys.add(first.key)
  dirtyKeys.add(first.key)

  // First draft is dirty: opening a new draft creates a fresh empty slot without touching the dirty one.
  const second = store.openDraft('p', opts())
  openKeys.add(second.key)
  assert.notEqual(second.key, first.key)
  assert.equal(store.tabs.length, 2)

  // Subsequent new-draft requests reuse the single empty slot.
  assert.equal(store.openDraft('p', { ...opts(), folder: folderA }), second)
  assert.equal(store.tabs.length, 2)

  // Isolated OTIO drafts never collide with or reuse the general empty draft slot.
  const otio = store.openIsolatedOtioDraft('p', folderA, () => undefined)
  openKeys.add(otio.key)
  assert.equal(otio.isolated, true)
  assert.notEqual(otio.key, second.key)
  assert.equal(store.openDraft('p', opts()), second)

  // Closing the empty draft removes it; the next request allocates a clean draft.
  assert.equal(store.removeByKey(second.key), true)
  openKeys.delete(second.key)
  const third = store.openDraft('p', opts())
  assert.notEqual(third.key, first.key)
  assert.notEqual(third.key, otio.key)
})

test('projects stay isolated and workbenchFallback prefers open tabs over closed ones', () => {
  const store = createWorkbenchConversationTabs()
  const a = store.openSession({ projectId: 'a', sessionId: 'web:one' })
  const b = store.openDraft('b')
  const open = new Set([a.key])
  assert.equal(store.workbenchFallback('a', tab => open.has(tab.key)), a)
  assert.equal(store.workbenchFallback('b', tab => open.has(tab.key)), b)
  assert.equal(store.openDraft('a').projectId, 'a')
  assert.notEqual(store.openDraft('a').key, b.key)
})
