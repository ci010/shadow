import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { Connection } from '@number0/iroh'
import { DATA_ALPN } from './endpoint.ts'
import { listenerMarker, watchListener } from './restart.ts'

function link(id: number, marker: Uint8Array, peer = 'main') {
  const ended = Promise.withResolvers<string>()
  const stats = { udpRxDatagrams: 5, udpTxDatagrams: 5 }
  let closed = false
  const conn = {
    stats: () => ({ ...stats }), stableId: () => id, alpn: () => DATA_ALPN,
    remoteId: () => ({ peer, equals: (value: { peer: string }) => value.peer === peer }),
    acceptUni: async () => ({ readToEnd: async () => marker }), closed: () => ended.promise, closeReason: () => closed ? 'closed' : null,
    close() { closed = true; ended.resolve('closed') },
  } as unknown as Connection
  return { conn, stats, closed: () => closed }
}

test('only an authenticated replacement retires a silent LAN connection, never packet loss or inactivity', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const marker = listenerMarker()
  const active = link(1, marker)
  const probes = [link(2, marker), link(3, Buffer.alloc(1)), link(4, listenerMarker(), 'other'), link(5, listenerMarker())]
  let calls = 0
  const watching = watchListener(active.conn, async () => {
    calls++
    if (calls <= 2) throw new Error('unreachable')
    return probes[calls - 3].conn
  }, t.signal)
  const advance = async (samples: number, send = true, receive = false) => {
    for (let n = 0; n < samples; n++) {
      if (send) active.stats.udpTxDatagrams++
      if (receive) active.stats.udpRxDatagrams++
      t.mock.timers.tick(2000)
      await setImmediate()
    }
  }
  await setImmediate()
  await advance(12, false)
  await advance(12, true, true)
  assert.equal(calls, 0)
  await advance(7)
  assert.equal(calls, 1)
  await advance(15)
  assert.equal(calls, 2, 'at most two failed dials during a continuous outage')
  assert(!active.closed())
  for (const [i, probe] of probes.entries()) {
    await advance(1, true, true)
    await advance(3)
    assert.equal(calls, i + 2)
    await advance(8)
    assert.equal(calls, i + 3, 'do not repeat a successful dial')
    assert(probe.closed())
    assert.equal(active.closed(), i === probes.length - 1)
  }
  await watching
})

test('traffic resuming during the check, cancellation and an absent marker preserve the original connection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const scenario of ['resumed', 'cancelled', 'missing']) {
    const active = link(1, scenario === 'missing' ? Buffer.alloc(0) : listenerMarker())
    const candidate = link(2, listenerMarker())
    const pending = Promise.withResolvers<Connection>()
    const stop = new AbortController()
    let attempts = 0
    const watching = watchListener(active.conn, () => { attempts++; return pending.promise }, stop.signal)
    await setImmediate()
    for (let i = 0; i < 4; i++) {
      active.stats.udpTxDatagrams++
      t.mock.timers.tick(2000)
      await setImmediate()
    }
    assert.equal(attempts, scenario === 'missing' ? 0 : 1)
    if (scenario === 'resumed') active.stats.udpRxDatagrams++
    else stop.abort()
    pending.resolve(candidate.conn)
    await setImmediate()
    assert.equal(active.closed(), false)
    assert.equal(candidate.closed(), attempts === 1)
    stop.abort()
    await watching.catch(error => assert.equal(error.name, 'AbortError'))
  }
})
