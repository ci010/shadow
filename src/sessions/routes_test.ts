import { sessionWorkspacePath } from '../utils/paths.ts'
import { physicalSessionId } from './session-identity.ts'
import assert, { deepEqual as assertEquals, notDeepEqual as assertNotEquals } from 'node:assert/strict'
import { test } from 'node:test'
import { join, resolve } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { folderFixture } from '../folders/test-fixtures.ts'
import { FolderError } from '../folders/registry.ts'
import { RemoteWorkdirIdentityError } from '../execution/remote-workdir-identity-client.ts'
import type { SessionState } from './session-store.ts'
import { LEARNING_AUTOMATIONS } from '../cron/contracts.ts'
import { Hono } from 'hono'
import { channelSessionId } from '../bus/events.ts'
import type {
  CancelReceiptV1,
  JobEventV1,
  ExecutionRequestV2,
  JobStatusV1,
} from '../execution/contracts.ts'
import type { Executor } from '../execution/executor.ts'
import { SessionManager } from './session-manager.ts'
import { resolveInWorkspace } from '../execution/filesystem/local-files.ts'
import {
  createSessionInventoryReader,
  resolveSessionFileBase,
  sessionsApiPlugin,
  workdirUnavailableApiResult,
} from './routes.ts'

class RouteFilesystemExecutor implements Executor {
  readonly requests: ExecutionRequestV2[] = []

  async *execute(request: ExecutionRequestV2): AsyncIterable<JobEventV1> {
    this.requests.push(request)
    const path = (request.args as { path: string }).path
    const chunk = request.operation === 'filesystem.read' && 'query' in (request.args as object)
      ? JSON.stringify({ paths: ['folder/notes.md'], truncated: false })
      : request.operation === 'workdir.git.status'
      ? JSON.stringify({ status: 200, body: { available: true, entries: [{ path: 'a.md', status: 'modified' }] } })
      : request.operation === 'workdir.git.diff'
      ? JSON.stringify({ status: 200, body: { path, status: 'modified', base: 'HEAD', binary: false, truncated: false, hunks: [] } })
      : path === '.' ? 'z.txt\nfolder/\na.md' : 'hello remote'
    const timestamp = new Date().toISOString()
    yield {
      version: 1,
      jobId: request.jobId,
      sequence: 0,
      timestamp,
      type: 'stdout',
      chunk,
    }

    yield {
      version: 1,
      jobId: request.jobId,
      sequence: 1,
      timestamp,
      type: 'completed',
      receipt: {
        version: 1,
        jobId: request.jobId,
        nodeId: request.nodeId,
        state: 'completed',
        finishedAt: timestamp,
      },
    }
  }

  getStatus(): Promise<JobStatusV1 | null> {
    return Promise.resolve(null)
  }

  cancel(): Promise<CancelReceiptV1> {
    throw new Error('not used')
  }
}

test('file and Git routes distinguish offline nodes from unavailable capabilities without Main fallback', async () => {
  const executor = new RouteFilesystemExecutor()
  let node: 'online' | 'offline' | 'missing' | 'revoked' = 'offline'
  let resource: { kind: string; online: boolean } | undefined = { kind: 'directory', online: true }
  const app = new Hono()
  testSessionsApiPlugin({
    workspace: 'C:\\synthetic-main-must-not-be-read',
    remoteExecutor: executor,
    getSessionState: () => ({ sessionId: 'remote', workdir: { version: 2, nodeId: 'child', workdirId: 'folder' } }),
    workdirLookup: () => ({ node, workdir: resource ? { online: resource.online } : undefined, ...(resource?.kind === 'shell' ? { incompatible: true } : {}) }),
  } as unknown as SessionManager)(app)
  for (const [state, folder, reason] of [
    ['offline', resource, 'node-offline'],
    ['missing', resource, 'node-missing'],
    ['revoked', resource, 'workdir-revoked'],
    ['online', undefined, 'workdir-missing'],
    ['online', { kind: 'directory', online: false }, 'workdir-offline'],
    ['online', { kind: 'shell', online: true }, 'incompatible'],
  ] as const) {
    node = state
    resource = folder
    for (const suffix of ['files', 'files/search?query=notes', 'files?path=child', 'files/source?path=notes.txt', 'preview?path=notes.txt', 'raw?path=notes.txt', 'git/status', 'git/diff?path=notes.txt']) {
      const response = await app.request(`/api/sessions/remote/${suffix}`)
      assert.equal(response.status, 503)
      assert.deepEqual(await response.json(), workdirUnavailableApiResult('remote', {
        available: false, workdir: { version: 2, nodeId: 'child', workdirId: 'folder' }, reason,
      }))
    }
  }
  assert.equal(executor.requests.length, 0)
  node = 'online'
  resource = { kind: 'directory', online: true }
  assert.equal((await app.request('/api/sessions/remote/files')).status, 200)
  assert.equal((await app.request('/api/sessions/remote/git/status')).status, 200)
  assert.equal(executor.requests.length, 2)
  assert.equal((await app.request('/api/sessions/remote/files?path=notes.txt', { method: 'DELETE' })).status, 501)
  const source = '/api/sessions/remote/files/source?path=notes.txt'
  assert.equal((await app.request(source)).status, 501)
  assert.equal((await app.request(source, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'never write on Main', version: 'a'.repeat(64) }) })).status, 501)
  assert.equal(executor.requests.length, 2)
})

test('cancel route requires an existing authorized logical session and distinguishes idle from requested', async () => {
  let cancellations = 0
  let followUpCancellations = 0
  let phase = 'idle'
  const key = 'web:chat-cancel'
  const app = new Hono()
  testSessionsApiPlugin({
    projectId: 'owned-org',
    getSessionState: (id: string) => id === key ? { sessionId: key } : undefined,
    cancelScheduledSessionFollowUp: async (id: string) => { assert.equal(id, key); followUpCancellations++ },
    getActiveSession: () => ({ get phase() { return phase }, activeRequestId: 'current-request', cancel: () => { cancellations++ } }),
  } as unknown as SessionManager)(app)
  const endpoint = `/api/sessions/${encodeURIComponent(key)}/cancel`
  assert.deepEqual(await (await app.request(endpoint, { method: 'POST' })).json(), { sessionId: key, status: 'idle' })
  assert.equal(cancellations, 0)
  phase = 'tool'
  assert.deepEqual(await (await app.request(endpoint, { method: 'POST' })).json(), { sessionId: key, status: 'requested' })
  assert.equal(cancellations, 1)
  const stale = await app.request(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: 'previous-request' }),
  })
  assert.equal(stale.status, 409)
  assert.equal(cancellations, 1)
  const targeted = await app.request(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: 'current-request' }),
  })
  assert.equal(targeted.status, 200)
  assert.equal(cancellations, 2)
  for (const invalid of ['{', 'null', '{"requestId":""}', '{"sessionId":"other"}']) {
    assert.equal((await app.request(endpoint, { method: 'POST', body: invalid })).status, 400)
  }
  for (const unknown of ['web:other-org', key + '__0']) {
    assert.equal((await app.request(`/api/sessions/${encodeURIComponent(unknown)}/cancel`, { method: 'POST' })).status, 404)
  }
  assert.equal(cancellations, 2)
  assert.equal(followUpCancellations, 3)
  const missing = new Hono()
  testSessionsApiPlugin(undefined)(missing)
  assert.equal((await missing.request(endpoint, { method: 'POST' })).status, 501)
  const denied = new Hono()
  testSessionsApiPlugin({
    getSessionState: () => ({ sessionId: key }),
    assertFolderAccess: () => { throw new FolderError('folder_unavailable', 'Folder unavailable', 409) },
    getActiveSession: () => { throw new Error('Must not reach active session after access denial') },
  } as unknown as SessionManager)(denied)
  assert.equal((await denied.request(endpoint, { method: 'POST' })).status, 409)
})

