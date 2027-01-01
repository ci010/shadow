// pnpm exec node --import tsx scripts/benchmark-input-routing.ts [--sizes 100,1000,10000] [--warmup 15] [--iterations 100]
import { parseArgs } from 'node:util'
import type { BotDeployments } from '../src/bots/deployments.ts'
import { projectInputListeners } from '../src/bots/input.ts'
import { DirectoryBots } from '../src/bots/runtime.ts'
import { Bus } from '../src/bus/bus.ts'
import type { BotInstanceStore } from '../src/channels/bot-store.ts'
import { channelMessageEnvelope, type ChannelInputPayload, type ChannelInputResult } from '../src/channels/input.ts'
import { InputRouter } from '../src/input/router.ts'
import { StartupTimings } from '../src/runtime/startup-timings.ts'
import { handleSessionInput } from '../src/sessions/input-listeners.ts'
import { SessionManager, type SessionManagerDeps } from '../src/sessions/session-manager.ts'
import type { SessionState } from '../src/sessions/session-store.ts'

// Skip startup logging/profiling without changing global console behavior.
class QuietStartup extends StartupTimings {
  override async measure<T>(_: string, operation: () => T | Promise<T>) { return await operation() }
}

function count(name: string, value: string, minimum = 1) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < minimum)
    throw new Error(`--${name} requires integers >= ${minimum}`)
  return Number(value)
}

async function benchmark(size: number, warmup: number, iterations: number) {
  const projectId = 'routing-benchmark'
  const states: Record<string, SessionState> = {}
  for (let i = 1; i <= size; i++) {
    const sessionId = `web:chat-${i}`
    states[sessionId] = { projectId, sessionId, segmentIndex: 0, mode: 'session', agentType: 'general',
      parentSessionId: null, automationVersion: 1, executionStatus: 'completed', physicalIdVersion: 2, ownershipVersion: 2 }
  }

  // Only the in-memory store boundary and receive sink are needed. No live
  // connection config, provider, history writes, or Session loops are installed.
  const bots = { projectId } as BotInstanceStore
  const calls = { listSessions: 0, listRetiredSessions: 0, 'directory.inputListeners': 0, 'deployments.list': 0, getSessionState: 0 }
  class CountingSessions extends SessionManager {
    override getSessionState(id: string) {
      calls.getSessionState++
      return super.getSessionState(id)
    }
    override listSessions(...args: Parameters<SessionManager['listSessions']>) {
      calls.listSessions++
      return super.listSessions(...args)
    }
    override listRetiredSessions() {
      calls.listRetiredSessions++
      return super.listRetiredSessions()
    }
  }
  class CountingDirectory extends DirectoryBots {
    override inputListeners() {
      calls['directory.inputListeners']++
      return super.inputListeners()
    }
  }
  const sessions = new CountingSessions({ projectId, bus: new Bus(),
    store: { listAllStates: async () => states } } as SessionManagerDeps)
  const directory = new CountingDirectory({ projectId, list: () => { calls['deployments.list']++; return [] } } as unknown as BotDeployments)
  try {
    await sessions.start(new QuietStartup('project', projectId))
    // Keep the same last-session target as the original enumeration baseline.
    const chatId = `chat-${size}`
    const input = channelMessageEnvelope(bots, { channel: 'web', messageId: 'benchmark', chatId,
      content: 'hello', senderId: 'web-user', timestamp: '2026-01-01T00:00:00.000Z' })
    const router = new InputRouter<ChannelInputPayload, ChannelInputResult>(projectId, {
      listeners: route => projectInputListeners(projectId, { sessions, bots, directory }, route),
      deliver: (target, envelope) => {
        if (target.kind !== 'session') throw new Error('Unexpected BOT target')
        return handleSessionInput(target.id, envelope, { sessions, bots,
          receive: async message => ({ status: 'accepted', sessionId: target.id, inputId: message.messageId }) })
      },
    })
    const samples: number[] = []
    for (let i = -warmup; i < iterations; i++) {
      if (i === 0) for (const key of Object.keys(calls) as (keyof typeof calls)[]) calls[key] = 0
      const start = performance.now()
      const receipt = await router.route(input)
      const elapsed = performance.now() - start
      if (!receipt || receipt === true || receipt.sessionId !== `web:${chatId}` || receipt.inputId !== input.id)
        throw new Error('Web input was not delivered to the expected session')
      if (i >= 0) samples.push(elapsed)
    }
    samples.sort((a, b) => a - b)
    const medianMs = (samples[Math.floor((iterations - 1) / 2)] + samples[Math.floor(iterations / 2)]) / 2
    const p95Ms = samples[Math.ceil(iterations * 0.95) - 1]
    const callsPerRoute = Object.fromEntries(Object.entries(calls).map(([key, total]) => [key, total / iterations]))
    return { size, medianMs, p95Ms, callsPerRoute }
  } finally {
    directory.disposeSensitiveCache()
    await sessions.stop()
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    sizes: { type: 'string', default: '100,1000,10000' },
    warmup: { type: 'string', default: '15' },
    iterations: { type: 'string', default: '100' },
  } })
  const sizes = values.sizes.split(',').map(value => count('sizes', value))
  const warmup = count('warmup', values.warmup, 0)
  const iterations = count('iterations', values.iterations)
  const results = []
  for (const size of sizes) results.push(await benchmark(size, warmup, iterations))
  console.log(JSON.stringify({ node: process.version, warmup, iterations, results }, null, 2))
}
