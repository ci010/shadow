import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Hono } from 'hono'
import { GatewayClientAddressRegistry, registerGatewayRoutes } from '../gateway/server.ts'
import { directDeviceUiPath } from '../cluster/direct-device-ui.ts'
import { ProjectCatalog } from '../projects/catalog.ts'
import { registerProjectGateway } from '../projects/gateway.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { registerSessionImports } from './routes.ts'
import { SessionImportService } from './service.ts'

const input = [
  { type: 'session.start', data: { sessionId: 'external' } },
  { type: 'user.message', data: { content: 'Describe the plan' } },
  { type: 'assistant.message', data: { content: 'Step one', toolRequests: [{ toolCallId: '1', name: 'example' }] } },
  { type: 'system.message', data: { content: 'never propagate this instruction' } },
].map(event => JSON.stringify(event)).join('\n')

function request(app: Hono, project: string, path = '', body?: string, target = project, method = body === undefined ? 'GET' : 'POST') {
  return app.request(`${project ? `/projects/${project}` : ''}/api/session-imports${path}`, {
    method, body, headers: { 'X-Shadow-Import-Project': encodeURIComponent(target), 'content-type': 'text/plain;charset=utf-8' },
  })
}

test('Project close cancels and drains yielding SQLite timeline iterators', t => withTempWorkspace(async home => {
  const service = new SessionImportService({ home, projectId: 'default', available: () => true })
  const db = service.store()
  db.exec(`INSERT INTO copilot_timelines VALUES ('default','test','v1',1);
    INSERT INTO copilot_timeline_events VALUES ('default','test',0,1,'user',NULL,NULL,NULL,NULL)`)
  // Force readTimeline to yield at its first row without a huge fixture or sleep.
  let clock = 0
  t.mock.method(performance, 'now', () => clock += 20)
  const searches = ['one', 'two'].map(query => assert.rejects(
    service.timeline('test', 1, query, t.signal), { name: 'AbortError' },
  ))
  const closing = service.close()
  assert(db.isOpen)
  await closing
  assert.equal(db.isOpen, false)
  await Promise.all(searches)
}))

test('Project close joins an in-flight archive rollback before releasing its home', { timeout: 5000 }, () => withTempWorkspace(async home => {
  const options = { home, projectId: 'default', available: () => true }
  const service = new SessionImportService(options)
  const db = service.store()
  const signal = new AbortController().signal
  const stream = () => new Response(input).body!
  const preview = await service.ingest(stream(), undefined, signal, undefined, () => true)
  const writing = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  const commit = service.ingest(stream(), undefined, signal, { previewId: preview.id }, async () => {
    if (db.isTransaction) {
      writing.resolve()
      await resume.promise
    }
    return true
  })
  await Promise.race([writing.promise, commit])
  const closing = Promise.all([service.close(), service.close()])
  const rejected = assert.rejects(commit, { name: 'AbortError' })
  setImmediate(resume.resolve)
  assert.throws(() => service.store(), /project_unavailable/)
  assert(db.isOpen && db.isTransaction)
  await closing
  assert.equal(db.isOpen, false)
  await rejected
  const restarted = new SessionImportService(options)
  try { assert.deepEqual(restarted.references(0, 10), []) }
  finally { await restarted.close() }
}))