test('session route parameters retain encoded bot components without a second decoding pass', async t => {
  const { workspace } = await folderFixture(t)
  const id = channelSessionId({
    projectId: 'org', botInstanceId: 'bot', platform: 'qq', conversationId: 'room:part%/child',
  })
  const state: SessionState = { sessionId: id, segmentIndex: 0, projectId: 'org' }
  const seen: string[] = []
  const manager = {
    workspace,
    getSessionState: (key: string) => { seen.push(key); return key === id ? state : null },
    getSessionDetails: async (key: string) => { seen.push(key); return key === id ? { sessionId: id } : null },
    getContext: async ({ sessionId }: { sessionId: string }) => {
      seen.push(sessionId)
      return sessionId === id ? { systemPrompt: 'owned context', tools: [] } : null
    },
    applySessionConfigPatch: async (key: string) => { seen.push(key) },
    getSessionConfig: (key: string) => { seen.push(key); return { model: 'fixture' } },
  }
  const app = new Hono()
  testSessionsApiPlugin(manager as unknown as SessionManager)(app)
  const base = `/api/sessions/${encodeURIComponent(id)}`
  for (const suffix of ['/details', '/context']) {
    assert.equal((await app.request(base + suffix)).status, 200)
  }
  assert.equal((await app.request(base + '/config', {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{"model":"fixture"}',
  })).status, 200)
  assert(seen.length > 0)
  assert(seen.every(key => key === id))
})

test('learning automation browsing uses Home while ordinary sessions keep execution cwd', async t => {
  const { workspace, root } = await folderFixture(t)
  execFileSync('git', ['init', '--quiet', workspace])
  await writeFile(join(workspace, 'home.txt'), 'from Home\n')
  await writeFile(join(workspace, 'image.png'), new Uint8Array([1, 2, 3]))
  await mkdir(join(workspace, 'page'))
  await writeFile(join(workspace, 'page', 'index.html'), '<h1>Home</h1>')
  await writeFile(join(root, 'outside.txt'), 'outside Home')
  const folder = join(root, 'folder')
  await mkdir(folder)
  await writeFile(join(folder, 'folder.txt'), 'from effective folder\n')
  const folderWorkdir = { version: 2 as const, nodeId: 'local', workdirId: 'fixture-folder' }
  const states: Record<string, SessionState> = {
    'web:chat-admin': { sessionId: 'web:chat-admin', segmentIndex: 0, sessionKind: 'topic', mode: 'session', parentSessionId: null },
    'web:coordinator-topic': {
      sessionId: 'web:coordinator-topic', segmentIndex: 0, mode: 'session', sessionKind: 'topic',
      parentSessionId: null, createdBySessionId: 'web:chat-admin', parent: { id: 'web:chat-admin' },
    },
    'web:legacy-child': { sessionId: 'web:legacy-child', segmentIndex: 0, parent: { id: 'heartbeat:reflector-1750000000000' } },
    'web:task-child': { sessionId: 'web:task-child', segmentIndex: 0, parentSessionId: 'cron:fresh-encapsulator' },
    'web:chat-grandchild': { sessionId: 'web:chat-grandchild', segmentIndex: 0, parentSessionId: 'web:task-child' },
    'web:chat-normal': { sessionId: 'web:chat-normal', segmentIndex: 0, description: 'Reflect: ordinary conversation' },
    'heartbeat:reflector-fixture': { sessionId: 'heartbeat:reflector-fixture', segmentIndex: 0 },
    'web:cycle': { sessionId: 'web:cycle', segmentIndex: 0, parent: { id: 'web:cycle' } },
    'cron:generic': {
      sessionId: 'cron:generic', segmentIndex: 0, agentType: 'reflector', workdir: folderWorkdir,
      parentSessionId: 'cron:fresh-reflector',
      automation: {
        jobId: 'user-job', name: 'Self reflection', runId: 'generic', startedAt: '2026-01-01T00:00:00Z', contextMode: 'fresh',
        config: { source: 'cron', schedule: 'every 1h', agentType: 'reflector' },
      },
    },
    'web:generic-child': { sessionId: 'web:generic-child', segmentIndex: 0, parentSessionId: 'cron:generic', workdir: folderWorkdir },
  }
  const homeIds = ['web:legacy-child', 'web:task-child', 'web:chat-grandchild']
  for (const job of Object.values(LEARNING_AUTOMATIONS)) {
    const legacyId = `heartbeat:${job.agentType}-1750000000000`
    const freshId = `cron:fresh-${job.agentType}`
    states[legacyId] = { sessionId: legacyId, segmentIndex: 0, agentType: job.agentType }
    states[freshId] = {
      sessionId: freshId, segmentIndex: 0, agentType: job.agentType, mode: 'task',
      automationVersion: 1, parentSessionId: null,
      automation: {
        jobId: job.id, name: job.name, runId: freshId, startedAt: '2026-01-01T00:00:00Z', contextMode: 'fresh',
        config: { source: 'learning', schedule: 'every 1h', agentType: job.agentType },
      },
    }
    homeIds.push(legacyId, freshId)
  }
  const original = structuredClone(states)
  const app = new Hono()
  const manager = {
    workspace, getSessionState: (id: string) => states[id] ?? null,
    workdirLookup: (ref: { workdirId: string }) => ref.workdirId === 'fixture-folder'
      ? { node: 'online', workdir: { online: true, path: folder } } : { node: 'missing' },
  }
  testSessionsApiPlugin(manager as unknown as SessionManager)(app)
  for (const id of homeIds) {
    const base = `/api/sessions/${encodeURIComponent(id)}`
    const listing = await (await app.request(`${base}/files`)).json()
    assertEquals(listing.workdir, { kind: 'local', displayPath: workspace, scope: 'home' })
    assert(listing.entries.some((entry: { name: string }) => entry.name === 'home.txt'))
    const preview = await (await app.request(`${base}/preview?path=home.txt`)).json()
    assertEquals(preview.content, 'from Home\n')
    assertEquals(preview.sourcePath, join(workspace, 'home.txt'))
    assertEquals(await (await app.request(`${base}/raw?path=home.txt`)).text(), 'from Home\n')
    const image = await app.request(`${base}/raw?path=image.png`)
    assertEquals(image.status, 200)
    assertEquals(decodeURIComponent(image.headers.get('x-shadow-source-path')!), join(workspace, 'image.png'))
    assertEquals(new Uint8Array(await image.arrayBuffer()), new Uint8Array([1, 2, 3]))
    assertEquals(await (await app.request(`${base}/static/page/index.html`)).text(), '<h1>Home</h1>')
    const status = await (await app.request(`${base}/git/status`)).json()
    assertEquals(status.available, true)
    assert(status.entries.some((entry: { path: string }) => entry.path === 'home.txt'))
    const diff = await (await app.request(`${base}/git/diff?path=home.txt`)).json()
    assertEquals(diff.sourcePath, join(workspace, 'home.txt'))
    assert(diff.hunks.some((hunk: { lines: string[] }) => hunk.lines.includes('+from Home')))
    for (const route of ['files', 'preview', 'raw', 'git/diff']) {
      assertEquals((await app.request(`${base}/${route}?path=../outside.txt`)).status, 400)
    }
    const execution = resolveSessionFileBase(workspace, id, states[id])
    assert(execution.available && execution.locality === 'local')
    assertNotEquals(execution.path, workspace)
  }
  for (const id of ['web:chat-admin', 'web:coordinator-topic', 'web:chat-normal', 'heartbeat:reflector-fixture', 'web:cycle', 'heartbeat:reflector-missing']) {
    assertEquals((await app.request(`/api/sessions/${encodeURIComponent(id)}/preview?path=home.txt`)).status, 404)
  }
  for (const id of ['cron:generic', 'web:generic-child']) {
    const base = `/api/sessions/${encodeURIComponent(id)}`
    const listing = await (await app.request(`${base}/files`)).json()
    assertEquals(listing.workdir, { kind: 'local', displayPath: folder })
    const preview = await (await app.request(`${base}/preview?path=folder.txt`)).json()
    assertEquals(preview.content, 'from effective folder\n')
    assertEquals(preview.sourcePath, undefined)
    assertEquals((await app.request(`${base}/preview?path=home.txt`)).status, 404)
  }
  assertEquals(states, original)
  states['cron:fresh-reflector']!.workdir = { version: 2, nodeId: 'child', workdirId: 'remote-workdir' }
  assertEquals((await app.request('/api/sessions/cron%3Afresh-reflector/files')).status, 503)
  const remoteApp = new Hono()
  testSessionsApiPlugin({
    ...manager,
    workdirLookup: () => ({ node: 'online', workdir: { online: true } }),
  } as unknown as SessionManager)(remoteApp)
  assertEquals((await remoteApp.request('/api/sessions/cron%3Afresh-reflector/files')).status, 501)
  assertEquals(await (await remoteApp.request('/api/sessions/cron%3Afresh-reflector/git/status')).json(),
    { available: false, reason: 'remote_unsupported', entries: [] })
})

