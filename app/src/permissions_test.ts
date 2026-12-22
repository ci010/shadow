import assert from 'node:assert/strict'
import test from 'node:test'
import { createPermissionClient, type RetainedCopy } from './permissions.ts'

const base = 'https://main.invalid/owner/projects/alpha/'
const pending = [{ id: 'request', requestedBy: 'alpha', deviceId: 'peer', label: 'Browser', resourceId: 'abc', capability: 'browser.live-attach', expiresAt: new Date(Date.now() + 60000).toISOString() }]
const state = { entries: [], activity: [], pending }
const copy: RetainedCopy = { id: 'copy', projectId: 'alpha', label: 'Profile', active: false, createdAt: new Date().toISOString() }

test('owner transport preserves the host prefix and sends only the prompt decision, not the resource', async () => {
  const abort = new AbortController()
  const calls: Request[] = []
  const client = createPermissionClient(base, abort.signal, async (url, init) => {
    calls.push(new Request(url, init))
    return Response.json(state)
  })
  assert.deepEqual(await client.pending(), pending)
  assert.equal(calls[0].url, 'https://main.invalid/owner/api/permissions/pending')
  assert.equal(calls[0].cache, 'no-store')
  for (const decision of ['once', 'allow', 'dismiss', 'block'] as const) {
    const action = { action: 'resolve' as const, id: 'request', decision }
    await client.snapshot(action)
    const call = calls.at(-1)!
    assert.equal(call.url, 'https://main.invalid/owner/api/permissions')
    assert.equal(call.method, 'POST')
    assert.equal(call.redirect, 'error')
    assert.deepEqual(await call.json(), action)
  }
  abort.abort()
  assert.equal(calls[0].signal.aborted, true)
})

test('unknown permissions and malformed or unauthorized responses cannot become prompts or deletable copies', async () => {
  const client = (data: unknown, status = 200) => createPermissionClient(base, new AbortController().signal, async () => Response.json(data, { status }))
  for (const capability of ['unknown', 'constructor', '__proto__']) {
    await assert.rejects(client({ pending: [{ ...pending[0], capability }] }).pending())
  }
  await assert.rejects(client(state, 403).snapshot())
  await assert.rejects(client({ ...state, entries: [{ ...pending[0], key: 'k', decision: 'once' }] }).snapshot())
  await assert.rejects(client({ copies: [{ ...copy, active: 0 }] }).copies())
})

test('active copies never dispatch deletion; inactive copy deletion sends only its id', async () => {
  const requests: Request[] = []
  const client = createPermissionClient(base, new AbortController().signal, async (url, init) => {
    requests.push(new Request(url, init))
    return Response.json({ copies: [] })
  })
  await assert.rejects(client.remove({ ...copy, active: true }))
  assert.equal(requests.length, 0)
  await client.remove(copy)
  assert.equal(requests[0].url, 'https://main.invalid/owner/api/permissions/copies')
  assert.deepEqual(await requests[0].json(), { id: 'copy' })
})
