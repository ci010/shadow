import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { PermissionBroker, permissionBroker, setPermissionBroker } from './broker.ts'
import type { PermissionResource } from './contract.ts'

const main: PermissionResource = { deviceId: 'main', capability: 'desktop.control', resourceId: 'screen', label: 'Desktop' }
const child = { ...main, deviceId: 'child' }
const a = { projectId: 'A' }
const b = { projectId: 'B' }

async function fixture(t: TestContext, initial?: string) {
  const dir = await mkdtemp(join(process.cwd(), '.broker-test-'))
  const file = join(dir, 'permissions.json')
  if (initial !== undefined) await writeFile(file, initial)
  const broker = new PermissionBroker(file)
  t.after(async () => {
    broker.close()
    await rm(dir, { recursive: true, force: true })
  })
  return { broker, file }
}

test('coalesces application requests, but Once grants only the original; rejects replay', async t => {
  const { broker } = await fixture(t)
  const first = broker.request(main, a)
  const second = broker.request({ ...main, label: 'Other label' }, b)
  const { entries, pending } = await broker.snapshot()
  assert.equal(pending.length, 1)
  assert.equal(pending[0].requestedBy, 'A')
  assert.equal(entries[0].decision, 'ask')
  pending[0].label = 'Modified'
  assert.equal(broker.pending()[0].label, 'Desktop')
  const id = pending[0].id
  await broker.apply({ action: 'resolve', id, decision: 'once' })
  assert.deepEqual(await Promise.all([first, second]), [true, false])
  assert.equal(await broker.decision(main), 'ask')
  const next = broker.request({ ...main, label: 'New' }, b)
  await assert.rejects(broker.apply({ action: 'resolve', id, decision: 'allow' }))
  const [prompt] = broker.pending()
  assert.equal(prompt.label, 'Desktop')
  assert.notEqual(prompt.id, id)
  await broker.apply({ action: 'resolve', id: prompt.id, decision: 'dismiss' })
  assert.equal(await next, false)
})

test('concurrent durable decisions are scoped and only explicit policy survives restart', async t => {
  const { broker, file } = await fixture(t)
  const scoped = { ...main, ...a }
  const requests = [broker.request(main, a), broker.request(main, b), broker.request(child, b), broker.request(scoped, a)]
  assert.equal(await broker.request(scoped, b), false)
  const { pending } = await broker.snapshot()
  assert.equal(pending.length, 3)
  await Promise.all(pending.map(({ id }, i) => broker.apply({ action: 'resolve', id, decision: i ? 'block' : 'allow' })))
  assert.deepEqual(await Promise.all(requests), [true, true, false, false])
  const transient = broker.request({ ...main, ...b }, b)
  await broker.snapshot()
  broker.close()
  assert.equal(await transient, false)
  const stored = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(stored.entries.length, 3)
  assert.deepEqual(stored.entries[0], { ...main, decision: 'allow' })
  const reopened = new PermissionBroker(file)
  t.after(() => reopened.close())
  assert.equal(await reopened.request(main, b), true)
  assert.equal(await reopened.request(child, a), false)
  assert.equal(await reopened.request(scoped, a), false)
  assert.equal(await reopened.decision({ ...main, ...b }), 'ask')
  assert.equal(await reopened.decision({ ...main, capability: 'clipboard.read' }), 'ask')
  assert.equal(await reopened.decision({ ...main, resourceId: 'other' }), 'ask')
  assert.equal((await reopened.snapshot()).entries.length, 3)
})

test('abort removes listeners; initiator cancellation invalidates outstanding resolution', async t => {
  const { broker } = await fixture(t)
  const controller = new AbortController()
  const follower = new AbortController()
  const first = broker.request(main, { ...a, signal: controller.signal })
  const second = broker.request(main, { ...b, signal: follower.signal })
  const third = broker.request(main, b)
  const { pending: [{ id }] } = await broker.snapshot()
  follower.abort()
  assert.equal(await second, false)
  assert.equal(broker.pending().length, 1)
  const resolving = broker.apply({ action: 'resolve', id, decision: 'allow' })
  await Promise.resolve() // staging has started but the atomic replacement has not happened
  controller.abort()
  await assert.rejects(resolving, /no longer pending/)
  assert.deepEqual(await Promise.all([first, third]), [false, false])
  assert.equal(await broker.decision(main), 'ask')
  assert.deepEqual(getEventListeners(controller.signal, 'abort'), [])
  assert.deepEqual(broker.pending(), [])
})

test('expiry is checked even before the timer gets a turn', async t => {
  const { broker } = await fixture(t)
  const result = broker.request(main, a)
  const { pending: [{ id, expiresAt }] } = await broker.snapshot()
  t.mock.method(Date, 'now', () => Date.parse(expiresAt))
  await assert.rejects(broker.apply({ action: 'resolve', id, decision: 'once' }))
  assert.equal(await result, false)
  assert.deepEqual(broker.pending(), [])
})