test('session file base preserves legacy and inherited managed directories', () => {
  const workspace = resolve('workspace')
  const legacy = resolveSessionFileBase(workspace, 'discord:top')
  const inherited = resolveSessionFileBase(workspace, 'subagent:child', {
    sessionId: 'subagent:child',
    workspaceRoot: 'discord:top',
  })

  assert(legacy.available && legacy.locality === 'local')
  assert(inherited.available && inherited.locality === 'local')
  assertEquals(legacy.path, sessionWorkspacePath(workspace, 'discord:top'))
  assertEquals(inherited.path, legacy.path)
})

test('session file base returns actionable unavailable capability details', () => {
  const resolution = resolveSessionFileBase(
    resolve('workspace'),
    'discord:top',
    {
      sessionId: 'discord:top',
      workdir: {
        version: 2,
        nodeId: 'child-node',
        workdirId: 'folder-capability',
      },
    },
  )

  assertEquals(resolution.available, false)
  if (resolution.available) return
  assertEquals(workdirUnavailableApiResult('discord:top', resolution), {
    error: 'workdir_unavailable',
    key: 'discord:top',
    nodeId: 'child-node',
    workdirId: 'folder-capability',
    reason: 'node-missing',
    action: 'connect_node',
  })
})

test('workspace path resolution contains relative paths within the resolved base', () => {
  const base = resolve('workspace', 'discord_top')
  assertEquals(
    resolveInWorkspace(base, '/notes/readme.md'),
    resolve(base, 'notes/readme.md'),
  )
  assertEquals(resolveInWorkspace(base, ''), base)
  assertEquals(resolveInWorkspace(base, '../other-session/secret.txt'), null)
  assertNotEquals(resolveInWorkspace(base, 'nested/../safe.txt'), null)
})

test('session file routes dispatch remote listings and previews but not raw bytes', async () => {
  const executor = new RouteFilesystemExecutor()
  const sessions = {
    workspace: resolve('workspace'),
    remoteExecutor: executor,
    getNodeInventory: () => ({
      nodes: [{ nodeId: 'child-1', workdirs: [{ workdirId: 'workdir-1', kind: 'directory', displayPath: '/srv/folder' }] }],
    }),
    workdirLookup: () => ({
      node: 'online' as const,
      workdir: { online: true },
    }),
    getSessionState: (sessionId: string) => ({
      sessionId,
      workdir: {
        version: 2 as const,
        nodeId: 'child-1',
        workdirId: 'workdir-1',
        displayPathSnapshot: '/untrusted-old-snapshot',
      },
    }),
  } as unknown as SessionManager
  const app = new Hono()
  testSessionsApiPlugin(sessions)(app)

  const listingResponse = await app.request('/api/sessions/remote/files')
  assertEquals(listingResponse.status, 200)
  assertEquals(await listingResponse.json(), {
    key: 'remote',
    path: '',
    workdir: { kind: 'remote', displayPath: '/srv/folder' },
    entries: [
      { name: 'folder', type: 'dir', ext: '', size: 0, mtime: null },
      { name: 'a.md', type: 'file', ext: '.md', size: 0, mtime: null },
      { name: 'z.txt', type: 'file', ext: '.txt', size: 0, mtime: null },
    ],
  })
  const searchResponse = await app.request('/api/sessions/remote/files/search?query=notes')
  assertEquals(searchResponse.status, 200)
  assertEquals(await searchResponse.json(), { paths: ['folder/notes.md'], truncated: false })
  assertEquals(executor.requests.at(-1)?.args, { path: '.', query: 'notes' })
  assertEquals((await app.request('/api/sessions/remote/files/search?query=')).status, 400)

  const previewResponse = await app.request(
    '/api/sessions/remote/preview?path=notes.txt',
  )
  assertEquals(previewResponse.status, 200)
  assertEquals(await previewResponse.json(), {
    key: 'remote',
    path: 'notes.txt',
    binary: false,
    encoding: 'utf-8',
    size: 12,
    truncated: false,
    content: 'hello remote',
  })

  const rawResponse = await app.request(
    '/api/sessions/remote/raw?path=notes.txt',
  )
  assertEquals(rawResponse.status, 501)
  const encoded = await app.request('/api/sessions/remote/preview?path=notes.txt&encoding=shift_jis')
  assertEquals(encoded.status, 501)
  assertEquals(await encoded.json(), { error: 'remote_encoding_unavailable' })
  assertEquals((await app.request('/api/sessions/remote/preview?path=notes.txt&encoding=invalid')).status, 400)
  assertEquals(executor.requests.length, 3)
  const gitStatus = await remoteGitRequest('status')
  assertEquals(gitStatus, { available: true, entries: [{ path: 'a.md', status: 'modified' }] })
  assertEquals((await remoteGitRequest('diff?path=a.md')).path, 'a.md')
  assertEquals(executor.requests.slice(-2).map(request => [request.nodeId, request.workdirId !== undefined ? request.workdirId : undefined, request.operation]),
    [['child-1', 'workdir-1', 'workdir.git.status'], ['child-1', 'workdir-1', 'workdir.git.diff']])
  async function remoteGitRequest(operation: string) {
    const response = await app.request(`/api/sessions/remote/git/${operation}`)
    assertEquals(response.status, 200)
    return response.json()
  }
  sessions.getNodeInventory = () => undefined
  const withoutMetadata = await (await app.request('/api/sessions/remote/files')).json()
  assertEquals(withoutMetadata.workdir.displayPath, null)
})

