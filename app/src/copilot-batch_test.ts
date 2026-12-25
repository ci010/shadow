import assert from 'node:assert/strict'
import test from 'node:test'
import { collectSources, currentSourceDevice, defaultSourcePath, deviceSources, runBatch, sourceCounts, type SourceDevice } from './copilot-batch.ts'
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

const saved = { sessionId: 'web:chat-example', duplicate: false, workspaceWarning: false }
test('batch pairs preview with save, retries only failures with fresh previews, and counts duplicates and warnings', async () => {
  const rows = logs()
  rows[0].workspace = file('session-state/a/workspace.yaml')
  const calls: string[] = []
  let changed = true
  const client = {
    ...browserOnly,
    async preview(log: File, source?: { sourceKey: string; workspace?: File }) {
      assert.ok(source)
      if (source.sourceKey === 'a') assert.equal(source.workspace, rows[0].workspace)
      calls.push('preview ' + source.sourceKey)
      return meta(source.sourceKey)
    },
    async save(_log: File, id: string) {
      calls.push('save ' + id)
      if (changed && id === 'b') throw new Error('preview_changed')
      return { ...saved, duplicate: id === 'a', workspaceWarning: id === 'c' }
    },
  }
  const run = () => runBatch(rows, client, new AbortController().signal, () => {})
  await run()
  assert.deepEqual(calls, ['preview a', 'save a', 'preview b', 'save b', 'preview c', 'save c'])
  assert.equal(rows[1].error, 'preview_changed')
  assert.deepEqual(sourceCounts(rows), { total: 3, imported: 1, existing: 1, failed: 1, missing: 0, partial: 0, workspaceWarnings: 1 })
  changed = false
  calls.length = 0
  await run()
  assert.deepEqual(calls, ['preview b', 'save b'])
  assert.equal(sourceCounts(rows).failed, 0)
})

test('abort during preview stops scheduling and preserves completed imports', async () => {
  const rows = logs()
  const controller = new AbortController()
  const calls: string[] = []
  await runBatch(rows, {
    ...browserOnly,
    async preview(_log, source) {
      if (source?.sourceKey === 'b') controller.abort()
      return meta(source!.sourceKey)
    },
    async save(_log, id) { calls.push(id); return saved },
  }, controller.signal, () => {})
  assert.deepEqual(calls, ['a'])
  assert.equal(sourceCounts(rows).imported, 1)
})

test('device imports retain partial recovery, skip missing logs and never set a workspace mapping', async () => {
  const rows = deviceSources('node', 'path', [
    { key: 'missing', log: false, workspace: true },
    { key: 'index', log: false, partial: true, turns: 5, workspace: false },
  ])
  await runBatch(rows, {
    async preview() { throw new Error('browser') }, async save() { throw new Error('browser') },
    async previewDevice(...args) { assert.deepEqual(args, ['node', 'path', 'index', true, false]); return meta('preview') },
    async saveDevice(...args) { assert.deepEqual(args, ['node', 'path', 'index', 'preview', true, false]); return saved },
  }, new AbortController().signal, () => {})
  assert.equal(rows[1].saved, saved)
  assert.equal(sourceCounts(rows).missing, 1)
  assert.equal(sourceCounts(rows).partial, 1)
})

test('unsupported files are reported without repeatedly uploading them alongside retryable failures', async () => {
  const rows = logs()
  const calls: string[] = []
  const client = { ...browserOnly,
    async preview(_log: File, source?: { sourceKey: string }) {
      const key = source!.sourceKey
      calls.push(key)
      throw new Error(key === 'a' ? 'unsupported_format' : key === 'b' ? 'too_large' : 'request')
    },
    async save() { throw new Error('unexpected save') },
  }
  for (let i = 0; i < 2; i++) await runBatch(rows, client, new AbortController().signal, () => {})
  assert.deepEqual(calls, ['a', 'b', 'c', 'c'])
  assert.equal(sourceCounts(rows).failed, 3)
})
