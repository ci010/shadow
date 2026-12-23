import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { Hono } from 'hono'
import { withTempWorkspace } from '../testing/workspace.ts'
import { ProjectExecutor } from '../projects/executor.ts'
import { createImportDeviceSource } from '../session-imports/devices.ts'
import { SessionImportService, defaultCopilotPath } from '../session-imports/service.ts'
import { registerSessionImports } from '../session-imports/routes.ts'
import { ImportTool } from './load-tool.ts'
import { InvokeTool } from './invoke-tool.ts'
import { SessionTools, Tools } from './registry.ts'
import { SessionImportTool } from './session-import.ts'
import type { ExecutionContext } from './context.ts'

const sessionId = 'web:owner'
function actor(home: string, projectId: string) {
  const tools = new SessionTools(new Tools(home), home)
  tools.setExecutionScope('session', [])
  return { sessionId, projectId, tools, inputSource: 'user', admin: true, channel: 'web', signal: new AbortController().signal } as ExecutionContext
}

test('lazy session_import, automatic path, explicit confirmation, current Project and shared UI store', () => withTempWorkspace(async root => {
  const projectId = 'second', home = join(root, 'project'), device = join(root, 'main')
  const dir = join(device, '.copilot/session-state')
  for (const key of ['a', 'b', 'missing']) {
    await mkdir(join(dir, key), { recursive: true })
    await writeFile(join(dir, key, 'workspace.yaml'), 'cwd: /fiction')
    if (key !== 'missing') await writeFile(join(dir, key, 'events.jsonl'), JSON.stringify({ type: 'user.message', data: { content: 'PRIVATE_MESSAGE' } }))
  }
  const options = {
    home, projectId, available: () => true, hasFolder: (id: string) => id === 'valid',
    devices: () => [{ nodeId: 'main-id', name: 'Desktop', role: 'main' as const, available: true },
      { nodeId: 'offline', name: 'Child', role: 'child' as const, available: false }],
    source: createImportDeviceSource({ home: device, mainNodeId: () => 'main-id', available: () => false, executor: {} as ProjectExecutor }),
  }
  const app = new Hono()
  const service = new SessionImportService(options)
  const close = registerSessionImports(app, { ...options, service, authorize: () => true })
  const ctx = actor(home, projectId)
  const tool = new SessionImportTool(service, id => id.startsWith('web:'))
  const importer = new ImportTool(new Map(), home, projectId)
  importer.registerBuiltin(tool.name, tool)
  const invoke = new InvokeTool(importer)
  const run = async (args: object) => {
    const result = await invoke.execute({ name: tool.name, args }, ctx)
    assert.equal(typeof result, 'string')
    assert.doesNotMatch(String(result), /PRIVATE_MESSAGE/)
    return JSON.parse(String(result))
  }
  const request = (path: string, body?: object) => app.request('/api/session-imports' + path, {
    method: body ? 'POST' : 'GET', headers: { 'X-Shadow-Import-Project': projectId, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  })
  try {
    assert.equal(ctx.tools.hasDynamic(tool.name), false)
    assert.equal(importer.canInvokeFromRemote(tool.name), true)
    assert.equal((await run({ action: 'discover' })).defaultPath, defaultCopilotPath)
    assert.equal(ctx.tools.hasDynamic(tool.name), true)
    assert.equal((await request('/devices')).status, 200)
    const location = { nodeId: 'main-id', path: defaultCopilotPath }
    assert.equal((await request('/device', { ...location, action: 'scan', projectId: 'default' })).status, 400)
    assert.equal((await request('/device', { ...location, action: 'scan', nodeId: 'offline' })).status, 503)
    assert.equal((await (await request('/device', { ...location, action: 'scan' })).json()).keys.length, 3)
    const preview = await run({ action: 'preview', device: 'Desktop' })
    assert.equal(preview.projectId, projectId)
    assert.equal(preview.counts.ready, 2)
    assert.equal(preview.counts.missing, 1)
    assert.equal(preview.items[0].group, preview.items[1].group)
    assert.deepEqual((await run({ action: 'list' })).items, [])
    const commit = { action: 'import', confirmed: true, previewId: preview.previewId }
    for (const args of [{ ...commit, projectId: 'default' }, { ...commit, confirmed: false }, { ...commit, device: 'other' },
      { ...commit, mappings: [{ group: 1, folderId: 'foreign' }] }, { action: 'preview', device: 'Child' }]) {
      await assert.rejects(tool.execute(args, ctx))
    }
    for (const invalid of [{ projectId: 'default' }, { sessionId: 'web:other' }, { inputSource: 'event' }, { admin: false },
      { channel: 'qq' }, { scriptInvocation: true }, { recoveringToolCall: true }, { isGroup: true }]) {
      await assert.rejects(tool.execute(commit, { ...ctx, ...invalid } as ExecutionContext))
    }
    await writeFile(join(dir, 'b/events.jsonl'), 'changed')
    const result = await run({ ...commit, mappings: [{ group: 1, folderId: 'valid' }] })
    assert.equal(result.counts.imported, 1)
    assert.equal(result.counts.failed, 1)
    assert.equal(result.items[1].error, 'preview_changed')
    assert.equal((await run({ action: 'status', previewId: preview.previewId })).counts.imported, 1)
    const archives = (await (await request('')).json()).archives
    assert.equal(archives.length, 1)
    assert.equal(archives[0].folderId, 'valid')
    const item = { ...location, key: 'a' }
    const again = await (await request('/device', { ...item, action: 'preview' })).json()
    assert.equal(again.id, archives[0].id)
    assert.equal((await (await request('/device', { ...item, action: 'import', previewId: again.id })).json()).duplicate, true)
    assert.equal((await run({ action: 'list' })).items.length, 1)
  } finally { close() }
}))

test('partial index history is isolated, searchable and deduplicated across tool and device imports', () => withTempWorkspace(async root => {
  const projectId = 'second', home = join(root, 'project'), device = join(root, 'device')
  const directory = join(device, '.copilot')
  await mkdir(directory, { recursive: true })
  const index = new DatabaseSync(join(directory, 'session-store.db'))
  try {
    index.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, cwd TEXT);
      CREATE TABLE turns(id INTEGER PRIMARY KEY,session_id TEXT,turn_index INTEGER,user_message TEXT,assistant_response TEXT,timestamp TEXT);
      INSERT INTO sessions VALUES ('fixture','/source'), ('missing',null)`)
    const insert = index.prepare("INSERT INTO turns VALUES (?, 'fixture', ?, ?, ?, null)")
    for (let i = 24; i >= 0; i--) insert.run(i, i, `question ${i}`, `reply ${i}`)
  } finally { index.close() }
  const options = {
    projectId, home, available: () => true, authorize: () => true,
    devices: () => [{ nodeId: 'win', name: 'Windows', role: 'main' as const, available: true }],
    source: createImportDeviceSource({ home: device, mainNodeId: () => 'win', available: () => false, executor: {} as ProjectExecutor }),
  }
  const service = new SessionImportService(options)
  const ctx = actor(home, projectId)
  const tool = new SessionImportTool(service, id => id === sessionId)
  const run = async (args: Record<string, unknown>) => {
    const text = await tool.execute(args, ctx)
    assert.doesNotMatch(text, /question |reply /)
    return JSON.parse(text)
  }
  const app = new Hono()
  const close = registerSessionImports(app, { ...options, service })
  const request = (suffix: string, body?: object, method = body ? 'POST' : 'GET') => app.request(`/api/session-imports${suffix}`, {
    method, headers: { 'X-Shadow-Import-Project': projectId, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
  })
  try {
    const preview = await run({ action: 'preview', device: 'win' })
    assert.equal(preview.counts.partial, 1)
    assert.equal(preview.counts.missing, 1)
    assert.equal(preview.items[0].turns, 25)
    const result = await run({ action: 'import', confirmed: true, previewId: preview.previewId })
    assert.equal(result.counts.imported, 1)
    const id = result.items[0].id
    const record = await (await request(`/${id}`)).json()
    assert.equal(record.source, 'github-copilot-index-v1')
    assert.equal(record.partial, true)
    assert.equal(record.paged, true)
    assert.equal(record.count, 50)
    assert.equal(record.sourceFolder, '/source')
    assert.deepEqual(record.events, [])
    const timeline = `/${id}/timeline`
    const page = await (await request(timeline, { page: 3, query: '' })).json()
    assert.equal(page.events[9].text, 'reply 24')
    assert.equal(page.events[9].index, 49)
    const search = await (await request(timeline, { page: 1, query: 'QUESTION 0' })).json()
    assert.equal(search.total, 1)
    assert.equal(search.events[0].line, 2)
    const item = { key: 'fixture', nodeId: 'win', path: defaultCopilotPath, partial: true }
    const devicePreview = await (await request('/device', { action: 'preview', ...item })).json()
    assert.equal(devicePreview.id, id)
    assert.equal((await (await request('/device', { action: 'import', ...item, previewId: id })).json()).duplicate, true)
    assert.equal((await request(`/${id}`, undefined, 'DELETE')).status, 200)
    assert.equal((await request(timeline, { page: 1, query: '' })).status, 404)
  } finally { close() }
}))