// Minimal managers implement the persisted-read authorization interface used by file routes.
function testSessionsApiPlugin(manager: SessionManager | undefined) {
  if (!manager) return sessionsApiPlugin(manager)
  manager.readSessionState ??= async key => manager.getSessionState(key)
  manager.assertHistoricalFolderAccess ??= async key => { manager.assertFolderAccess?.(key) }
  return sessionsApiPlugin(manager)
}

test('explicit session storage never aliases Project Home or execution folders, including remote execution', async t => {
  const { workspace, root } = await folderFixture(t)
  const folder = join(root, 'selected-folder')
  const key = 'web:chat-storage'
  const storage = sessionWorkspacePath(workspace, key)
  await mkdir(folder, { recursive: true })
  await mkdir(storage, { recursive: true })
  await writeFile(join(folder, 'same.txt'), 'project')
  await writeFile(join(workspace, 'private.txt'), 'internal')
  await writeFile(join(storage, 'same.txt'), 'session')
  await writeFile(join(storage, 'index.html'), '<p>session</p>')
  execFileSync('git', ['init', '--quiet', storage])
  const state: SessionState = { sessionId: key, segmentIndex: 0, sessionKind: 'topic', workdir: { version: 2, nodeId: 'local', workdirId: 'folder' } }
  let denied = false
  const manager = {
    workspace, projectId: 'fixture', getSessionState: () => state,
    readSessionState: async (id: string) => id === key ? state : null,
    assertHistoricalFolderAccess: async () => { if (denied) throw new FolderError('folder_not_found', 'Forbidden', 404) },
    workdirLookup: () => ({ node: 'online', workdir: { online: true, path: folder } }),
  }
  const app = new Hono()
  sessionsApiPlugin(manager as unknown as SessionManager)(app)
  const base = `/api/sessions/${encodeURIComponent(key)}/workspace`
  const listing = await (await app.request(`${base}/files`)).json()
  assertEquals(listing.workdir, { kind: 'local', displayPath: storage })
  assert(listing.entries.some((entry: { name: string }) => entry.name === 'same.txt'))
  assert(!listing.entries.some((entry: { name: string }) => entry.name === 'private.txt'))
  assertEquals((await (await app.request(`${base}/preview?path=same.txt`)).json()).content, 'session')
  assertEquals(await (await app.request(`${base}/raw?path=same.txt`)).text(), 'session')
  assertEquals(await (await app.request(`${base}/static/index.html`)).text(), '<p>session</p>')
  assertEquals((await (await app.request(`${base}/git/status`)).json()).available, true)
  assert((await (await app.request(`${base}/git/diff?path=same.txt`)).json()).hunks.length > 0)
  for (const route of ['files', 'preview', 'raw', 'git/diff']) {
    assertEquals((await app.request(`${base}/${route}?path=../private.txt`)).status, 400)
  }
  assertEquals((await app.request(`${base}/preview?path=private.txt`)).status, 404)
  state.workdir = { version: 2, nodeId: 'remote-offline', workdirId: 'opaque' }
  assertEquals(await (await app.request(`${base}/raw?path=same.txt`)).text(), 'session', 'Explicit Main storage is independent of remote execution')
  assertEquals((await app.request('/api/sessions/unknown/workspace/files')).status, 404)
  denied = true
  assertEquals((await app.request(`${base}/files`)).status, 404)
})


test('Work status stays Project-bound and returns 404 for missing/deleted sessions without a snapshot', async () => {
  const app = new Hono()
  const snapshots: string[] = []
  const sessions = {
    projectId: 'a',
    readSessionState: async (id: string) => id === 'web:existing' ? { sessionId: id, projectId: 'a' } : null,
    assertHistoricalFolderAccess: async () => {},
    alignment: { context: (id: string) => { snapshots.push(id); return { records: [], effects: [] } } },
  } as unknown as SessionManager
  sessionsApiPlugin(sessions)(app)
  for (const id of ['unknown', 'deleted', 'other-project']) {
    assert.equal((await app.request(`/api/sessions/${id}/work`)).status, 404)
  }
  assert.deepEqual(snapshots, [])
  const response = await app.request('/api/sessions/web:existing/work')
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { records: [], effects: [] })
  assert.deepEqual(snapshots, ['web:existing'])
})


test('session graph marks enabled cron targets, not creators or ID patterns, and reflects changes', async () => {
  const ids = ['web:target', 'web:creator', 'cron:lookalike', 'web:disabled', 'web:fresh-owner']
  const manager = {
    listHistorySessions: async () => ids.map(sessionId => ({ sessionId, segmentIndex: 0 })),
    readSessionState: async (sessionId: string) => ({ sessionId, segmentIndex: 0 }),
    getFirstUserMessage: async () => null,
    getSessionInferenceDefaults: () => ({ model: 'test' }),
    yields: new Map(), inputs: new Map(),
  } as unknown as SessionManager
  const jobs: import('../cron/service.ts').CronJob[] = []
  const app = new Hono()
  sessionsApiPlugin(manager, { cron: { listJobs: () => jobs } })(app)
  const marked = async () => {
    const response = await app.request('/api/sessions/graph')
    assert.equal(response.status, 200)
    return (await response.json()).sessions.filter((s: { hasCron: boolean }) => s.hasCron).map((s: { sessionId: string }) => s.sessionId)
  }
  assert.deepEqual(await marked(), [])
  jobs.push(
    { id: 'unrelated-id', schedule: 'every 1h', createdAt: '2026-01-01', target: { sessionId: 'web:target' }, originSessionId: 'web:creator' },
    { id: 'disabled', schedule: 'every 1h', createdAt: '2026-01-01', target: { sessionId: 'web:disabled' }, enabled: false },
    { id: 'fresh', schedule: 'every 1h', createdAt: '2026-01-01', session: 'fresh', originSessionId: 'web:fresh-owner' },
  )
  assert.deepEqual(await marked(), ['web:target'])
  jobs[0].enabled = false
  assert.deepEqual(await marked(), [])
  jobs[1].enabled = true
  assert.deepEqual(await marked(), ['web:disabled'])
  jobs.splice(0)
  assert.deepEqual(await marked(), [])
})


test('session graph reflects active background owners and clears terminal tasks', async () => {
  const manager = {
    listHistorySessions: async () => ['web:owner', 'web:other'].map(sessionId => ({ sessionId, segmentIndex: 0 })),
    readSessionState: async (sessionId: string) => ({ sessionId, segmentIndex: 0 }),
    getFirstUserMessage: async () => null,
    getSessionInferenceDefaults: () => ({ model: 'test' }),
    yields: new Map(), inputs: new Map(),
  } as unknown as SessionManager
  const tasks: ReturnType<import('../agent/background-task.ts').BackgroundTaskManager['listTasks']> = []
  const app = new Hono()
  sessionsApiPlugin(manager, { backgroundTasks: { listTasks: () => tasks } })(app)
  const marked = async () => {
    const response = await app.request('/api/sessions/graph')
    assert.equal(response.status, 200)
    return (await response.json()).sessions.filter((s: { hasBackgroundTasks: boolean }) => s.hasBackgroundTasks).map((s: { sessionId: string }) => s.sessionId)
  }
  assert.deepEqual(await marked(), [])
  tasks.push({ id: 'process', sessionId: 'web:owner', kind: 'process', title: 'test', status: 'running', createdAt: new Date().toISOString() } as typeof tasks[number])
  for (const status of ['running', 'cancelling', 'completed', 'failed', 'cancelled'] as const) {
    tasks[0].status = status
    assert.deepEqual(await marked(), status === 'running' || status === 'cancelling' ? ['web:owner'] : [])
  }
})

