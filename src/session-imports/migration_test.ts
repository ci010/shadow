import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { Hono } from 'hono'
import { FolderRegistry } from '../folders/registry.ts'
import { ProjectCatalog } from '../projects/catalog.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { registerSessionImports } from './routes.ts'

const file = (sourceKey: string, folder: string, log: string) => JSON.stringify({ sourceKey, workspaceYaml: `cwd: ${folder}` }) + '\n' + log
const prompt = JSON.stringify({ type: 'user.message', data: { content: 'Synthetic prompt' } })

test('confirmed Workspace reuse, remap and raw audit survive a fresh catalog and archive runtime', () => withTempWorkspace(async root => {
  const host = join(root, 'host'), projectId = 'default', home = join(root, 'fixture-home')
  const alpha = join(root, 'alpha'), beta = join(root, 'beta'), outside = join(root, 'outside')
  await Promise.all([alpha, beta, outside].map(path => mkdir(path)))
  async function mount() {
    const catalog = new ProjectCatalog(host)
    await catalog.init()
    const folders = new FolderRegistry(home, { projectId, catalog })
    await folders.init()
    const app = new Hono()
    const close = registerSessionImports(app, {
      home, projectId, available: () => true, authorize: () => true, hasFolder: id => !!folders.get(id),
    })
    const request = (path: string, body?: string, method = body ? 'POST' : 'GET') => app.request(`/api/session-imports${path}`, {
      method, body, headers: { 'X-Shadow-Import-Project': projectId,
        'Content-Type': method === 'PATCH' ? 'application/json' : 'application/x-shadow-copilot' },
    })
    return { request, close, catalog, folders }
  }
  let runtime = await mount()
  try {
    const { request, folders, catalog } = runtime
    const other = await catalog.create('Second')
    const foreign = await catalog.registerFolder(other.id, outside)
    const first = await folders.register(alpha)
    const log = [prompt, '', '{bad', JSON.stringify({ type: 'tool.execution_start', data: { cwd: '/not-a-root', toolName: 'example' } }),
      JSON.stringify({ type: 'future.record', data: '大'.repeat(70_000) }), prompt].join('\r\n')
    const files = [file('one', '/source/A', log), file('two', '/source/A', log), file('three', 'D:/source/B', prompt), file('four', '/unknown', 'future')]
    const previews = await Promise.all(files.map(async body => (await request('/preview', body)).json()))
    assert.deepEqual(previews.map(p => p.sourceFolder), ['/source/A', '/source/A', 'D:/source/B', '/unknown'])
    assert.equal(previews[3].rawOnly, true)
    assert.equal(previews[0].sourceLines, 6)
    assert.equal(folders.list().length, 1, 'preview must never register source directories')
    const second = await folders.register(beta)
    assert.equal((await folders.register(alpha)).id, first.id)
    const ids = previews.map(p => p.id)
    assert.equal(new Set(ids).size, 4)
    const commit = (i: number, folderId?: string) => request(`?previewId=${ids[i]}${folderId ? `&folderId=${folderId}` : ''}`, files[i])
    assert.equal((await commit(0, foreign.id)).status, 409)
    assert.equal((await commit(1, 'missing')).status, 409)
    assert.equal((await request(`?previewId=${ids[0]}`, file('one', '/changed', log))).status, 409)
    for (const [i, folder] of [first, first, second, undefined].entries()) {
      const result = await (await commit(i, folder?.id)).json()
      assert.equal(result.duplicate, false)
      assert.equal(result.folderId, folder?.id)
    }
    const duplicate = await (await commit(0, second.id)).json()
    assert.equal(duplicate.duplicate, true)
    assert.equal(duplicate.folderId, first.id)
    runtime.close()
    runtime = await mount()
    assert.equal(runtime.folders.list().length, 2)
    const records = (await (await runtime.request('')).json()).archives
    assert.equal(records.length, 4)
    for (const id of ids.slice(0, 2)) {
      const item = await (await runtime.request(`/${id}`)).json()
      assert.equal(runtime.folders.get(item.folderId)?.id, first.id)
      assert.deepEqual(item.events.map((e: { line: number }) => e.line), [1, 4, 6])
      let raw = '', page = 1
      for (;;) {
        const part = await (await runtime.request(`/${id}/source?page=${page}`)).json()
        assert.equal(part.startLine, raw.split('\n').length)
        raw += part.text
        if (page++ >= part.pages) break
      }
      assert.equal(raw, log)
    }
    const remap = (folderId: string | null) => runtime.request(`/${ids[0]}/workspace`, JSON.stringify({ folderId }), 'PATCH')
    assert.equal((await remap(foreign.id)).status, 409)
    assert.equal((await (await remap(second.id)).json()).folderId, second.id)
    assert.equal((await (await runtime.request(`/${ids[0]}`)).json()).folderId, second.id)
    assert.equal((await (await remap(null)).json()).folderId, undefined)
    assert.equal((await runtime.request(`/${ids[0]}`, undefined, 'DELETE')).status, 200)
    assert.equal((await runtime.request(`/${ids[0]}/source?page=1`)).status, 404)
    assert.equal((await runtime.request(`/${ids[1]}/source?page=1`)).status, 200)
  } finally { runtime.close() }
}))