test('set, revoke and reset settle prompts and notify listeners outside the lock', async t => {
  const { broker } = await fixture(t)
  const revoked: string[] = []
  const unsub = broker.onRevoke(async r => { revoked.push(`${r.deviceId}:${await broker.decision(r)}`) })
  const first = broker.request(main, a)
  const second = broker.request(child, a)
  const { entries, pending } = await broker.snapshot()
  await broker.apply({ action: 'set', key: entries[0].key, decision: 'allow' })
  assert.equal(await first, true)
  await broker.revoke(main)
  await broker.apply({ action: 'set', key: entries[1].key, decision: 'block' })
  assert.equal(await second, false)
  await assert.rejects(broker.apply({ action: 'resolve', id: pending[1].id, decision: 'allow' }))
  const third = broker.request(main, a)
  await broker.apply({ action: 'reset' })
  assert.equal(await third, false)
  assert.deepEqual(revoked, ['main:ask', 'child:block', 'main:ask', 'child:ask'])
  unsub()
  assert.equal(await broker.decision(child), 'ask')
  await assert.rejects(broker.apply({ action: 'set', key: entries[0].key, decision: 'allow' }))
})

test('invalid, duplicate and unsupported records invalidate the entire store until explicit reset', async t => {
  const row = { ...main, decision: 'allow' }
  for (const initial of ['{', ...[[row, row], [row, { ...child, decision: 'ask' }], [{ ...row, extra: true }],
    [{ ...row, capability: 'unknown' }]].map(entries => JSON.stringify({ version: 1, entries }))]) {
    const { broker, file } = await fixture(t, initial)
    assert.equal(await broker.request(main, a), false)
    assert.equal(await broker.decision(main), 'block')
    await assert.rejects(broker.snapshot())
    assert.equal(await readFile(file, 'utf8'), initial)
    await broker.apply({ action: 'reset' })
    assert.equal(await broker.decision(main), 'ask')
  }
})

test('failed atomic replacement cannot release waiters or keep serving cached allows', async t => {
  const { broker, file } = await fixture(t)
  const first = broker.request(main, a)
  const { entries: [{ key }] } = await broker.snapshot()
  await broker.apply({ action: 'set', key, decision: 'allow' })
  assert.equal(await first, true)
  await rm(file)
  await mkdir(file)
  const second = broker.request(child, b)
  await assert.rejects(broker.revoke(main), /save/)
  assert.equal(await second, false)
  assert.equal(await broker.request(main, a), false)
})

test('history is bounded and sanitized; replacing the active home closes pending requests', async t => {
  const { broker } = await fixture(t)
  setPermissionBroker(broker)
  t.after(() => setPermissionBroker(undefined))
  assert.equal(permissionBroker(), broker)
  assert.equal(await broker.request({ ...main, label: '\u202ehidden' }, a), false)
  const first = broker.request(main, a)
  const { pending: [{ id }] } = await broker.snapshot()
  await broker.apply({ action: 'resolve', id, decision: 'block' })
  assert.equal(await first, false)
  for (let i = 0; i < 120; i++) await broker.request(main, a)
  const { activity } = await broker.snapshot()
  assert.equal(activity.length, 100)
  assert.deepEqual(Object.keys(activity[0]).sort(), ['action', 'at', 'capability', 'deviceId', 'label'])
  const waiting = broker.request(child, a)
  await broker.snapshot()
  setPermissionBroker(undefined)
  assert.equal(await waiting, false)
  assert.equal(await broker.request(child, a), false)
})

test('pending capacity rejects excess resources and followers without displacing live prompts', async t => {
  const { broker } = await fixture(t)
  const requests = Array.from({ length: 64 }, () => broker.request(main, a))
  assert.equal(await broker.request(main, b), false)
  for (let i = 0; i < 31; i++) requests.push(broker.request({ ...child, resourceId: String(i) }, b))
  assert.equal(await broker.request(child, a), false)
  const { entries, pending } = await broker.snapshot()
  assert.equal(entries.length, 32)
  assert.equal(pending.length, 32)
  broker.close()
  assert.ok((await Promise.all(requests)).every(granted => !granted))
})

test('revoke wins over a queued stale approval, including after reopening the store', async t => {
  const { broker, file } = await fixture(t)
  const result = broker.request(child, b)
  const { pending: [{ id }] } = await broker.snapshot()
  await Promise.all([
    broker.revoke(child),
    assert.rejects(broker.apply({ action: 'resolve', id, decision: 'allow' })),
  ])
  assert.equal(await result, false)
  broker.close()
  const reopened = new PermissionBroker(file)
  t.after(() => reopened.close())
  assert.equal(await reopened.decision(child), 'ask')
  await assert.rejects(reopened.apply({ action: 'resolve', id, decision: 'once' }))
})

test('Ask, Block and Reset notify owners of active Once grants even without persistent policy', async t => {
  for (const decision of ['ask', 'block', 'reset'] as const) {
    const { broker } = await fixture(t)
    const revoked: PermissionResource[] = []
    broker.onRevoke(resource => { revoked.push(resource) })
    const result = broker.request(main, a)
    const { entries: [{ key }], pending: [{ id }] } = await broker.snapshot()
    await broker.apply({ action: 'resolve', id, decision: 'once' })
    assert.equal(await result, true)
    assert.deepEqual(revoked, [])
    await broker.apply(decision === 'reset' ? { action: 'reset' } : { action: 'set', key, decision })
    assert.deepEqual(revoked, [main])
    assert.equal(await broker.decision(main), decision === 'block' ? 'block' : 'ask')
  }
})