test('history HTTP pagination defaults offset and validates both logical and physical requests', async () => {
  const calls: Array<{ key: string; query: unknown }> = []
  const app = new Hono()
  testSessionsApiPlugin({
    listHistorySessions: async () => [{ sessionId: 'logical' }],
    readSessionState: async () => ({ sessionId: 'logical', segmentIndex: 0 }),
    getHistory: async (key: string, query: { offset?: number; pageSize?: number }) => {
      calls.push({ key, query })
      const history = ['a', 'b', 'c'].map(content => ({ role: 'user', content }))
      const start = query.offset! < 0 ? Math.max(0, history.length + query.offset!) : query.offset
      return { messages: query.pageSize == null ? history : history.slice(start, start! + query.pageSize), total: 3 }
    },
    getCommandResults: async () => ['command'], getYieldRecords: async () => ['decision'],
    readFirstRecord: async () => ({ previous_physical_id: 'prior' }), listHistoryStates: async () => [],
  } as unknown as SessionManager)(app)
  for (const key of ['logical', 'physical']) {
    for (const [query, expected] of [['pageSize=1', ['a']], ['pageSize=2&offset=-2', ['b', 'c']], ['', ['a', 'b', 'c']]] as const) {
      const response = await app.request(`/api/sessions/${key}?${query}`)
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.deepEqual(body.messages, expected.map(content => ({ role: 'user', content })))
      assert.equal(body.total, 3)
      assert.deepEqual(body.commandResults, ['command'])
      if (query === 'pageSize=1') assert.equal(body.offset, 0)
      if (key === 'physical') assert.equal(body.previousPhysicalId, 'prior')
    }
    const count = calls.length
    for (const query of ['offset=0', 'pageSize=0', 'pageSize=-1', 'pageSize=', 'pageSize=1x', 'pageSize=1.5', 'pageSize=Infinity', 'pageSize=9007199254740992', 'pageSize=1&offset=NaN', 'pageSize=1&offset=2x']) {
      assert.equal((await app.request(`/api/sessions/${key}?${query}`)).status, 400, query)
    }
    assert.equal(calls.length, count, 'invalid queries must not read history')
  }
  assert.deepEqual(calls[0], { key: 'logical', query: { offset: 0, pageSize: 1, shallow: false } })
  assert.deepEqual(calls[3], { key: 'physical', query: { physicalId: 'physical', offset: 0, pageSize: 1 } })
})


test('scheduled inventory survives inactive sessions and exposes only existing target schedules', async () => {
  const app = new Hono()
  const jobs: import('../cron/service.ts').CronJob[] = [
    { id: 'target', name: 'Reminder', task: 'Check', schedule: '0 9 * * *', createdAt: '2026-01-01', target: { sessionId: 'web:inactive' } },
    { id: 'disabled', schedule: 'every 1h', createdAt: '2026-01-01', target: { sessionId: 'web:inactive' }, enabled: false },
    { id: 'fresh', schedule: 'every 1h', createdAt: '2026-01-01', session: 'fresh', originSessionId: 'web:inactive' },
    { id: 'other', schedule: 'every 1h', createdAt: '2026-01-01', target: { sessionId: 'web:other' } },
  ]
  sessionsApiPlugin({} as SessionManager, { cron: { listJobs: () => jobs, nextJobRun: () => '2027-01-02T09:00:00.000Z' } })(app)
  const response = await app.request('/api/sessions/web%3Ainactive/scheduled-tasks')
  assert.equal(response.status, 200)
  const value = await response.json()
  assert.deepEqual(value.tasks.map((task: { id: string }) => task.id), ['target', 'disabled'])
  assert.equal(value.tasks[0].nextRun, '2027-01-02T09:00:00.000Z')
  assert.equal(value.tasks[1].nextRun, null)
  jobs.splice(0)
  assert.deepEqual((await (await app.request('/api/sessions/web%3Ainactive/scheduled-tasks')).json()).tasks, [])
})


test('session graph partial reads are bounded and enrich only selected Project-owned rows', async () => {
  const reads: string[] = []
  const manager = {
    listHistorySessions: async () => ['web:one', 'web:two'].map(sessionId => ({ sessionId, segmentIndex: 0 })),
    readSessionState: async (sessionId: string) => { reads.push(sessionId); return { sessionId, segmentIndex: 0 } },
    getFirstUserMessage: async () => null,
    getSessionInferenceDefaults: () => ({ model: 'test' }),
    yields: new Map(), inputs: new Map(),
  } as unknown as SessionManager
  const app = new Hono()
  sessionsApiPlugin(manager)(app)
  const response = await app.request(`/api/sessions/graph?sessionIds=${encodeURIComponent(JSON.stringify(['web:one']))}`)
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.partial, true)
  assert.deepEqual(body.sessionIds, ['web:one'])
  assert.deepEqual(body.sessions.map((row: { sessionId: string }) => row.sessionId), ['web:one'])
  assert.ok(body.nodes.every((node: { logicalId: string }) => node.logicalId === 'web:one'))
  assert.deepEqual(reads, ['web:one'])
  const missing = await app.request(`/api/sessions/graph?sessionIds=${encodeURIComponent(JSON.stringify(['web:foreign']))}`)
  assert.deepEqual((await missing.json()).sessions, [])
  for (const ids of ['invalid', '[]', '["web:one","web:one"]', JSON.stringify(Array.from({ length: 33 }, (_, i) => `web:${i}`))]) {
    assert.equal((await app.request(`/api/sessions/graph?sessionIds=${encodeURIComponent(ids)}`)).status, 400)
  }
  const full = await (await app.request('/api/sessions/graph')).json()
  assert.equal(full.partial, undefined)
  assert.equal(full.sessions.length, 2)
})


test('remote file and Git routes retain registered and legacy identity admission errors', async t => {
  const { workspace } = await folderFixture(t)
  const state: SessionState = { sessionId: 'web:legacy', segmentIndex: 0, projectId: 'default',
    workdir: { version: 2, nodeId: 'child', workdirId: 'legacy-directory' } }
  for (const error of [
    new FolderError('remote_workdir_changed', 'Saved Folder identity changed', 409),
    new RemoteWorkdirIdentityError('remote_workdir_identity_unavailable', 'Identity query disconnected', 503),
  ]) {
    const app = new Hono()
    sessionsApiPlugin({
      projectId: 'default', workspace, readSessionState: async () => state,
      assertHistoricalFolderAccess: async () => {},
      workdirLookup: () => ({ node: 'online', workdir: { online: true } }),
      remoteExecutor: { async *execute() { throw error } },
    } as unknown as SessionManager)(app)
    // /workspace/* is explicitly Main-local session storage, not the execution target.
    for (const suffix of ['preview?path=a.txt', 'files', 'files/search?query=a', 'git/status', 'git/diff?path=a.txt']) {
      const response = await app.request(`/api/sessions/web%3Alegacy/${suffix}`)
      assertEquals(response.status, error.status, `${suffix}: ${await response.clone().text()}`)
      assertEquals(await response.json(), { error: error.code, message: error.message })
    }
  }
})


