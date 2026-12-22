import assert from 'node:assert/strict'
import test from 'node:test'
import { collectSources, currentSourceDevice, defaultSourcePath, deviceSources, groupKey, runBatch, sourceCounts, type SourceDevice } from './copilot-batch.ts'
import { createLocalMainAdminContext, createMobileClientContext } from './installation-context.ts'
import type { Meta } from './session-imports.ts'

const browserOnly = {
  async previewDevice() { throw new Error('unexpected device preview') },
  async saveDevice() { throw new Error('unexpected device save') },
}

function file(path: string) {
  return Object.defineProperty(new File([], path.split('/').at(-1)!), 'webkitRelativePath', { value: path })
}
function meta(id: string): Meta {
  return { id, title: 'Sample', importedAt: '', count: 0, skipped: 0, incomplete: 0, truncated: 0 }
}
const logs = () => collectSources(['a', 'b', 'c'].map(key => file(`session-state/${key}/events.jsonl`)))

test('counts only nonempty session directories; retains only immediate log and workspace files', () => {
  const log = file('.copilot/session-state/a/events.jsonl')
  const workspace = file('.copilot/session-state/a/workspace.yaml')
  const rows = collectSources([
    file('.copilot/session-store.db'), file('.copilot/session-state/index.db'), file('.copilot/config.json'),
    file('other/session-state/x/events.jsonl'), file('session-state/../events.jsonl'),
    file('.copilot/session-state/a/private.json'), workspace, log,
    file('.copilot/session-state/b/checkpoints/events.jsonl'), file('.copilot/session-state/c/notes.txt'),
  ])
  assert.deepEqual(rows, [{ key: 'a', workspace, log }, { key: 'b' }, { key: 'c' }])
  assert.equal(sourceCounts(rows).missing, 2)
})

test('exact folders group together, absent and conflicting folders remain independently mappable', () => {
  const rows = logs()
  for (const row of rows) row.preview = { ...meta('same'), sourceFolder: '/repo' }
  assert.equal(new Set(rows.map(groupKey)).size, 1)
  rows[0].preview!.folderConflict = true
  rows[1].preview!.folderConflict = true
  assert.equal(new Set(rows.map(groupKey)).size, 3)
  for (const row of rows) row.preview = meta('same')
  assert.equal(new Set(rows.map(groupKey)).size, 3)
})

test('sequential preview and save preserve independent rows, retry failures only and never auto-map', async () => {
  const rows = logs()
  rows[0].workspace = file('session-state/a/workspace.yaml')
  Object.defineProperty(rows[0].log!, 'size', { value: 20 * 1024 * 1024 })
  const calls: string[] = []
  const mappings = new Map<string, string>()
  let active = false
  let fail = true
  const client = {
    ...browserOnly,
    async preview(log: File, source?: { sourceKey: string; workspace?: File }) {
      assert.equal(active, false)
      active = true
      await Promise.resolve()
      active = false
      const row = rows.find(r => r.key === source?.sourceKey)!
      assert.equal(log, row.log)
      assert.equal(source?.workspace, row.workspace)
      if (fail && row.key === 'b') throw new Error('request')
      return { ...meta(row.key), rawOnly: row.key === 'a', sourceFolder: row.key === 'c' ? undefined : '/repo' }
    },
    async save(log: File, id: string, source?: { sourceKey: string }, folderId?: string) {
      assert.equal(id, source?.sourceKey)
      assert.equal(log, rows.find(r => r.key === id)?.log)
      assert.equal(folderId, id === 'c' ? undefined : 'registered-id')
      if (fail && id === 'a') throw new Error('request')
      return { archive: rows.find(r => r.key === id)!.preview!, duplicate: id === 'b' }
    },
  }
  const run = (action: 'preview' | 'save') => runBatch(rows, action, client, new AbortController().signal, mappings, key => calls.push(key))
  await run('preview')
  assert.equal(sourceCounts(rows).failed, 1)
  fail = false
  await run('preview')
  await run('save')
  assert.deepEqual(calls, ['a', 'b', 'c', 'b'])
  mappings.set(groupKey(rows[0]), 'registered-id')
  mappings.set(groupKey(rows[2]), '')
  fail = true
  await run('save')
  fail = false
  await run('save')
  assert.deepEqual(calls.slice(4), ['a', 'b', 'c', 'a'])
  assert.deepEqual(sourceCounts(rows), { total: 3, imported: 2, existing: 1, missing: 0, partial: 0, unsupported: 1, failed: 0 })
})

test('abort ignores a late response, keeps completed work and stops scheduling', async () => {
  const rows = logs()
  const controller = new AbortController()
  const calls: string[] = []
  await runBatch(rows, 'preview', {
    ...browserOnly,
    async preview() {
      if (calls.length === 2) controller.abort()
      return meta('sample')
    },
    async save() { throw new Error('unexpected') },
  }, controller.signal, new Map(), key => calls.push(key))
  assert.deepEqual(calls, ['a', 'b'])
  assert.deepEqual(rows.map(row => !!row.preview), [true, false, false])
  assert.equal(sourceCounts(rows).failed, 0)
})

