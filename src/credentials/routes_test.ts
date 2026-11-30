import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { Hono } from 'hono'
import { withTempWorkspace } from '../testing/workspace.ts'
import { GatewayClientAddressRegistry, registerGatewayRoutes } from '../gateway/server.ts'
import { CredentialStore } from './store.ts'
import { CredentialRequests } from './requests.ts'
import { credentialsPlugin } from './routes.ts'

const origin = 'http://127.0.0.1:43123', credential = 'synthetic-launch-credential'

test('credential HTTP APIs retain desktop authorization, foreign-origin rejection, Project/request isolation and secret-free receipts', async () => {
  await withTempWorkspace(async workspace => {
    const clientAddresses = new GatewayClientAddressRegistry()
    const authorize = (request: Request) => request.headers.get('authorization') === `Bearer ${credential}`
    const a = new CredentialStore(join(workspace, 'a')), b = new CredentialStore(join(workspace, 'b'))
    const requestsA = new CredentialRequests({ projectId: 'a', credentials: a })
    const requestsB = new CredentialRequests({ projectId: 'b', credentials: b })
    const app = new Hono()
    const projectA = new Hono(), projectB = new Hono()
    credentialsPlugin(a, authorize, requestsA)(projectA)
    credentialsPlugin(b, authorize, requestsB)(projectB)
    registerGatewayRoutes(app, [gateway => {
      gateway.route('/projects/a', projectA); gateway.route('/projects/b', projectB)
    }], { launchCredential: credential, clientAddresses }, {})
    const request = (path: string, init: RequestInit = {}) => {
      const req = new Request(origin + path, init)
      clientAddresses.capture(req, { transport: 'tcp', hostname: '127.0.0.1' })
      return app.request(req)
    }
    try {
      const headers = { authorization: `Bearer ${credential}`, origin, 'content-type': 'application/json' }
      const pending = requestsA.request({ name: 'service-key', purpose: 'Approved service' }, new AbortController().signal, 'web:owner-a')
      const id = requestsA.pending()!.id
      const path = `/projects/a/api/credential-requests/${id}`
      for (const deniedHeaders of [{}, { cookie: 'removed-browser-session=fixture' }, { ...headers, origin: 'https://foreign.test' }] as Record<string, string>[]) {
        const result = await request(path, { method: 'POST', headers: deniedHeaders, body: JSON.stringify({ value: 'synthetic-secret' }) })
        assert.ok([401, 403].includes(result.status), String(result.status))
        assert.deepEqual(a.names(), [])
        assert.equal(requestsA.pending()?.id, id)
      }
      assert.equal((await request(`/projects/b/api/credential-requests/${id}`, { method: 'POST', headers, body: JSON.stringify({ value: 'synthetic-secret' }) })).status, 409)
      assert.deepEqual(b.names(), [])
      const metadata = await request('/projects/a/api/credential-requests', { headers })
      assert.equal(metadata.headers.get('cache-control'), 'no-store')
      assert.equal((await metadata.json()).request.sessionId, 'web:owner-a')
      const invalid = await request(path, { method: 'POST', headers, body: JSON.stringify({ value: 'synthetic-secret', projectId: 'b' }) })
      assert.equal(invalid.status, 400)
      const saved = await request(path, { method: 'POST', headers, body: JSON.stringify({ value: 'synthetic-secret' }) })
      assert.equal(saved.status, 200)
      assert.equal(saved.headers.get('cache-control'), 'no-store')
      assert.doesNotMatch(await saved.text(), /synthetic-secret/)
      assert.equal((await pending).status, 'saved')
      assert.equal(a.resolve('service-key'), 'synthetic-secret')
      assert.equal((await request(path, { method: 'POST', headers, body: JSON.stringify({ value: 'replacement' }) })).status, 409)
      const names = await request('/projects/a/api/credentials', { headers })
      assert.equal(names.headers.get('cache-control'), 'no-store')
      assert.deepEqual(await names.json(), { names: ['service-key'] })
      const management = '/projects/a/api/project-secrets/keys'
      assert.equal((await request(management)).status, 401)
      const keys = await request(management, { headers })
      assert.equal(keys.status, 200)
      assert.equal(keys.headers.get('cache-control'), 'no-store')
      assert.deepEqual(await keys.json(), { names: ['service-key'] })
      assert.deepEqual(await (await request('/projects/b/api/project-secrets/keys', { headers })).json(), { names: [] })
      const deleted = await request(`${management}/service-key`, { headers, method: 'DELETE' })
      assert.equal(deleted.status, 200)
      assert.deepEqual(await deleted.json(), { deleted: true })
      assert.deepEqual(a.names(), [])
      for (const old of ['credentials', 'credential-requests', 'publication-requests', 'probe-requests']) {
        assert.equal((await request(`/projects/a/api/agent-resources/${old}`, { headers })).status, 404)
      }
    } finally { requestsA.stop(); requestsB.stop() }
  })
})

test('sensitive cache management is authorized, metadata-only, isolated and invalidates reservations', async () => {
  const { BotSensitiveCache } = await import('../bots/sensitive.ts')
  await withTempWorkspace(async workspace => {
    let now = 100
    const cache = new BotSensitiveCache(() => now)
    const other = new BotSensitiveCache(() => now)
    const signal = new AbortController().signal
    await cache.call('scope-a', 'set', { key: 'token', value: 'PRIVATE_CANARY', ttlMs: 100 }, signal)
    await cache.call('scope-b', 'set', { key: 'token', value: 'OTHER_CANARY', ttlMs: 100 }, signal)
    const app = new Hono()
    credentialsPlugin(new CredentialStore(workspace), request => request.headers.get('authorization') === 'approved', undefined, cache)(app)
    const headers = { authorization: 'approved' }
    assert.equal((await app.request('/api/sensitive-cache')).status, 401)
    const response = await app.request('/api/sensitive-cache', { headers })
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const text = await response.text()
    assert.doesNotMatch(text, /PRIVATE_CANARY|OTHER_CANARY|value|owner/)
    const { entries } = JSON.parse(text)
    assert.equal(entries.length, 2)
    assert.notEqual(entries[0].id, entries[1].id)
    const id = entries[0].id
    assert.equal((await app.request(`/api/sensitive-cache/${id}`, { method: 'DELETE' })).status, 401)
    assert.equal(cache.list().length, 2)
    assert.equal((await app.request(`/api/sensitive-cache/${id}`, { method: 'DELETE', headers })).status, 200)
    assert.equal(cache.list().length, 1)
    assert.deepEqual(other.list(), [])
    now = 201
    assert.deepEqual(cache.list(), [])
    const reservation = await cache.call('scope-a', 'acquire', { key: 'token' }, signal) as { owner: string }
    cache.delete(id)
    await assert.rejects(cache.call('scope-a', 'set', { key: 'token', owner: reservation.owner, value: 'late', ttlMs: 100 }, signal), /reservation expired/)
    cache.close(); other.close()
  })
})
