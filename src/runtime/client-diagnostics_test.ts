import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { test } from 'node:test'
import { Hono } from 'hono'
import { MobileAccess } from '../gateway/mobile-access.ts'
import { GatewayClientAddressRegistry, registerGatewayRoutes } from '../gateway/server.ts'
import { ProjectCatalog } from '../projects/catalog.ts'
import { registerProjectGateway } from '../projects/gateway.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { ReadTool } from '../tools/read.ts'
import { VirtualFs } from '../vfs/virtual-fs.ts'
import { ClientDiagnostics, mountClientDiagnostics, registerClientDiagnostics } from './client-diagnostics.ts'
import { CLIENT_REPORT_LIMIT, parseClientReport, type ClientReport } from './client-diagnostics-wire.ts'

const endpoint = '/api/runtime/client-diagnostics'
const report: ClientReport = {
  version: 1, id: randomUUID(), createdAt: Date.now(), clientId: randomUUID(), platform: 'android', build: '0.1.2', webview: 123,
  events: [{ at: 1, kind: 'http', code: 'timeout', requestId: randomUUID(), n: 504, ms: 10000, attempt: 0, generation: 2, seq: 3 }],
}

test('closed wire accepts bounded counters and HTTP correlation only', () => {
  assert.deepEqual(parseClientReport(report), report)
  assert.ok(parseClientReport({ ...report, build: 'abcd0123', events: Array(120).fill(report.events[0]) }))
  for (const change of [{ version: 2 }, { id: 'invalid' }, { clientId: null }, { createdAt: -1 }, { webview: 1.5 },
    { build: 'key=private' }, { build: '01.2.3' }, { projectId: 'p' }, { platform: 'node' }, { events: [] }, { events: Array(121).fill(report.events[0]) }]) {
    assert.equal(parseClientReport({ ...report, ...change }), undefined)
  }
  for (const change of [{ code: 'anything' }, { at: null }, { kind: 'ws' }, { requestId: '/path' }, { n: -1 },
    { ms: NaN }, { seq: Number.MAX_SAFE_INTEGER + 1 }, { path: '/secret' }, { message: 'private' }]) {
    assert.equal(parseClientReport({ ...report, events: [{ ...report.events[0], ...change }] }), undefined)
  }
})

test('authenticated POST caps bytes, deduplicates, rejects conflicts and throttles across client IDs', async t => {
  let now = 1
  const store = new ClientDiagnostics(':memory:', () => now)
  t.after(() => store.close())
  const app = new Hono()
  registerClientDiagnostics(app, store, req => req.headers.get('authorization') === 'fixture')
  const post = (body: string, authorization = 'fixture') => app.request(endpoint, {
    method: 'POST', body, headers: { authorization, 'content-type': 'application/json' },
  })
  const data = JSON.stringify(report)
  assert.equal((await post(data, '')).status, 401)
  assert.equal((await post('invalid')).status, 400)
  assert.equal((await post(data.padEnd(CLIENT_REPORT_LIMIT + 1))).status, 413)
  assert.equal((await post(data.padEnd(CLIENT_REPORT_LIMIT))).status, 200)
  assert.deepEqual(await (await post(data)).json(), { id: report.id })
  assert.equal((await post(JSON.stringify({ ...report, platform: 'ios' }))).status, 409)
  assert.equal(store.index().length, 1)
  assert.equal((await app.request(endpoint)).status, 404)
  for (let i = 5; i < 30; i++) assert.equal((await post(data)).status, 200)
  assert.equal((await post(JSON.stringify({ ...report, id: randomUUID(), clientId: randomUUID() }))).status, 429)
  now += 60_000
  assert.equal((await post(data)).status, 200)
})

test('bounded persisted reports expire by receipt, not by client time or retries', async () => {
  await withTempWorkspace(async root => {
    let now = 1
    const path = join(root, 'reports.sqlite')
    const store = new ClientDiagnostics(path, () => now)
    try {
      const first = randomUUID()
      store.save({ ...report, id: first })
      for (let i = 0; i < 99; i++) store.save({ ...report, id: randomUUID() })
      store.save(report)
      assert.equal(store.index().length, 100)
      assert.throws(() => store.detail(first), /not found/)
      now += 100
      assert.equal(store.save(report), true)
    } finally { store.close() }
    const reopened = new ClientDiagnostics(path, () => now)
    try {
      assert.deepEqual(JSON.parse(reopened.detail(report.id)), { receivedAt: 1, report })
      now = 1 + 7 * 86_400_000
      assert.deepEqual(reopened.index(), [])
      assert.throws(() => reopened.detail(report.id), /not found/)
    } finally { reopened.close() }
  })
})

