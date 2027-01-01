// Compare identical synthetic logs on the same device and Node version. No live Project DB.
import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { physicalSessionId } from '../src/sessions/session-identity.ts'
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

// Use the same public calls and versioned physical addresses on either revision.
// No baseline schema or alternate writer is included in the runtime.
async function layout() {
  const results: Record<string, unknown>[] = []
  for (const profile of ['short', 'mixed', 'large']) {
    const widths = profile === 'short' ? [80] : profile === 'large' ? [3000] : [80, 110, 220, 380, 750, 90, 1480, 3200]
    const bodies = widths.map(width => '中 abc '.repeat(Math.ceil(width / 6)).slice(0, width))
    const states = Array.from({ length: 32 }, (_, i) => ({
      sessionId: i % 4 ? `web:chat-${i}-03434c1c-dd30-498a-b6d1-2009ccd7cd93` : `channel-inbox:default:conn-94334430:qq:room-${i}`,
      physicalIdVersion: 2 as const, segmentIndex: 0,
    }))
    const ids = states.map(state => physicalSessionId(state))
    const rows = profile === 'large' ? 1280 : 3840
    const batch = (s: number, offset: number, size: number) => Array.from({ length: size }, (_, j) => {
      const i = offset + j
      return { role: s % 4 && i % 2 ? 'assistant' : 'user', content: `${i}:${bodies[i % bodies.length]}`,
        timestamp: '2026-11-20T14:40:00.000Z', ...(s % 4 ? {} : { channel_input_id: `${s}-${i}`, channel_receipt: true }) }
    })
    await withTempWorkspace(async root => {
      const db = new SqliteSessionStore(root)
      const start = performance.now()
      try {
        for (let i = 0; i < rows; i += 80) {
          for (const [s, id] of ids.entries()) await db.appendMessages(id, batch(s, i, 80))
        }
      } finally { db.close() }
      const fillMs = performance.now() - start
      const bytes = (await stat(join(root, 'sessions.db'))).size
      const store = new SqliteSessionStore(root)
      try {
        let turn = 0
        const read = await measure(21, async () => {
          const id = ids[turn++ % ids.length]
          let n = 0
          for await (const row of store.readSessionLog(id)) assert.equal(row.content, `${n}:${bodies[n++ % bodies.length]}`)
          assert.equal(n, rows)
        })
        const tail120 = await measure(51, async () => {
          let seen = 0
          const tail = await store.readRecoveryTail(ids[turn++ % ids.length], () => ++seen === 120)
          assert.equal(tail?.rows.length, 120)
        })
        const receipt1000 = await measure(21, async () => {
          for (let i = 0; i < 1000; i++) assert.ok(store.hasChannelReceipt(states[0], `0-${i}`))
        })
        const append = []
        for (const size of [1, 20]) {
          const timing = await measure(101, async () => {
            const s = turn++ % ids.length
            await store.appendMessages(ids[s], batch(s, rows + turn * 20, size))
          })
          append.push({ size, ...timing })
        }
        results.push({ profile, segments: ids.length, rowsPerSegment: rows, bytes, fillMs, read, tail120, receipt1000, append })
      } finally { store.close() }
    })
  }
  console.log(JSON.stringify({ node: process.version, warmup: 5, results }, null, 2))
}

if (import.meta.main && process.argv.includes('--layout')) await layout()
else if (import.meta.main) await withTempWorkspace(async root => {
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
