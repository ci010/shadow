import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readLiveTimeouts, saveLiveTimeouts } from './live-timeouts.ts'

test('live timeout preferences persist locally, reject invalid values, and restore defaults', t => {
  let stored: string | null = null
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: () => stored,
    setItem: (_key: string, value: string) => { stored = value },
  } })
  t.after(() => Reflect.deleteProperty(globalThis, 'localStorage'))
  const defaults = { heartbeat: 45, subscription: 10 }
  assert.deepEqual(readLiveTimeouts(), defaults)
  assert.equal(saveLiveTimeouts({ heartbeat: 60, subscription: 20 }), true)
  assert.equal(saveLiveTimeouts({ heartbeat: 29, subscription: 121 }), false)
  assert.deepEqual(readLiveTimeouts(), { heartbeat: 60, subscription: 20 })
  stored = '{"heartbeat":90,"subscription":1.5}'
  assert.deepEqual(readLiveTimeouts(), { heartbeat: 90, subscription: 10 })
  assert.equal(saveLiveTimeouts(defaults), true)
  assert.deepEqual(readLiveTimeouts(), defaults)
})
