import test from 'node:test'
import assert from 'node:assert/strict'
import { computed, ref } from 'vue'
import type { FolderRecord } from '../../src/folders/contracts.ts'
import type { EditorDescriptor } from './editor-groups.ts'
import type { SidebarSession } from './folders-sidebar.ts'

function collectActiveTouchedFolderIds(activeSessionId: string, allSessions: readonly SidebarSession[]): string[] {
  if (!activeSessionId) return []
  const byId = new Map(allSessions.map(s => [s.sessionId, s]))
  const activeSession = byId.get(activeSessionId)
  const primaryFolderId = activeSession?.folderId
  const seen = new Set<string>(primaryFolderId ? [primaryFolderId] : [])
  const result: string[] = []
  const add = (folderId?: string) => {
    if (!folderId || seen.has(folderId)) return
    seen.add(folderId)
    result.push(folderId)
  }
  for (const folderId of activeSession?.touchedFolderIds ?? []) add(folderId)
  const childrenByParent = new Map<string, SidebarSession[]>()
  for (const session of allSessions) {
    if (!session.parentSessionId) continue
    const list = childrenByParent.get(session.parentSessionId)
    if (list) list.push(session)
    else childrenByParent.set(session.parentSessionId, [session])
  }
  const visited = new Set<string>([activeSessionId])
  const queue = [activeSessionId]
  for (let i = 0; i < queue.length; i++) {
    for (const child of childrenByParent.get(queue[i]!) ?? []) {
      if (visited.has(child.sessionId)) continue
      visited.add(child.sessionId)
      queue.push(child.sessionId)
      add(child.folderId)
      for (const folderId of child.touchedFolderIds ?? []) add(folderId)
    }
  }
  return result
}

function resourceIdentity(folder: FolderRecord) {
  return folder.kind === 'remote'
    ? JSON.stringify(['remote', folder.workdir.nodeId, folder.identity.rootId])
    : JSON.stringify([folder.kind ?? 'local', folder.id])
}

function computeRelatedFolders(folders: readonly FolderRecord[], conversations: readonly EditorDescriptor[]) {
  const bound = new Set(conversations.map(editor => editor.conversation?.folderId).filter((id): id is string => !!id))
  const touched = new Set(conversations.flatMap(editor => editor.conversation?.touchedFolderIds ?? []).filter((id): id is string => !!id))
  const seen = new Set<string>()
  const pick = (ids: Set<string>) => folders.filter(folder => {
    if (!ids.has(folder.id)) return false
    const identity = resourceIdentity(folder)
    if (seen.has(identity)) return false
    seen.add(identity)
    return true
  })
  return [...pick(bound), ...pick(touched)]
}

test('touched workspaces: collects descendant subagent folders, excludes primary, deduplicates deterministically', () => {
  const base = (id: string, extra: Partial<SidebarSession> = {}): SidebarSession => ({
    sessionId: id,
    label: id,
    isDirectChat: false,
    isCurrent: false,
    parentSessionId: null,
    depth: 0,
    ...extra,
  })
  const sessions: SidebarSession[] = [
    base('web:root', { folderId: 'primary', touchedFolderIds: ['touched-a', 'primary', 'touched-b'] }),
    base('task:child-1', { mode: 'task', parentSessionId: 'web:root', folderId: 'sub-1', touchedFolderIds: ['touched-b', 'sub-touched'] }),
    base('call:grandchild', { mode: 'call', parentSessionId: 'task:child-1', folderId: 'grand-1', touchedFolderIds: ['grand-touched'] }),
    base('web:unrelated', { folderId: 'other', touchedFolderIds: ['other-touched'] }),
  ]
  assert.deepEqual(
    collectActiveTouchedFolderIds('web:root', sessions),
    ['touched-a', 'touched-b', 'sub-1', 'sub-touched', 'grand-1', 'grand-touched'],
  )
})

test('relatedFolders orders primary bound folders before touched-only folders and deduplicates remote aliases', () => {
  const local = (id: string): FolderRecord => ({ id, name: id, path: `/p/${id}`, createdAt: '2026-01-01', kind: 'local' })
  const remote = (id: string, rootId: string): FolderRecord => ({
    id, name: id, path: `C:\\${id}`, createdAt: '2026-01-01', kind: 'remote',
    workdir: { version: 2, nodeId: 'node-1', workdirId: id },
    identity: { version: 1, rootId, ancestorIds: [] },
  })
  const catalog: FolderRecord[] = [
    local('touched-first-in-catalog'),
    local('primary'),
    remote('remote-primary', 'r'.repeat(64)),
    remote('remote-alias', 'r'.repeat(64)),
    local('touched-second'),
    local('unrelated'),
  ]
  const conv = ref<EditorDescriptor[]>([{
    id: 'c1', projectId: 'p', owner: 'o', label: 'C1', icon: 'i', closable: true, select() {}, close() {},
    conversation: { sessionId: 'web:1', editable: true, folderId: 'primary', touchedFolderIds: ['touched-first-in-catalog', 'remote-alias', 'touched-second', 'primary'] },
  }, {
    id: 'c2', projectId: 'p', owner: 'o2', label: 'C2', icon: 'i', closable: true, select() {}, close() {},
    conversation: { sessionId: 'web:2', editable: true, folderId: 'remote-primary' },
  }])
  const related = computed(() => computeRelatedFolders(catalog, conv.value))
  assert.deepEqual(
    related.value.map(f => f.id),
    ['primary', 'remote-primary', 'touched-first-in-catalog', 'touched-second'],
  )
})
