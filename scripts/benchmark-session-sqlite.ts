// Compare identical synthetic logs on the same device and Node version. No live Project DB.
import assert from 'node:assert/strict'
import { SqliteSessionStore } from '../src/sessions/session-store-sqlite.ts'
import { withTempWorkspace } from '../src/testing/workspace.ts'

async function measure(iterations: number, operation: () => Promise<void>) {
  const samples: number[] = []
  for (let i = -5; i < iterations; i++) {
    const start = performance.now()
    await operation()
    if (i >= 0) samples.push(performance.now() - start)
  }
  samples.sort((a, b) => a - b)
  return { iterations, medianMs: samples[Math.floor(iterations / 2)], p95Ms: samples[Math.ceil(iterations * 0.95) - 1] }
}

if (import.meta.main) await withTempWorkspace(async root => {
  const db = new SqliteSessionStore(root)
  try {
    await db.init()
    const messages = Array.from({ length: 10_000 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user',
      content: `${i}: ` + '本地会话测试 abcdefghijklmnop '.repeat(25), timestamp: '2026-01-01T00:00:00.000Z' }))
    const results = []
    for (const size of [200, 10_000]) {
      const id = `history-${size}`
      await db.createSessionLog(id, messages.slice(0, size))
      const timing = await measure(size === 200 ? 101 : 31, async () => {
        let count = 0, last
        for await (const row of db.readSessionLog(id)) { count++; last = row.content }
        assert.equal(count, size)
        assert.equal(last, messages[size - 1].content)
      })
      results.push({ operation: 'readSessionLog', size, ...timing })
    }
    const stamp = await db.liveLogStamp('history-10000')
    assert.ok(stamp)
    results.push({ operation: 'liveLogStamp', size: 1000, ...await measure(31, async () => {
      let last
      for (let i = 0; i < 1000; i++) last = await db.liveLogStamp('history-10000')
      assert.equal(last, stamp)
    }) })
    for (const short of [false, true]) for (const size of [1, 20, 100]) {
      const id = `append-${short}-${size}`
      const batch = messages.slice(0, size).map(row => short ? { ...row, content: 'a'.repeat(128) } : row)
      const timing = await measure(201, () => db.appendMessages(id, batch))
      assert.equal(await db.countSessionLog(id), size * (timing.iterations + 5))
      results.push({ operation: 'appendMessages', size, rowBytes: Buffer.byteLength(JSON.stringify(batch[0])), ...timing })
    }
    for (let i = 0; i < 5000; i++) {
      const sessionId = `web:chat-${i}`
      await db.saveState(sessionId, { sessionId, projectId: 'bench', mode: 'session', ownershipVersion: 2,
        physicalIdVersion: 2, segmentIndex: 0, agentType: 'general', parentSessionId: null, executionStatus: 'completed',
        lastActivityAt: messages[0].timestamp, lastKnownTokens: 3000, automationVersion: 1, topic: `Session ${i}`, focus: 'Fixture' })
    }
    results.push({ operation: 'listAllStates', size: 5000, ...await measure(21, async () => {
      const states = await db.listAllStates()
      assert.equal(states['web:chat-4999']?.topic, 'Session 4999')
    }) })
    console.log(JSON.stringify({ node: process.version, warmup: 5, results }, null, 2))
  } finally { db.close() }
})
