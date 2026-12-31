import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test } from 'node:test'
import type { JobEventV1, JobStateV1 } from './contracts.ts'
import { readJobEvents } from './job-event-stream.ts'

const base = { version: 1, jobId: 'job', timestamp: new Date().toISOString() } as const
const terminal: JobEventV1 = {
  ...base, sequence: 2, type: 'cancel-acknowledged',
  receipt: { version: 1, jobId: 'job', nodeId: 'node', state: 'cancelled', finishedAt: base.timestamp },
}

function source(operation = 'filesystem.read') {
  const events: JobEventV1[] = [{ ...base, sequence: 0, type: 'accepted' }]
  const status: { state: JobStateV1 } = { state: 'accepted' }
  const { promise, resolve } = Promise.withResolvers<void>()
  return { events, status, request: { operation, args: { path: 'file' } }, changed: promise, wake: resolve }
}

test('readers catch up independently across a wake and replay cloned terminal events', async () => {
  const job = source()
  const { signal } = new AbortController()
  const first = readJobEvents(job, signal, () => assert.fail('unexpected cancellation'))
  const second = readJobEvents(job, signal, () => assert.fail('unexpected cancellation'))
  assert.deepEqual((await first.next()).value, job.events[0])
  const pending = first.next()
  job.events.push({ ...base, sequence: 1, type: 'started', pid: 1 }, terminal)
  job.status.state = 'cancelled'
  job.wake()
  assert.deepEqual((await pending).value, job.events[1])
  const last = (await first.next()).value
  assert.ok(last && last.type === 'cancel-acknowledged')
  assert.notEqual(last.receipt, terminal.receipt)
  assert.equal((await first.next()).done, true)
  assert.equal(getEventListeners(signal, 'abort').length, 1)
  assert.deepEqual(await Array.fromAsync(second), job.events)
  assert.equal(job.events.length, 3)
  assert.deepEqual(job.request.args, { path: 'file' })
  assert.equal(getEventListeners(signal, 'abort').length, 0)
})

test('abort before iteration requests cancellation but still drains the copy acknowledgement', async () => {
  const job = source('filesystem.copy.read')
  const controller = new AbortController()
  let cancellations = 0
  const reader = readJobEvents(job, controller.signal, () => { cancellations++ })
  controller.abort()
  assert.equal(cancellations, 1)
  job.status.state = 'cancelling'
  await reader.next()
  const pending = reader.next()
  job.events.push({ ...base, sequence: 1, type: 'started', pid: 1 }, terminal)
  job.status.state = 'cancelled'
  job.wake()
  assert.deepEqual((await pending).value, job.events[1])
  assert.deepEqual((await reader.next()).value, terminal)
  assert.equal((await reader.next()).done, true)
  assert.equal(job.events.length, 0)
  assert.equal(job.request.args, undefined)
})

test('early return detaches the listener and only clears a terminal copy', async () => {
  for (const state of ['accepted', 'failed'] as const) {
    const job = source('filesystem.copy.write')
    const controller = new AbortController()
    const reader = readJobEvents(job, controller.signal, assert.fail)
    await reader.next()
    job.status.state = state
    await reader.return()
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    assert.equal(job.events.length, state === 'failed' ? 0 : 1)
    assert.deepEqual(job.request.args, state === 'failed' ? undefined : { path: 'file' })
  }
})
