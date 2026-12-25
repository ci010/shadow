import { subscribe } from './test-socket.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { RealtimeHub } from './hub.ts'

for (const kind of ['logs', 'spans'] as const) {
  test(`${kind} resnapshot after an unobserved interval even with an otherwise valid cursor`, async t => {
    const rows: { id: number }[] = []
    const hub = new RealtimeHub({ telemetryMs: 60_000 })
    t.after(() => hub.close())
    hub.registerProject('default', {
      latest: () => rows.at(-1)?.id ?? 0,
      query: (_kind, afterId, limit) => rows.filter(row => row.id > afterId).slice(0, limit),
    })
    const topics = [{ kind, projectId: 'default' }]
    const first = subscribe(hub, topics)
    await first.ack()
    const cursor = hub.cursor
    first.close()
    assert.equal(hub.stats.clients, 0)
    rows.push({ id: 1 })
    assert.equal(hub.cursor, cursor, 'unsubscribed telemetry writes are not in the transport journal')

    // A different subscriber may already have restarted the tail when we reconnect.
    const restarted = subscribe(hub, topics)
    await restarted.ack()
    const resumed = subscribe(hub, topics, cursor)
    assert.deepEqual((await resumed.ack()).added, [{ topic: topics[0], reason: 'expired' }])
    resumed.close()
    restarted.close()
  })
}
