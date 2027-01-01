// node --import tsx scripts/benchmark-task-reporting.ts [--sizes 1000,5000] [--tasks 100] [--warmup 2] [--iterations 7]
import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'
import { Bus } from '../src/bus/bus.ts'
import type { SystemEvent } from '../src/events/types.ts'
import { StartupTimings } from '../src/runtime/startup-timings.ts'
import type { SessionTurnFact } from '../src/sessions/input.ts'
import { SessionManager, type SessionManagerDeps } from '../src/sessions/session-manager.ts'
import type { SessionState } from '../src/sessions/session-store.ts'

const projectId = 'report-benchmark'
const parent = 'web:chat-parent'
const lastActivityAt = '2026-01-01T00:00:00.000Z'

function fixture(size: number, tasks: number) {
  const pairs = Math.ceil(tasks / 10)
  const minimum = 1 + 2 * (tasks + pairs)
  if (size < minimum) throw new Error(`Need at least ${minimum} sessions for ${tasks} tasks per phase`)
  const states: Record<string, SessionState> = {}
  function add(sessionId: string, task = false): SessionState {
    return states[sessionId] = { projectId, sessionId, segmentIndex: 0, automationVersion: 1,
      physicalIdVersion: 2, ownershipVersion: 2, executionStatus: 'completed',
      ...(task ? { mode: 'task', agentType: 'sub', parentSessionId: parent, reportTo: parent, executionId: sessionId }
        : { mode: 'session', agentType: 'general', parentSessionId: null }) }
  }
  add(parent)
  for (let i = minimum; i < size; i++) add(`web:chat-${i}`)
  function worker(id: string) {
    const state = add(id, true)
    state.task = { creatorSessionId: parent, workerSessionId: id, version: 1, activeRunId: `run-${id}`,
      status: 'working', revision: 0, submissions: [], reportedRunIds: [] }
    return state
  }
  const receipts = new Map<string, SessionTurnFact>()
  const live: SessionTurnFact[] = []
  for (const phase of ['restart', 'live']) {
    for (let i = 0; i < tasks; i++) {
      const sessionId = `virtual:${phase}-${i}`
      const state = worker(sessionId)
      const fact: SessionTurnFact = { sessionId, turnId: `turn-${sessionId}`, inputId: `input-${sessionId}`,
        runId: state.task!.activeRunId, status: 'completed', content: `result-${sessionId}`, reported: true,
        source: { kind: 'session', sessionId: parent } }
      // No prior activity for live tasks: never replay their receipts during startup.
      if (phase === 'live') live.push(fact)
      else {
        state.lastActivityAt = lastActivityAt
        receipts.set(SessionManager.currentPhysicalId(state), fact)
      }
    }
  }
  // A retained terminal workflow owns each reviewer. Reviewer logs must not be replayed.
  for (let i = 0; i < pairs; i++) {
    const reviewer = add(`virtual:review-${i}`, true)
    reviewer.lastActivityAt = lastActivityAt
    const owner = worker(`virtual:owner-${i}`)
    owner.lastActivityAt = lastActivityAt
    owner.task = { ...owner.task!, status: 'cancelled', reviewerSessionId: reviewer.sessionId,
      workflow: { mode: 'agent', agentType: 'verify', assignment: 'check', criteria: 'ok', maxRounds: 1,
        reviewerSessionId: reviewer.sessionId, terminal: 'failed', failure: 'cancelled', delivered: true } }
  }
  return { states, receipts, live, pairs }
}