test('read-only VFS requires the direct private Web owner of this project and labels all pages', async t => {
  const store = new ClientDiagnostics(':memory:')
  t.after(() => store.close())
  store.save(report)
  const vfs = new VirtualFs()
  const owner = { sessionId: 'web:owner', projectId: 'a', channel: 'web', admin: true, inputSource: 'user', signal: new AbortController().signal } as ExecutionContext
  mountClientDiagnostics(vfs, store, 'a', id => id === owner.sessionId)
  const reader = new ReadTool(process.cwd(), vfs)
  const path = `v:diagnostics/${report.id}`
  assert.match(String(await reader.execute({ path: 'v:diagnostics', flag: 'l' }, owner)), /Untrusted client diagnostics[\s\S]*v:diagnostics\//)
  assert.match(String(await reader.execute({ path }, owner)), /Untrusted client diagnostics[\s\S]*timeout/)
  for (const change of [{ admin: false }, { sessionId: 'web:other' }, { projectId: 'b' }, { inputSource: 'event' }, { isGroup: true },
    { channel: 'discord' }, { scriptInvocation: true }, { javascriptInvocation: true }]) {
    const context = { ...owner, ...change } as ExecutionContext
    assert.throws(() => vfs.resolve(path, context), /direct owner/)
    await assert.rejects(vfs.directory('v:diagnostics', context), /direct owner/)
  }
  assert.throws(() => vfs.write(path, { content: '' }, owner), /read-only/)
})

test('paired mobile requests traverse MobileAccess, Main authorization and explicit Project routing', async () => {
  await withTempWorkspace(async root => {
    const catalog = new ProjectCatalog(join(root, 'home'))
    await catalog.init()
    const second = await catalog.create('Second')
    const clientAddresses = new GatewayClientAddressRegistry()
    const launchCredential = 'fixture-owner'
    const access = new MobileAccess({ publicOrigin: 'https://shadow.example.test', launchCredential, clientAddresses })
    const authorizeClient = (req: Request) => access.authorizeMain(req)
    const targets = new Map(catalog.list().map(project => {
      const app = new Hono()
      const store = new ClientDiagnostics(':memory:')
      registerClientDiagnostics(app, store, authorizeClient)
      return [project.id, { app, store, run: <T>(fn: () => T) => fn() }] as const
    }))
    try {
      const main = new Hono()
      registerGatewayRoutes(main, [], { launchCredential, clientAddresses, authorizeClient })
      registerProjectGateway(main, { catalog, lookup: id => targets.get(id), clientAddresses,
        start: async () => {}, remove: id => catalog.remove(id), status: () => ({ state: 'ready' }) })
      const remote = access.createGateway(main)
      const post = (path: string, body: unknown, token?: string) => {
        const request = new Request(`http://127.0.0.1:3123${path}`, { method: 'POST', body: JSON.stringify(body),
          headers: { origin: 'capacitor://localhost', 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) } })
        clientAddresses.capture(request, { transport: 'tcp', hostname: '127.0.0.1' })
        return remote.request(request)
      }
      const path = `/projects/${second.id}${endpoint}`
      assert.equal((await post(path, report)).status, 401)
      const pair = await post('/mobile/v1/pair', { code: access.createPairing().code })
      assert.equal(pair.status, 200)
      const { accessToken } = await pair.json()
      assert.equal((await post(endpoint, report, accessToken)).status, 400)
      assert.equal((await post(`/projects/missing${endpoint}`, report, accessToken)).status, 404)
      assert.deepEqual(await (await post(path, report, accessToken)).json(), { id: report.id })
      assert.equal(targets.get(second.id)?.store.index().length, 1)
      assert.deepEqual(targets.get('default')?.store.index(), [])
    } finally {
      access.close()
      for (const { store } of targets.values()) store.close()
    }
  })
})
