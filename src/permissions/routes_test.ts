import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Hono } from 'hono'
import { withTempWorkspace } from '../testing/workspace.ts'
import { PermissionBroker } from './broker.ts'
import { RetainedCopies, markCopyClosed } from './copies.ts'
import { permissionPlugin } from './routes.ts'

test('permissions are owner-only, strictly validated and never accept client-supplied resource grants', async () => {
  await withTempWorkspace(async home => {
    const broker = new PermissionBroker(join(home, 'test.json'))
    const app = new Hono()
    permissionPlugin(broker, new RetainedCopies(() => []), req => req.headers.has('x-fixture'))(app)
    try {
      for (const path of ['/api/permissions', '/api/permissions/pending', '/api/permissions/copies']) {
        assert.equal((await app.request(path)).status, 403)
        assert.equal((await app.request(path, { method: 'POST' })).status, 403)
        const response = await app.request(path, { headers: { 'x-fixture': '1' } })
        assert.equal(response.status, 200)
        assert.equal(response.headers.get('cache-control'), 'no-store')
      }
      const post = (body: unknown) => app.request('/api/permissions', { method: 'POST', headers: {
        'x-fixture': '1', 'Content-Type': 'application/json',
      }, body: JSON.stringify(body) })
      assert.equal((await post({ action: 'set', key: 'a'.repeat(64), decision: 'allow' })).status, 409)
      assert.equal((await post({ action: 'reset', resource: {} })).status, 400)
      assert.equal((await post({ action: 'resolve', id: 'not-a-uuid', decision: 'allow' })).status, 400)
    } finally { broker.close() }
  })
})

test('cleanup is scoped to released copies, not active, legacy, unknown or unrelated files', async () => {
  await withTempWorkspace(async home => {
    const storage = join(home, 'browser-profiles')
    const copies = new RetainedCopies(() => [{ id: 'default', home }])
    const released = join(storage, 'browser-ABC123', 'User Data')
    const protectedCopy = join(storage, 'browser-XYZa12', 'User Data')
    const foreign = join(storage, 'personal', 'User Data')
    for (const path of [released, protectedCopy, foreign]) await mkdir(path, { recursive: true })
    await markCopyClosed(storage, released)
    await markCopyClosed(storage, foreign)
    const inventory = await copies.list()
    assert.equal(inventory.length, 2)
    const active = inventory.find(item => item.active)!
    const closed = inventory.find(item => !item.active)!
    assert.equal(await copies.remove(active.id), false)
    assert.equal(await copies.remove('../personal'), false)
    assert.equal(await copies.remove(closed.id), true)
    assert.equal(await copies.remove(closed.id), false)
    assert.ok((await stat(foreign)).isDirectory())
    await writeFile(join(protectedCopy, '..', 'unexpected.txt'), 'keep')
    await markCopyClosed(storage, protectedCopy)
    assert.equal(await copies.remove(active.id), false)
  })
})