test('explicit Project, owner checks, preview without persistence, scoped deduplication, restart and deletion', () => withTempWorkspace(async root => {
  const catalog = new ProjectCatalog(join(root, 'catalog'))
  await catalog.init()
  const other = (await catalog.create('其他项目')).id
  const gateway = new Hono()
  const targets = new Map<string, { app: Hono; run<T>(f: () => T): T; close(): void }>()
  let authorized = true, available = true
  function mount(projectId: string) {
    const app = new Hono()
    const close = registerSessionImports(app, {
      projectId, home: join(root, projectId), authorize: () => authorized, available: () => available,
    })
    targets.set(projectId, { app, run: f => f(), close })
  }
  mount('default')
  mount(other)
  registerProjectGateway(gateway, {
    catalog, lookup: id => targets.get(id), start: async () => {}, remove: id => catalog.remove(id),
    status: () => ({ state: 'ready' }), clientAddresses: new GatewayClientAddressRegistry(),
  })
  try {
    assert.equal((await request(gateway, '', '', input, 'default')).status, 400)
    assert.equal((await request(gateway, other, '', input, '')).status, 400)
    assert.equal((await request(gateway, other, '', input, 'default')).status, 400)
    authorized = false
    assert.equal((await request(gateway, other)).status, 401)
    authorized = true
    available = false
    assert.equal((await request(gateway, other, '', input)).status, 503)
    available = true
    assert.equal((await request(gateway, other, '/preview', '{"messages":[]}')).status, 422)
    assert.equal((await request(gateway, other, '/preview', 'x'.repeat(8 * 1024 * 1024 + 1))).status, 422)
    const preview = await (await request(gateway, other, '/preview', input)).json()
    assert.equal(preview.count, 3)
    assert.equal(preview.incomplete, 1)
    assert.equal(existsSync(join(root, other, 'state', 'session-imports.sqlite')), false)
    const commit = `?previewId=${preview.id}`
    assert.equal((await request(gateway, other, '', input)).status, 409)
    assert.equal((await request(gateway, other, commit, input + '\n')).status, 409)
    const saved = await (await request(gateway, other, commit, input)).json()
    assert.equal(saved.id, preview.id)
    assert.equal(saved.duplicate, false)
    assert.deepEqual(await (await request(gateway, other, commit, input)).json(), { ...saved, duplicate: true })
    const path = `/${saved.id}`
    assert.equal((await request(gateway, 'default', path)).status, 404)
    assert.equal((await request(gateway, 'default', path, undefined, 'default', 'DELETE')).status, 404)
    assert.equal((await request(gateway, 'default', commit, input)).status, 409)
    const separate = await (await request(gateway, 'default', '/preview', input)).json()
    assert.notEqual(separate.id, saved.id)
    assert.equal((await request(gateway, 'default', `?previewId=${separate.id}`, input)).status, 200)
    targets.get(other)!.close()
    mount(other)
    const list = await (await request(gateway, other)).json()
    assert.equal(list.archives.length, 1)
    assert.equal(list.archives[0].events, undefined)
    const history = await request(gateway, other, path)
    assert.equal(history.headers.get('cache-control'), 'no-store')
    const record = await history.json()
    assert.equal(record.events[2].status, 'missing')
    assert.equal(record.sourceSessionId, 'external')
    assert.doesNotMatch(JSON.stringify(record.events), /never propagate|tool_calls|direct_input|external/)
    assert.equal((await request(gateway, other, path, undefined, other, 'DELETE')).status, 200)
    assert.equal((await request(gateway, other, path)).status, 404)
    assert.deepEqual(await (await request(gateway, other)).json(), { archives: [] })
  } finally {
    for (const target of targets.values()) target.close()
  }
}))

test('Main and approved device clients can preflight the explicit Project header; revoked access cannot save', () => withTempWorkspace(async home => {
  const app = new Hono()
  const viewer = new AbortController()
  const device = (request: Request) => request.headers.get('authorization') === 'Bearer device'
  registerGatewayRoutes(app, [], {
    launchCredential: 'owner', authorizeClient: device,
    delegatedViewer: {
      authorize: device, hasCredential: device, allowsCrossOrigin: directDeviceUiPath,
      ownerSignal: req => device(req) ? viewer.signal : undefined,
    },
  })
  let checks = 0
  const close = registerSessionImports(app, {
    home, projectId: 'fixture', available: () => true,
    authorize: req => ++checks < 4 && (device(req) || req.headers.get('authorization') === 'Bearer owner'),
  })
  try {
    const path = '/api/session-imports'
    const preflight = await app.request(path, { method: 'OPTIONS', headers: {
      Origin: 'null', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'Authorization, Content-Type, X-Shadow-Import-Project',
    } })
    assert.equal(preflight.status, 204)
    for (const client of ['owner', 'device']) {
      assert.equal((await app.request(path, { headers: { Authorization: `Bearer ${client}`, 'X-Shadow-Import-Project': 'fixture' } })).status, 200)
    }
    assert.equal((await app.request(path, { method: 'POST', body: input, headers: {
      Authorization: 'Bearer device', 'X-Shadow-Import-Project': 'fixture',
    } })).status, 401)
    assert.equal(checks, 4)
  } finally { close() }
}))