test('graph bounds label previews and omits automation prompts/outcomes without reading named histories', async () => {
  const long = '😀'.repeat(10_000)
  const automation = { jobId: 'system:work-organizer', name: 'Topic organization', runId: 'run',
    startedAt: '2026-10-01T00:00:00Z', contextMode: 'fresh' as const,
    config: { source: 'system' as const, schedule: 'Event driven', task: long },
    organizationProblem: 'unfinished' as const }
  const states = [
    { sessionId: 'web:named', name: long },
    { sessionId: 'task:one', mode: 'task', description: long },
    { sessionId: 'web:unnamed' },
    { sessionId: 'system:one', automation },
  ]
  const messageReads: string[] = []
  const manager = {
    listHistorySessions: async () => states.map(state => ({ ...state, segmentIndex: 0 })),
    readSessionState: async (id: string) => states.find(state => state.sessionId === id),
    getFirstUserMessage: async (id: string) => { messageReads.push(id); return long },
    getSessionInferenceDefaults: () => ({ model: 'test' }),
    yields: new Map(), inputs: new Map(),
  } as unknown as SessionManager
  const app = new Hono()
  sessionsApiPlugin(manager)(app)
  const graph = await (await app.request('/api/sessions/graph')).json()
  assert.deepEqual(messageReads, ['web:unnamed'])
  for (const row of graph.sessions) {
    assert.ok(row.title.length <= 160)
    assert.ok(!/[\uD800-\uDBFF]…$/.test(row.title))
    if (row.name) assert.ok(row.name.length <= 160)
  }
  assert.deepEqual(graph.sessions[3].automation, {
    jobId: automation.jobId, name: automation.name, runId: 'run', startedAt: automation.startedAt,
    contextMode: 'fresh', config: { source: 'system', schedule: 'Event driven' },
  })
  // Summarization never mutates persisted identity or the original automation snapshot.
  assert.equal(states[0].name, long)
  assert.equal(automation.config.task, long)
})


test('readonly shallow snapshots are opt-in and segment rollover is never mislabeled', async () => {
  let segmentIndex = 0
  let rollover = false
  const app = new Hono()
  testSessionsApiPlugin({
    listHistorySessions: async () => [{ sessionId: 'logical' }],
    readSessionState: async () => ({ sessionId: 'logical', segmentIndex }),
    getHistory: async () => {
      if (rollover) segmentIndex++
      return { messages: [{ role: 'user', content: 'hello' }], total: 1 }
    },
    getCommandResults: async () => [], getYieldRecords: async () => [],
  } as unknown as SessionManager)(app)
  const full = await (await app.request('/api/sessions/logical?shallow=true&snapshot=')).json()
  assert.ok(full.data.messages)
  const query = new URLSearchParams({ shallow: 'true', snapshot: full.revision, historyCount: '1', historyRevision: full.historyRevision, metadataRevision: full.metadataRevision })
  const unchanged = await (await app.request(`/api/sessions/logical?${query}`)).json()
  assert.equal(unchanged.unchanged, true)
  const legacy = await (await app.request('/api/sessions/logical?shallow=true')).json()
  assert.ok(legacy.messages)
  const page = await (await app.request('/api/sessions/logical?shallow=true&pageSize=1&snapshot=')).json()
  assert.ok(page.messages)
  const recent = await (await app.request('/api/sessions/logical?shallow=true&historyWindow=recent&snapshot=')).json()
  assert.equal(recent.data.historyStart, 0)
  assert.deepEqual(recent.data.messages, full.data.messages)
  rollover = true
  assert.equal((await app.request('/api/sessions/logical?shallow=true&snapshot=')).status, 409)
  assert.equal((await app.request('/api/sessions/logical?shallow=true&historyWindow=recent')).status, 409)
})

for (const endpoint of ['graph', 'stages']) test(`${endpoint} GET revalidates fresh JSON without caching Project reads`, async () => {
  let changed = false
  let reads = 0
  const makeApp = (projectId: string) => {
    const manager = {
      projectId,
      listHistorySessions: async () => { reads++; return changed ? [{ sessionId: 'web:one', segmentIndex: 0 }] : [] },
      listSessions: async () => { reads++; return changed ? [{ sessionId: 'web:one' }] : [] },
      readSessionState: async () => ({ sessionId: 'web:one', segmentIndex: 0 }),
      getFirstUserMessage: async () => null,
      getSessionInferenceDefaults: () => ({}),
      // Inventory changes alone do not change sparse activity; make this
      // fixture's new session loaded/idle so its activity representation changes.
      getActiveSession: () => changed ? { phase: 'idle' } : undefined,
      yields: new Map(), inputs: new Map(),
    } as unknown as SessionManager
    const app = new Hono()
    sessionsApiPlugin(manager)(app)
    return app
  }
  const app = makeApp('a')
  const url = `/api/sessions/${endpoint}`
  const first = await app.request(url)
  const body = await first.text()
  const etag = first.headers.get('ETag')!
  assert.ok(etag)
  assert.equal(first.headers.get('Cache-Control'), 'no-store')
  const same = await app.request(url, { headers: { 'If-None-Match': `"unrelated", W/${etag}` } })
  assert.equal(same.status, 304)
  assert.equal(await same.text(), '')
  assert.equal(same.headers.get('ETag'), etag)
  assert.equal(same.headers.get('Cache-Control'), 'no-store')
  assert.equal(reads, 2)
  for (const [target, requestUrl] of [[app, `${url}?variant=other`], [makeApp('b'), url]] as const) {
    const other = await target.request(requestUrl, { headers: { 'If-None-Match': etag } })
    assert.equal(other.status, 200)
    assert.equal(await other.text(), body)
  }
  const unmatched = await app.request(url, { headers: { 'If-None-Match': '"missing"' } })
  assert.equal(unmatched.status, 200)
  assert.equal(await unmatched.text(), body)
  changed = true
  const fresh = await app.request(url, { headers: { 'If-None-Match': etag } })
  assert.equal(fresh.status, 200)
  assert.notEqual(fresh.headers.get('ETag'), etag)
  assert.notEqual(await fresh.text(), body)
})


