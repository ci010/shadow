import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createProjectSecretsClient } from './project-secrets.ts'
import { mountBotUi, settleBotUi } from '../testing/bot-ui-test-helpers.ts'

test('client uses scoped metadata endpoints and encoded DELETE without propagating error bodies', async () => {
  const calls: string[] = []
  const client = createProjectSecretsClient('http://localhost/projects/a', async (input, init) => {
    calls.push(`${init?.method} ${String(input)}`)
    assert.equal(init?.cache, 'no-store')
    return Response.json({ error: 'PRIVATE_CANARY' }, { status: 500 })
  })
  await assert.rejects(client.remove('secret', 'a/b', new AbortController().signal), error => !String(error).includes('PRIVATE_CANARY'))
  assert.deepEqual(calls, ['DELETE http://localhost/projects/a/api/project-secrets/keys/a%2Fb'])
})

test('settings shows only keys, requires confirmation, refreshes after deletion and handles unavailable Main', async t => {
  const calls: string[] = []
  let deleted = false
  t.mock.method(globalThis, 'fetch', async (input: URL | RequestInfo, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    calls.push(`${init?.method ?? 'GET'} ${path}`)
    if (init?.method === 'DELETE') { deleted = true; return Response.json({ deleted: true }) }
    return Response.json(path.endsWith('/keys') ? { names: deleted ? [] : ['service-key'] } : { entries: [] })
  })
  const view = mountBotUi(t, 'ProjectSecrets.vue', { apiBase: 'http://localhost/projects/a', available: true })
  await settleBotUi()
  assert.match(view.text(), /service-key/)
  assert.match(view.text(), /No sensitive cache entries/)
  const button = (label: string) => view.nodes().find(node => node.tag === 'button' && node.text === label)!
  await button('Delete').props.onClick()
  await settleBotUi()
  assert.equal(deleted, false)
  assert.match(view.text(), /cannot be undone/)
  await button('Confirm deletion').props.onClick()
  await settleBotUi()
  assert.equal(deleted, true)
  assert.match(view.text(), /No stored secrets/)
  assert.equal(calls.filter(call => call.startsWith('DELETE')).length, 1)
  const count = calls.length
  view.state.available = false
  await settleBotUi()
  assert.match(view.text(), /Main is unavailable/)
  assert.doesNotMatch(view.text(), /service-key/)
  assert.equal(calls.length, count)
})

test('cache key deletion uses opaque ID, cancel does not mutate, errors stay generic', async t => {
  const id = 'a'.repeat(64)
  const mutations: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: URL | RequestInfo, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    if (init?.method === 'DELETE') { mutations.push(path); return Response.json({ error: 'PRIVATE_CANARY' }, { status: 500 }) }
    return Response.json(path.endsWith('/keys') ? { names: [] } : { entries: [{ id, key: 'token', scope: 'opaque-scope', expiresAt: Date.now() + 10000 }] })
  })
  const view = mountBotUi(t, 'ProjectSecrets.vue', { apiBase: 'http://localhost/projects/a', available: true })
  await settleBotUi()
  await view.click('Delete')
  await view.click('Cancel')
  assert.deepEqual(mutations, [])
  await view.click('Delete')
  await view.click('Confirm deletion')
  assert.deepEqual(mutations, [`/projects/a/api/project-secrets/cache/${id}`])
  assert.match(view.text(), /Could not manage secrets/)
  assert.doesNotMatch(view.text(), /PRIVATE_CANARY/)
  assert.match(view.text(), /token/)
})
