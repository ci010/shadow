import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { FolderRecord } from '../folders/contracts.ts'
import { localFolderWorkdirRef } from '../sessions/locality.ts'
import { resolveImportWorkspace } from './workspace.ts'

const local = { id: 'local-dir', name: 'repo', path: '/repo', createdAt: new Date().toISOString() }
const remote = {
  ...local, id: 'remote-dir', kind: 'remote', workdir: { version: 2, nodeId: 'child', workdirId: 'picked' },
  identity: { version: 1, rootId: 'a'.repeat(64), ancestorIds: [] },
} satisfies FolderRecord
const layer = {
  ...local, id: 'branch', kind: 'layerfs', mount: 'mount', workdir: { version: 2, nodeId: 'main', workdirId: 'mount' },
} satisfies FolderRecord
const signal = new AbortController().signal
const warning = { workspaceWarning: true }
const mainSelection = { folderId: local.id, workdir: localFolderWorkdirRef(local.id) }
const childSelection = { folderId: remote.id, workdir: remote.workdir }

function fixture(records: FolderRecord[]) {
  const calls: unknown[] = []
  return {
    calls,
    mainNodeId: () => 'main',
    folders: {
      list: () => records,
      async requireSelectionAvailable(id: string, signal?: AbortSignal) {
        calls.push([id, signal])
        const record = records.find(folder => folder.id === id)
        if (!record) throw new Error('unavailable')
        return record
      },
    },
    async register(nodeId: string, path: string, signal: AbortSignal): Promise<FolderRecord> {
      calls.push([nodeId, path, signal])
      return { ...(nodeId === 'main' ? local : remote), path }
    },
  }
}

test('explicit Project selection overrides hints and propagates validation errors', async () => {
  const options = fixture([layer, local])
  const hints = { sourceFolder: '/repo', sourceNodeId: 'main', metadataWarning: true }
  assert.deepEqual(await resolveImportWorkspace(options, { ...hints, folderId: layer.id }, signal),
    { folderId: layer.id, workdir: layer.workdir })
  await assert.rejects(resolveImportWorkspace(options, { ...hints, folderId: 'missing' }, signal), /unavailable/)
  assert.deepEqual(options.calls, [[layer.id, signal], ['missing', signal]])
})

test('device reuse validates only the matching device, never a LayerFS display path', async () => {
  const options = fixture([layer, remote, local])
  const sourceFolder = '/repo/'
  assert.deepEqual(await resolveImportWorkspace(options, { sourceNodeId: 'main', sourceFolder }, signal), mainSelection)
  assert.deepEqual(await resolveImportWorkspace(options, { sourceNodeId: 'child', sourceFolder }, signal), childSelection)
  assert.deepEqual(options.calls, [[local.id, signal], [remote.id, signal]])
  const windows = fixture([{ ...remote, path: 'C:\\Repo' }])
  assert.deepEqual(await resolveImportWorkspace(windows, { sourceNodeId: 'child', sourceFolder: 'c:/repo' }, signal), childSelection)
  assert.deepEqual(windows.calls, [[remote.id, signal]])
})

test('trusted picker receives original path and node even with a same-path Main folder', async () => {
  const options = fixture([local])
  for (const [sourceNodeId, sourceFolder] of [['child', '/repo'], ['child', 'D:\\Work Dir'], ['main', '/other']]) {
    assert.deepEqual(await resolveImportWorkspace(options, { sourceNodeId, sourceFolder }, signal),
      sourceNodeId === 'main' ? mainSelection : childSelection)
    assert.deepEqual(options.calls.pop(), [sourceNodeId, sourceFolder, signal])
  }
})

test('uploads require one exact registered host path and cannot register', async () => {
  const options = fixture([layer, remote])
  assert.deepEqual(await resolveImportWorkspace(options, { sourceFolder: '/repo' }, signal), childSelection)
  assert.deepEqual(await resolveImportWorkspace(options, { sourceFolder: '/repo/' }, signal), warning)
  assert.deepEqual(options.calls, [[remote.id, signal]])
  const ambiguous = fixture([remote, local])
  assert.deepEqual(await resolveImportWorkspace(ambiguous, { sourceFolder: '/repo' }, signal), warning)
  assert.deepEqual(ambiguous.calls, [])
})

test('unsafe and unreliable metadata never reach selection or registration', async () => {
  const options = fixture([local])
  const source = { sourceNodeId: 'main', sourceFolder: '/repo' }
  for (const patch of [{ metadataWarning: true }, { folderConflict: true }, { sourceNodeId: '' },
    ...[undefined, '/', '//server/share', 'C:/', 'C:repo', 'relative', '~/repo', '/repo/..', '/.', '/bad\0path',
      'D:\\repo\\..\\', 'C:/NUL', 'C:/a:stream', '\\\\?\\C:\\repo', '/repo\\..'].map(sourceFolder => ({ sourceFolder }))]) {
    assert.deepEqual(await resolveImportWorkspace(options, { ...source, ...patch }, signal), warning)
  }
  assert.deepEqual(options.calls, [])
})

test('unavailable, mismatched and conflicting folders degrade to warning; cancellation propagates', async () => {
  const source = { sourceFolder: '/repo', sourceNodeId: 'child' }
  const options = fixture([remote])
  options.folders.requireSelectionAvailable = async () => { throw new Error('offline') }
  assert.deepEqual(await resolveImportWorkspace(options, source, signal), warning)
  assert.deepEqual(options.calls, [])
  const empty = fixture([])
  for (const result of [local, layer, { ...remote, path: '/' }]) {
    empty.register = async () => result
    assert.deepEqual(await resolveImportWorkspace(empty, source, signal), warning)
  }
  empty.register = async () => { throw new Error('owned elsewhere') }
  assert.deepEqual(await resolveImportWorkspace(empty, source, signal), warning)
  const abort = new AbortController()
  empty.register = async () => { abort.abort(); return remote }
  await assert.rejects(resolveImportWorkspace(empty, source, abort.signal), { name: 'AbortError' })
  await assert.rejects(resolveImportWorkspace(empty, {}, abort.signal), { name: 'AbortError' })
})