test('navigation summary omits physical nodes and arbitrary config while preserving logical metadata', async () => {
  const states = [
    { sessionId: 'web:root', segmentIndex: 1_000_000_000, name: 'Root', config: { model: 'chosen', contextWindow: 1234, systemPrompt: 'must not transfer' } },
    { sessionId: 'web:fork', segmentIndex: 0, name: 'Fork', parent: { physicalId: 'web_root-12', index: 4 } },
    { sessionId: 'task:child', segmentIndex: 0, mode: 'task', agentType: 'sub', parentSessionId: 'web:root', description: 'Child work', executionStatus: 'running' },
  ]
  const manager = {
    projectId: 'a',
    listHistorySessions: async () => states,
    listSummaryStates: async () => states,
    historySessionSummary: (state: SessionState) => state,
    readSessionState: async (id: string) => states.find(state => state.sessionId === id),
    getFirstUserMessage: async () => { throw new Error('Named navigation rows must not read history') },
    getSessionInferenceDefaults: () => ({ model: 'default' }),
    isWaitingForCall: (id: string) => id === 'web:root',
    yields: new Map(), inputs: new Map(),
  } as unknown as SessionManager
  const app = new Hono()
  sessionsApiPlugin(manager)(app)
  const response = await app.request('/api/sessions/summary')
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.nodes, undefined)
  assert.equal(body.sessions.length, 3)
  body.sessions = ['web:root', 'web:fork', 'task:child'].map(id => body.sessions.find((row: { sessionId: string }) => row.sessionId === id))
  assert.deepEqual(Object.keys(body.sessions[0]).sort(), ['sessionId', 'mode', 'agentType', 'parentSessionId', 'executionStatus', 'waitingForCall', 'completed', 'hasCron', 'hasBackgroundTasks', 'topic', 'inferenceOverrides', 'inferenceDefaults', 'lastActivityAt'].sort())
  assert.equal(body.sessions[0].config, undefined)
  assert.deepEqual(body.sessions[0].inferenceOverrides, { model: 'chosen', contextWindow: 1234 })
  assert.equal(JSON.stringify(body).includes('must not transfer'), false)
  assert.equal(body.sessions[0].waitingForCall, true)
  assert.equal(body.sessions[1].contextParentSessionId, 'web:root')
  assert.equal(body.sessions[2].parentSessionId, 'web:root')
  assert.equal(body.sessions[2].executionStatus, 'running')
  assert.equal(body.sessions[2].description, 'Child work')
  const unchanged = await app.request('/api/sessions/summary', { headers: { 'If-None-Match': response.headers.get('ETag')! } })
  assert.equal(unchanged.status, 304)
  const lastUserMessageAt = '2026-01-02T03:04:05Z'
  Object.assign(states[0]!, { lastUserMessageAt })
  const changed = await app.request('/api/sessions/summary', { headers: { 'If-None-Match': response.headers.get('ETag')! } })
  assert.equal(changed.status, 200)
  assert.equal((await changed.json()).sessions.find((row: SessionState) => row.sessionId === 'web:root').lastUserMessageAt, lastUserMessageAt)
  // The original inventory API is deliberately not reused: it lacks enrichment.
  const inventory = await (await app.request('/api/sessions')).json()
  assert.equal(inventory.sessions[1].contextParentSessionId, undefined)
})


test('summary reuses rows without N+1 reads and refreshes live dependencies without events', async () => {
  const states: SessionState[] = Array.from({ length: 20 }, (_, i) => ({ sessionId: `s${i}`, segmentIndex: 0 }))
  let messageReads = 0, defaults = 'default', waiting = false
  const yields = new Map(), inputs = new Map()
  const jobs: import('../cron/service.ts').CronJob[] = []
  const tasks: ReturnType<import('../agent/background-task.ts').BackgroundTaskManager['listTasks']> = []
  const manager = {
    listSummaryStates: async () => states,
    historySessionSummary: SessionManager.prototype.historySessionSummary,
    readSessionState: async () => { throw new Error('N+1 state read') },
    getFirstUserMessage: async () => { messageReads++; return 'First message' },
    getSessionInferenceDefaults: () => ({ model: defaults }),
    isWaitingForCall: (id: string) => id === 's0' && waiting,
    yields, inputs,
  } as unknown as SessionManager
  const app = new Hono()
  sessionsApiPlugin(manager, { cron: { listJobs: () => jobs }, backgroundTasks: { listTasks: () => tasks } })(app)
  const load = async () => {
    const response = await app.request('/api/sessions/summary')
    assert.equal(response.status, 200)
    return (await response.json()).sessions
  }
  await load(); assert.equal(messageReads, 20)
  await load(); assert.equal(messageReads, 20, 'unchanged rows do not reread logs')
  states[0].workingContext = 'large execution context'.repeat(10000)
  states[0].lastKnownTokens = 80000
  await load(); assert.equal(messageReads, 20, 'execution-only churn does not dirty navigation')
  states[0].completed = true
  assert.equal((await load())[0].completed, true)
  assert.equal(messageReads, 21, 'single row mutation only assembles that row')
  assert.equal((await load())[0].finalReplyTimes, undefined)
  states[0].finalReplyTimes = ['2026-02-02T00:00:00.001Z']
  assert.deepEqual((await load())[0].finalReplyTimes, states[0].finalReplyTimes)
  assert.equal(messageReads, 22, 'reply metadata alone refreshes only its own cached row')
  jobs.push({ id: 'job', schedule: 'every 1h', createdAt: '2026-01-01', target: { sessionId: 's0' } })
  assert.equal((await load())[0].hasCron, true)
  jobs[0].enabled = false; assert.equal((await load())[0].hasCron, false)
  tasks.push({ id: 'bg', sessionId: 's0', status: 'running' } as typeof tasks[number])
  assert.equal((await load())[0].hasBackgroundTasks, true)
  tasks[0].status = 'completed'; assert.equal((await load())[0].hasBackgroundTasks, false)
  waiting = true; assert.equal((await load())[0].executionStatus, 'waiting')
  waiting = false; yields.set('s0', {}); assert.notEqual((await load())[0].executionStatus, 'waiting', 'retired Yield records are not outstanding questions')
  yields.clear(); inputs.set('s0', {}); assert.equal((await load())[0].executionStatus, 'waiting')
  inputs.clear(); assert.notEqual((await load())[0].executionStatus, 'waiting')
  defaults = 'new-default'; assert.equal((await load())[0].inferenceDefaults.model, defaults)
  states[0].config = { model: 'override' }; assert.equal((await load())[0].inferenceOverrides.model, 'override')
  states[0].name = 'Renamed'; assert.equal((await load())[0].topic, 'Renamed')
  const beforeRecreation = messageReads
  states[1] = { ...states[1] }
  await load(); assert.equal(messageReads, beforeRecreation + 1, 'recreated state identity cannot inherit an old log title')
  states[1].parent = { id: states[0].sessionId, physicalId: physicalSessionId(states[0], 1) }
  assert.equal((await load())[1].contextParentSessionId, undefined)
  states[0].segmentIndex = 1
  assert.equal((await load())[1].contextParentSessionId, states[0].sessionId, 'owner rollover dirties dependent child')
  states.shift(); assert.equal((await load()).length, 19)
  assert.equal((await load())[0].contextParentSessionId, undefined, 'owner deletion clears context edge')
  states.push({ sessionId: 'created', segmentIndex: 0, name: 'New' })
  assert.equal((await load()).find((row: { sessionId: string }) => row.sessionId === 'created').topic, 'New')
})


