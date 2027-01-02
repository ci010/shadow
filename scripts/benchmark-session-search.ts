// pnpm exec node --import tsx scripts/benchmark-session-search.ts [sessions] [messages] [sqlite|jsonl]
import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { StatsIndex } from '../src/sessions/stats-index.ts'
import { startupStateSnapshot } from '../src/sessions/startup-state-snapshot.ts'
import { withChannelSessionAliases } from '../src/sessions/channel-session-aliases.ts'
import { SessionManager, type SessionManagerDeps } from '../src/sessions/session-manager.ts'
import { SqliteSessionStore } from '../src/sessions/session-store-sqlite.ts'
import { JsonlSessionStore } from '../src/sessions/session-store-jsonl.ts'
import { physicalSessionId } from '../src/sessions/session-identity.ts'
import type { SessionState } from '../src/sessions/session-store.ts'
import { withTempWorkspace } from '../src/testing/workspace.ts'
import type { ExecutionContext } from '../src/tools/context.ts'
import { SearchTool } from '../src/tools/search.ts'
import { VirtualFs } from '../src/vfs/virtual-fs.ts'
import { createSessionsHandler } from '../src/vfs/mounts.ts'

const count = Number(process.argv[2] ?? 1500)
const messages = Number(process.argv[3] ?? 16)
const backend = process.argv[4] ?? 'sqlite'
assert.ok([count, messages].every(n => Number.isSafeInteger(n) && n > 0))
assert.ok(backend === 'sqlite' || backend === 'jsonl')

await withTempWorkspace(async workspace => {
  const store = backend === 'sqlite' ? new SqliteSessionStore(workspace) : new JsonlSessionStore(workspace)
  const stats = new StatsIndex(':memory:')
  try {
    await store.init()
    const projectId = 'bench'
    const startup = startupStateSnapshot(store)
    const aliases = { 'web:legacy': 'web:bench-0' }
    const wrapped = stats.attach(withChannelSessionAliases(startup.store, aliases), aliases)
    startup.close()
    assert.equal(!!wrapped.searchableLogVersions, backend === 'sqlite')
    const manager = new SessionManager({ workspace, store: wrapped, projectId, sessionIdentityAliases: aliases } as unknown as SessionManagerDeps)
    const states: SessionState[] = []
    for (let i = 0; i < count; i++) {
      const state: SessionState = { projectId, sessionId: `web:bench-${i}`, segmentIndex: 0, physicalIdVersion: 2 }
      states.push(state)
      await store.createSessionLog(physicalSessionId(state), Array.from({ length: messages }, (_, j) => ({
        role: j % 2 ? 'assistant' : 'user', content: `record ${i}/${j} ${'synthetic data '.repeat(5)}${i % 17 || j ? '' : 'needle'}`,
      })))
    }
    // Seed the same dormant live catalog for both runs, without booting the agent.
    Object.assign(manager, { sessionStates: Object.fromEntries(states.map(s => [s.sessionId, s])) })
    const context = { projectId, sessionId: states[0].sessionId, signal: new AbortController().signal } as ExecutionContext
    let reads = 0, probes = 0
    const original = manager.getHistory.bind(manager)
    manager.getHistory = (...args) => { reads++; return original(...args) }
    const version = store.displayLogVersion.bind(store)
    store.displayLogVersion = id => { probes++; return version(id) }
    function tool(enabled: boolean) {
      const vfs = new VirtualFs()
      const handlers = createSessionsHandler(enabled ? manager : {
        listSessions: manager.listSessions.bind(manager), listHistorySessions: manager.listHistorySessions.bind(manager),
        readSessionState: manager.readSessionState.bind(manager), getSessionState: manager.getSessionState.bind(manager),
        getHistory: manager.getHistory,
      })
      vfs.mount('v:sessions', 'Sessions', handlers.read, handlers.list)
      return new SearchTool(workspace, undefined, vfs)
    }
    const baseline = tool(false), cached = tool(true)
    const rows: object[] = []
    async function run(label: string, search: SearchTool, query: string) {
      reads = probes = 0
      const start = performance.now()
      const result = await search.execute({ path: 'v:sessions', handler: 'grep', query, offset: 1, limit: 7 }, context)
      rows.push({ label, ms: +(performance.now() - start).toFixed(1), reads, probes })
      return result
    }
    const query = 'needle$', changed = '^record \\d+/0 '
    // Advance the fixed cache generation; elapsed times still use the real performance clock.
    mock.timers.enable({ apis: ['setTimeout'] })
    const expected = await run('baseline', baseline, query)
    assert.equal(await run('cold', cached, query), expected)
    mock.timers.tick(8 * 60_000)
    assert.equal(await run('+8m repeat', cached, query), await run('baseline repeat', baseline, query))
    mock.timers.tick(50 * 60_000)
    assert.equal(await run('+50m new regex', cached, changed), await run('baseline new regex', baseline, changed))
    mock.timers.tick(60_000)
    await wrapped.appendRawEvents(physicalSessionId(states[0]), [{ role: 'user', content: 'added needle' }])
    const afterAppend = await run('+1m one append', cached, query)
    assert.equal(afterAppend, await run('baseline appended', baseline, query))
    mock.timers.tick(2 * 60_000)
    assert.equal(await run('+2m expiry (61m total)', cached, query), afterAppend)
    assert.equal(reads, count)
    console.log({ backend, count, messages })
    console.table(rows)
  } finally {
    mock.timers.reset()
    await stats.close()
    store.close()
  }
})
