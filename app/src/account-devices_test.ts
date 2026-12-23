import assert from 'node:assert/strict'
import test from 'node:test'
import { effectScope } from 'vue'
import { useAccountDevices } from './account-devices.ts'

const main = { id: 'main', kind: 'main', current: false, label: 'Main' } as const
const child = { id: 'local', kind: 'child', current: true, label: 'Local' } as const
const browser = { id: 'tab', kind: 'browser', current: false, label: 'Browser' } as const
async function fixture(role: '' | 'main' | 'child', webOrigin?: string) {
  const calls: unknown[] = []
  const scope = effectScope()
  const state = scope.run(() => useAccountDevices(async (action, data) => {
    calls.push([action, data])
    if (action === 'status') return { user: 'test', devices: [main, child, browser], hasRecovery: false, webOrigin }
    if (action === 'lookup') return { id: 'request', label: 'Phone' }
    if (action === 'rotateRecovery') return { recovery: 'synthetic' }
    if (action === 'childOffer') return { invitation: 'synthetic', expiresAt: new Date(Date.now() + 60000).toISOString() }
  }, 'test', role, 'https://web.invalid'))!
  await state.load()
  return { ...state, calls, stop: () => scope.stop() }
}

test('Web review freezes the exact eight digits, requires separate approval and refreshes status', async () => {
  const ui = await fixture('')
  ui.open({ kind: 'add' })
  ui.code.value = '12a45678'
  await ui.lookup()
  assert.equal(ui.calls.length, 1)
  ui.code.value = '0123 4567'
  await ui.lookup()
  assert.deepEqual(ui.calls.at(-1), ['lookup', { code: '01234567' }])
  ui.code.value = '11111111'
  assert.deepEqual(ui.panel.value, { kind: 'review', code: '01234567', device: { id: 'request', label: 'Phone' } })
  await Promise.all([ui.confirm(), ui.confirm()])
  assert.deepEqual(ui.calls.slice(2), [['approve', { id: 'request' }], ['status', undefined]])
  assert.equal(ui.approved.value, true)
  await ui.logout()
  assert.deepEqual(ui.calls.at(-1), ['logout', undefined])
  ui.stop()
})

test('Main and Child have no Web logout; browser linking requires webOrigin, Child invitation does not', async () => {
  for (const role of ['main', 'child'] as const) {
    const ui = await fixture(role)
    await ui.logout()
    ui.open({ kind: 'unlink', device: main })
    await ui.confirm()
    ui.open({ kind: 'add' })
    ui.code.value = '12345678'
    await ui.lookup()
    assert.equal(ui.calls.length, 1)
    await ui.offer()
    assert.equal(ui.panel.value?.kind, 'offer')
    ui.stop()
    assert.equal(ui.panel.value, undefined)
    const configured = await fixture(role, 'https://configured.invalid')
    configured.code.value = '12345678'
    assert.equal(configured.canReview.value, true)
    configured.stop()
  }
})

test('recovery requires confirmation and is cleared on close; unlinking local Child removes personal link only', async () => {
  const ui = await fixture('child')
  ui.open({ kind: 'rotate' })
  assert.equal(ui.calls.length, 1)
  await ui.confirm()
  assert.deepEqual(ui.panel.value, { kind: 'recovery', value: 'synthetic' })
  ui.close()
  assert.equal(ui.panel.value, undefined)
  assert.equal(ui.status.value?.hasRecovery, true)
  ui.open({ kind: 'unlink', device: browser })
  ui.close()
  await ui.confirm()
  assert.equal(ui.calls.length, 2)
  ui.open({ kind: 'unlink', device: child })
  await ui.confirm()
  assert.deepEqual(ui.calls.slice(2), [['revoke', { id: 'local' }]])
  assert.equal(ui.detached.value, true)
  assert.equal(ui.status.value, undefined)
  ui.stop()
})

test('a status for a different user cannot open device actions', async () => {
  const scope = effectScope()
  const ui = scope.run(() => useAccountDevices(async () => ({ user: 'other', devices: [], hasRecovery: false }), 'test', '', 'https://web.invalid'))!
  await ui.load()
  assert.equal(ui.error.value, 'request')
  ui.open({ kind: 'rotate' })
  assert.equal(ui.panel.value, undefined)
  scope.stop()
})

test('current Web browser revocation calls the identity client once without reloading a signed-out account', async () => {
  const ui = await fixture('')
  ui.open({ kind: 'unlink', device: { ...browser, current: true } })
  await ui.confirm()
  assert.deepEqual(ui.calls.slice(1), [['revoke', { id: 'tab' }]])
  assert.equal(ui.detached.value, false)
  ui.stop()
})