test('readonly logical, shallow, paginated and physical history share null omission', async () => {
  let messages: Record<string, unknown>[] = [{ role: 'assistant', content: null, reasoning_content: null,
    reasoning_text: null, tool_calls: [{ id: 'call', function: { name: 'read', arguments: '{"value":null}' } }] }]
  const app = new Hono()
  testSessionsApiPlugin({
    listHistorySessions: async () => [{ sessionId: 'logical' }],
    listHistoryStates: async () => [], readFirstRecord: async () => null,
    readSessionState: async () => ({ sessionId: 'logical', segmentIndex: 0 }),
    getHistory: async () => ({ messages, total: messages.length }),
    getCommandResults: async () => [], getYieldRecords: async () => [],
  } as unknown as SessionManager)(app)
  const read = async (path: string) => (await app.request(`/api/sessions/${path}`)).json()
  const base = await read('logical?shallow=true&snapshot=')
  assert.equal('content' in base.data.messages[0], false)
  assert.equal(messages[0].content, null)
  for (const path of ['logical', 'logical?shallow=true', 'logical?pageSize=1', 'physical-0', 'physical-0?shallow=true', 'physical-0?pageSize=1']) {
    assert.deepEqual((await read(path)).messages, base.data.messages, path)
  }
  messages = base.data.messages
  const query = `shallow=true&snapshot=${base.revision}&historyCount=1&historyRevision=${base.historyRevision}&metadataRevision=${base.metadataRevision}`
  assert.equal((await read(`logical?${query}`)).unchanged, true, 'null vs absent cannot cause a rewrite')
  messages.push({ role: 'tool', content: [{ type: 'text', text: '', value: null }], reasoning_text: null })
  const delta = await read(`logical?${query}`)
  const fresh = await read('logical?shallow=true&snapshot=')
  assert.equal(delta.revision, fresh.revision)
  assert.equal(delta.historyRevision, fresh.historyRevision)
  assert.deepEqual(delta.delta.messages, [{ role: 'tool', content: [{ type: 'text', text: '', value: null }] }])
})


test('sidebar navigation excludes removed connections before enrichment but preserves explicit history and last-known catalog on errors', async () => {
  const { channelSessionId } = await import('../bus/events.ts')
  const botId = (id: string) => channelSessionId({ projectId: 'a', botInstanceId: id, platform: 'qq', conversationId: 'group:room' }).replace(/^channel-inbox:/, 'bot:')
  const current = botId('current'), removed = botId('removed')
  const states = [current, removed, 'web:normal'].map(sessionId => ({ sessionId, segmentIndex: 0, projectId: 'a', name: sessionId }))
  const enriched: string[] = []
  const manager = {
    projectId: 'a',
    listSummaryStates: async () => states,
    historySessionSummary: (state: unknown) => state,
    getSessionInferenceDefaults: (id: string) => { enriched.push(id); return { model: 'test' } },
    getFirstUserMessage: async () => null,
    yields: new Map(), inputs: new Map(),
  } as unknown as SessionManager
  let catalog = [{ id: 'current', platform: 'qq' }]
  let unavailable = false
  const app = new Hono()
  sessionsApiPlugin(manager, { sidebarConnections: () => { if (unavailable) throw new Error('temporary'); return catalog } })(app)
  const read = async (suffix = '?scope=navigation') => {
    const response = await app.request('/api/sessions/summary' + suffix)
    assert.equal(response.status, 200)
    return (await response.json()).sessions.map((row: { sessionId: string }) => row.sessionId)
  }
  assert.deepEqual(await read(), [current, 'web:normal'])
  assert.deepEqual(enriched, [current, 'web:normal'], 'Removed connections incur no row enrichment/history fallback work')
  unavailable = true
  assert.deepEqual(await read(), [current, 'web:normal'])
  unavailable = false
  catalog = []
  assert.deepEqual(await read(), ['web:normal'])
  assert.deepEqual(await read('?scope=full'), [current, removed, 'web:normal'])
  assert.deepEqual(await read('?scope=navigation&sessionIds=' + encodeURIComponent(JSON.stringify([removed]))), [removed])
  assert.equal(states.length, 3, 'Projection filtering never deletes persisted records')
})

test('navigation summary exposes touchedFolderIds and invalidates cache when touchedFolderIds changes', async () => {
  let state: SessionState = {
    sessionId: 'web:touched-summary',
    segmentIndex: 0,
    name: 'Touched Summary',
    folderId: 'folder-a',
  }
  const manager = {
    projectId: 'a',
    listHistorySessions: async () => [state],
    listSummaryStates: async () => [state],
    historySessionSummary: (s: SessionState) => s,
    readSessionState: async () => state,
    getFirstUserMessage: async () => null,
    getSessionInferenceDefaults: () => ({}),
    yields: new Map(),
    inputs: new Map(),
  } as unknown as SessionManager
  const app = new Hono()
  sessionsApiPlugin(manager)(app)

  const first = await app.request('/api/sessions/summary')
  assert.equal(first.status, 200)
  const firstBody = await first.json() as { sessions: Array<{ sessionId: string; touchedFolderIds?: string[] }> }
  assert.equal(firstBody.sessions[0]?.touchedFolderIds, undefined)

  state = { ...state, touchedFolderIds: ['folder-b'] }
  const second = await app.request('/api/sessions/summary')
  assert.equal(second.status, 200)
  const secondBody = await second.json() as { sessions: Array<{ sessionId: string; touchedFolderIds?: string[] }> }
  assert.deepEqual(secondBody.sessions[0]?.touchedFolderIds, ['folder-b'])
})

test('navigation revalidates agent-created attention eligibility independently of admission time', async () => {
  const state: SessionState = { projectId: 'p', sessionId: 'web:chat-created', segmentIndex: 0,
    topic: 'Created', createdBySessionId: 'creator', parentSessionId: null }
  const manager = { projectId: 'p', listSummaryStates: async () => [state], inputs: new Map(),
    historySessionSummary: SessionManager.prototype.historySessionSummary, getSessionInferenceDefaults: () => null } as unknown as SessionManager
  const app = new Hono()
  sessionsApiPlugin(manager)(app)
  const load = async () => (await (await app.request('/api/sessions/summary?scope=navigation')).json()).sessions[0]
  assert.equal((await load()).attentionEligible, false)
  state.lastUserMessageAt = '2025-01-01T01:00:00.000Z'
  assert.equal((await load()).attentionEligible, true)
  state.channelBoundary = { bindingId: 'private-channel' } as SessionState['channelBoundary']
  const blocked = await load()
  assert.equal(blocked.attentionEligible, false)
  assert.equal(blocked.lastUserMessageAt, state.lastUserMessageAt)
  assert.equal(JSON.stringify(blocked).includes('private-channel'), false)
  delete state.channelBoundary
  assert.equal((await load()).attentionEligible, true)
})

test('inventory defaults failures aggregate per reader, never expose row IDs and never cache a broken binding', async t => {
  let now = 123, broken = true
  t.mock.method(performance, 'now', () => now)
  const errors = t.mock.method(console, 'error', () => {})
  const states = Array.from({ length: 100 }, (_, i) => ({ sessionId: `web:private-${i}`, segmentIndex: 0, name: 'Synthetic' }))
  const manager = {
    listSummaryStates: async () => states, inputs: new Map(),
    getSessionInferenceDefaults: () => {
      if (broken) throw new Error('private-error-content')
      return { model: 'recovered' }
    },
  } as unknown as SessionManager
  const read = createSessionInventoryReader(manager)
  for (let i = 0; i < 3; i++) assert.equal((await read()).sessions[0].inferenceDefaults, null)
  assert.equal(errors.mock.callCount(), 1)
  assert.match(String(errors.mock.calls[0]!.arguments[0]), /failedRows=100 failedPulls=1/)
  await createSessionInventoryReader(manager)()
  assert.equal(errors.mock.callCount(), 2, 'another Project is not suppressed')
  broken = false
  now += 60_000
  assert.deepEqual((await read()).sessions[0].inferenceDefaults, { model: 'recovered' })
  assert.equal(errors.mock.callCount(), 3)
  assert.match(String(errors.mock.calls[2]!.arguments[0]), /failedRows=200 failedPulls=2/)
  assert.doesNotMatch(JSON.stringify(errors.mock.calls.map(call => call.arguments)), /private/)
})