test('a changed log needs a new preview before it can be submitted again', async () => {
  const [row] = logs()
  row.preview = meta('old')
  const calls: string[] = []
  const client = {
    ...browserOnly,
    async preview() { return meta('new') },
    async save() { throw new Error('preview_changed') },
  }
  const run = (action: 'preview' | 'save') => runBatch([row], action, client,
    new AbortController().signal, new Map([[groupKey(row), '']]), key => calls.push(key))
  await run('save')
  await run('save')
  assert.deepEqual(calls, ['a'])
  assert.equal(row.error, 'preview_changed')
  await run('preview')
  assert.equal(row.preview?.id, 'new')
  assert.equal(row.error, undefined)
})


test('device defaults require an available exact installation ID and role, never a browser placeholder or fallback', () => {
  const devices: SourceDevice[] = [
    { name: 'Same', nodeId: 'server', role: 'main', available: true },
    { name: 'Same', nodeId: 'client', role: 'child', available: true },
    { name: 'Same', nodeId: 'local', role: 'main', available: true },
  ]
  const web = createLocalMainAdminContext('')
  const child = { ...web, localNodeId: 'client', mode: 'child' as const }
  assert.equal(currentSourceDevice(web, devices), '')
  assert.equal(currentSourceDevice(createMobileClientContext(''), devices), '')
  assert.equal(currentSourceDevice({ ...web, localNodeId: 'server' }, devices), 'server')
  assert.equal(currentSourceDevice(child, devices), 'client')
  assert.equal(currentSourceDevice({ ...child, localNodeId: 'server' }, devices), '')
  assert.equal(currentSourceDevice(child, devices.slice(0, 1)), '')
  devices[1].available = false
  assert.equal(currentSourceDevice(child, devices), '')
})

test('device batches pin the scan source, skip missing logs, and retry changed previews without browser uploads', async () => {
  assert.equal(defaultSourcePath, '~/.copilot/session-state')
  const rows = deviceSources('child-A', 'custom/session-state', [
    { key: 'a', log: true, workspace: true }, { key: 'b', log: false, workspace: true },
  ])
  const calls: unknown[][] = []
  let changed = false
  const client = {
    async preview() { throw new Error('unexpected file') },
    async save() { throw new Error('unexpected file') },
    async previewDevice(...args: unknown[]) {
      calls.push(args)
      return meta(changed ? 'new' : 'old')
    },
    async saveDevice(...args: unknown[]) {
      calls.push(args)
      if (!changed) {
        changed = true
        throw new Error('preview_changed')
      }
      return { archive: meta('new'), duplicate: true }
    },
  }
  const mappings = new Map<string, string>()
  const run = (mode: 'preview' | 'save') => runBatch(rows, mode, client, new AbortController().signal, mappings, () => {})
  await run('preview')
  await run('save')
  mappings.set(groupKey(rows[0]), 'registered')
  await run('save')
  await run('preview')
  await run('save')
  const source = ['child-A', 'custom/session-state', 'a']
  assert.deepEqual(calls, [
    [...source, undefined], [...source, 'old', 'registered', undefined],
    [...source, undefined], [...source, 'new', 'registered', undefined],
  ])
  assert.deepEqual(sourceCounts(rows), { total: 2, imported: 0, existing: 1, missing: 1, partial: 0, unsupported: 0, failed: 0 })
})

test('index-only sessions retain turn counts and request partial recovery for both preview and save', async () => {
  const rows = deviceSources('main-A', defaultSourcePath, [
    { key: 'indexed', log: false, workspace: false, partial: true, turns: 3 },
    { key: 'missing', log: false, workspace: false },
  ])
  assert.equal(rows[0].turns, 3)
  const calls: unknown[][] = []
  const archive = { ...meta('rebuilt'), partial: true, turns: 3 }
  const client = {
    async preview() { throw new Error('unexpected file') },
    async save() { throw new Error('unexpected file') },
    async previewDevice(...args: unknown[]) { calls.push(args); return archive },
    async saveDevice(...args: unknown[]) { calls.push(args); return { archive, duplicate: false } },
  }
  const mappings = new Map<string, string>()
  const run = (mode: 'preview' | 'save') => runBatch(rows, mode, client, new AbortController().signal, mappings, () => {})
  await run('preview')
  await run('save')
  assert.equal(rows[0].saved, undefined)
  mappings.set(groupKey(rows[0]), '')
  await run('save')
  const source = ['main-A', defaultSourcePath, 'indexed']
  assert.deepEqual(calls, [[...source, true], [...source, 'rebuilt', undefined, true]])
  assert.deepEqual(sourceCounts(rows), { total: 2, imported: 1, existing: 0, missing: 1, partial: 1, unsupported: 0, failed: 0 })
})
