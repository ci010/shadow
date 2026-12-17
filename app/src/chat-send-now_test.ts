import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSendNow, waitingInput } from './chat-send-now.ts'

const row = { role: 'user', delivery: 'queue', requestId: 'req/?' }

test('only pending user inputs with a request ID can be sent immediately', () => {
  for (const delivery of ['queue', 'steer']) assert.ok(waitingInput({ ...row, delivery }))
  for (const delivery of [undefined, 'sending', 'failed', 'unconfirmed']) assert.ok(!waitingInput({ ...row, delivery }))
  assert.ok(!waitingInput({ ...row, requestId: undefined }))
  assert.ok(!waitingInput({ ...row, role: 'assistant' }))
})

test('send-now promotes the original ID without resubmitting content and locks concurrent and stale clicks', async t => {
  const post = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200 }))
  const refresh = t.mock.fn()
  const action = createSendNow('web:chat-a/b', path => path, refresh)
  await Promise.all([action.send(row), action.send(row)])
  await action.send(row)
  assert.equal(post.mock.callCount(), 1)
  const [url, init] = post.mock.calls[0].arguments
  assert.equal(url, '/api/sessions/web%3Achat-a%2Fb/input-delivery/req%2F%3F/send-now')
  assert.equal(init?.method, 'POST')
  assert.equal(init?.body, undefined)
  assert.equal(action.states.get(row.requestId), 'accepted')
  assert.equal(refresh.mock.callCount(), 1)
})

test('a failed steer can retry, but a 409 refreshes and prevents further POSTs', async t => {
  const post = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 409 }))
  post.mock.mockImplementationOnce(async () => { throw new Error('offline') })
  const refresh = t.mock.fn()
  const action = createSendNow('web:chat-b', path => path, refresh)
  const steer = { ...row, delivery: 'steer' }
  await action.send(steer)
  assert.equal(action.states.get(row.requestId), 'error')
  await action.send(steer)
  await action.send(steer)
  assert.equal(action.states.get(row.requestId), 'stale')
  assert.equal(post.mock.callCount(), 2)
  assert.equal(refresh.mock.callCount(), 2)
})