async function sample(size: number, tasks: number, count: boolean) {
  const { states, receipts, live, pairs } = fixture(size, tasks)
  let scans = 0, restartScans = 0, syncScans = 0, restartMs = -1
  const table = count ? new Proxy(states, { ownKeys(target) { scans++; return Reflect.ownKeys(target) } }) : states
  class Timing extends StartupTimings {
    override async measure<T>(phase: string, operation: () => T | Promise<T>) {
      if (phase !== 'session-reports') return await operation()
      const before = scans
      const start = performance.now()
      const value = await operation()
      restartMs = performance.now() - start
      restartScans = scans - before
      return value
    }
  }
  const bus = new Bus()
  const on = bus.on.bind(bus)
  let finish: ((fact: SessionTurnFact) => unknown) | undefined
  // Bus.emit is fire-and-forget. Await the actual registered handler's returned promise instead.
  bus.on = (topic, handler) => {
    if (topic === 'session.turn.finished') finish = handler as typeof finish
    return on(topic, handler)
  }
  const events: SystemEvent[] = [], saves: SessionState[] = [], reads: string[] = []
  const manager = new SessionManager({ projectId, bus,
    events: { async emit(event: SystemEvent) { events.push(event) } },
    store: {
      listAllStates: async () => table,
      async *readSessionLog(id: string) {
        reads.push(id)
        const receipt = receipts.get(id)
        if (receipt) yield { execution_receipt: receipt }
      },
      async saveState(_id: string, state: SessionState) { saves.push(state) },
    },
  } as unknown as SessionManagerDeps)
  function verify(facts: SessionTurnFact[]) {
    assert.equal(events.length, tasks)
    assert.equal(saves.length, tasks * 2)
    for (const [i, fact] of facts.entries()) {
      const event = events[i], saved = saves[2 * i + 1]
      assert.equal(event.id, `subagent-completion:${fact.sessionId}:${fact.runId}`)
      assert.equal(event.type, 'subagent-complete')
      assert.equal(event.targetSessionId, parent)
      assert.equal(event.content, fact.content)
      assert.equal(saves[2 * i].task?.submissions[0]?.runId, fact.runId)
      assert.equal(saved.sessionId, fact.sessionId)
      assert.equal(saved.task?.status, 'in_review')
      assert.equal(saved.completionReported, true)
      assert.deepEqual(saved.task?.reportedRunIds, [fact.runId])
    }
    events.length = saves.length = 0
  }
  try {
    await manager.start(new Timing('project', projectId))
    assert(restartMs >= 0 && finish)
    assert.deepEqual(reads, [...receipts.keys()])
    verify([...receipts.values()])
    const before = scans
    const start = performance.now()
    for (const fact of live) {
      const previous = scans
      const completion = finish(fact)
      syncScans += scans - previous
      await completion
    }
    // Include the final queued automation retry sweep, just like those between reports.
    await Promise.resolve()
    const liveMs = performance.now() - start
    const liveScans = scans - before
    verify(live)
    return { restartMs, liveMs, pairs, enumerations: { restart: restartScans, live: liveScans,
      liveSync: syncScans, liveAsync: liveScans - syncScans } }
  } finally {
    await manager.stop()
  }
}

function median(values: number[]) {
  values.sort((a, b) => a - b)
  return (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2
}

export async function benchmarkTaskReporting(size: number, tasks: number, warmup: number, iterations: number) {
  for (const [name, value] of Object.entries({ size, tasks, warmup, iterations })) {
    if (!Number.isSafeInteger(value) || value < (name === 'warmup' ? 0 : 1)) throw new Error(`Invalid ${name}`)
  }
  const restart: number[] = [], live: number[] = []
  for (let i = -warmup; i < iterations; i++) {
    const result = await sample(size, tasks, false)
    if (i >= 0) { restart.push(result.restartMs); live.push(result.liveMs) }
  }
  // Never use the instrumented table for timing samples.
  const { pairs, enumerations } = await sample(size, tasks, true)
  const liveBatchMedianMs = median(live)
  return { size, tasksPerPhase: tasks, reviewPairs: pairs, restartMedianMs: median(restart),
    liveBatchMedianMs, liveMsPerTask: liveBatchMedianMs / tasks, enumerations }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    sizes: { type: 'string', default: '1000,5000' }, tasks: { type: 'string', default: '100' },
    warmup: { type: 'string', default: '2' }, iterations: { type: 'string', default: '7' },
  } })
  const warmup = Number(values.warmup), iterations = Number(values.iterations)
  const results = []
  for (const size of values.sizes.split(',').map(Number)) {
    results.push(await benchmarkTaskReporting(size, Number(values.tasks), warmup, iterations))
  }
  console.log(JSON.stringify({ node: process.version, warmup, iterations, results }, null, 2))
}