test('a v1 archive remains readable and reselecting the same file restores raw data in place', () => withTempWorkspace(async home => {
  const projectId = 'default'
  const id = createHash('sha256').update(projectId).update('\0').update(prompt).digest('hex')
  const meta = { id, source: 'github-copilot-jsonl-v1', title: 'Synthetic', importedAt: '2026-01-01', count: 1, skipped: 0, truncated: 0, incomplete: 0 }
  await mkdir(join(home, 'state'))
  const db = new DatabaseSync(join(home, 'state', 'session-imports.sqlite'))
  try {
    db.exec('CREATE TABLE copilot_v1(project TEXT, id TEXT, meta TEXT, events TEXT, PRIMARY KEY(project,id))')
    db.prepare('INSERT INTO copilot_v1 VALUES (?, ?, ?, ?)').run(projectId, id, JSON.stringify(meta), '[{"kind":"user","line":1,"text":"Synthetic"}]')
  } finally { db.close() }
  const app = new Hono()
  const close = registerSessionImports(app, { home, projectId, authorize: () => true, available: () => true })
  const headers = { 'X-Shadow-Import-Project': projectId, 'Content-Type': 'text/plain' }
  const get = (suffix: string) => app.request('/api/session-imports' + suffix, { headers })
  try {
    assert.equal((await (await get('/' + id)).json()).events[0].text, 'Synthetic')
    assert.equal((await get(`/${id}/source?page=1`)).status, 404)
    const upgraded = await (await app.request('/api/session-imports?previewId=' + id, { method: 'POST', headers, body: prompt })).json()
    assert.equal(upgraded.importedAt, meta.importedAt)
    assert.equal(upgraded.duplicate, true)
    assert.equal((await (await get(`/${id}/source?page=1`)).json()).text, prompt)
    assert.equal((await (await get('')).json()).archives.length, 1)
  } finally { close() }
}))

test('large saved v2 archives upgrade from tail-only to searchable pages without the original device', () => withTempWorkspace(async home => {
  const projectId = 'default', id = 'a'.repeat(64)
  const app = new Hono()
  const close = registerSessionImports(app, { home, projectId, authorize: () => true, available: () => true })
  const headers = { 'X-Shadow-Import-Project': projectId, 'Content-Type': 'application/json' }
  const get = (suffix: string) => app.request('/api/session-imports/' + id + suffix, { headers })
  try {
    await get('')
    const db = new DatabaseSync(join(home, 'state', 'session-imports.sqlite'))
    const raw = Array.from({ length: 60 }, (_, i) => JSON.stringify({ type: 'user.message', data: { content: `message ${i}` } })).join('\n')
    const meta = { id, source: 'github-copilot-jsonl-v2', rawHash: createHash('sha256').update(raw).digest('hex'),
      title: 'tail', rawOnly: true, sourceLines: 60, count: 16, folderId: 'keep-me', importedAt: '2026-01-01' }
    try {
      db.prepare('INSERT INTO copilot_v1 VALUES (?,?,?,?)').run(projectId, id, JSON.stringify(meta), '[]')
      db.prepare('INSERT INTO copilot_source_pages VALUES (?,?,?,?,?)').run(projectId, id, 1, 1, Buffer.from(raw))
    } finally { db.close() }
    const item = await (await get('')).json()
    assert.equal(item.count, 60)
    assert.equal(item.folderId, 'keep-me')
    assert.equal(item.rawOnly, false)
    assert.equal(item.paged, true)
    const page = await (await app.request(`/api/session-imports/${id}/timeline`, { headers, method: 'POST', body: JSON.stringify({ page: 1, query: 'message 0' }) })).json()
    assert.equal(page.events[0].line, 1)
    assert.equal(page.total, 1)
    assert.equal((await (await get('/source?page=1')).json()).text, raw)
  } finally { close() }
}))
