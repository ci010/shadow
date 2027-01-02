import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Hono } from 'hono'
import { encodeDeviceChallengeProtocol } from '../cluster/device-challenge.ts'
import type { MainCluster } from '../cluster/main-cluster.ts'
import { conditionalSessionJson } from '../sessions/conditional-json.ts'
import { DEVICE_UI_PREFIX, DeviceUiAccess } from './device-ui-access.ts'

test('device proxy revalidates authenticated snapshots but still rejects redirects', async t => {
  const auth = { version: 1 as const, deviceId: 'test', nodeId: 'child', credentialId: 'synthetic' }
  const access = new DeviceUiAccess({
    authority: { verify: async () => auth }, registry: { authenticate() {} },
  } as unknown as MainCluster)
  t.after(() => access.close())
  const main = new Hono()
  main.get('/api/sessions/stages', c => {
    assert.ok(access.authorizeMain(c.req.raw))
    c.header('Set-Cookie', 'fixture=private')
    return conditionalSessionJson(c, 'default', { stages: {} })
  })
  main.get('/api/redirect', c => c.redirect('https://example.invalid/', 307))
  const proxy = access.createGateway(main)
  const proof = encodeDeviceChallengeProtocol({ ...auth, challengeId: 'fixture', signature: 'fixture' })
  const session = await proxy.request(`${DEVICE_UI_PREFIX}/session`, { method: 'POST', headers: { Authorization: `Device ${proof}` } })
  assert.equal(session.status, 201)
  const { token } = await session.json()
  const path = `${DEVICE_UI_PREFIX}/proxy?path=/api/sessions/stages`
  const headers = new Headers({ Authorization: `Bearer ${token}` })
  const first = await proxy.request(path, { headers })
  assert.equal(first.status, 200)
  const etag = first.headers.get('ETag')
  assert.ok(etag)
  headers.set('If-None-Match', etag)
  const next = await proxy.request(path, { headers })
  assert.equal(next.status, 304)
  assert.equal(next.body, null)
  assert.equal(next.headers.get('ETag'), etag)
  assert.equal(next.headers.get('Set-Cookie'), null)
  assert.equal(next.headers.get('Cache-Control'), 'no-store')
  assert.equal((await proxy.request(`${DEVICE_UI_PREFIX}/proxy?path=/api/redirect`, { headers })).status, 502)
  access.revokeNode(auth.nodeId)
  assert.equal((await proxy.request(path, { headers })).status, 401)
})
