import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Bus } from '../bus/bus.ts'
import type { SessionMessageInput } from '../sessions/input.ts'
import { SessionManager, type SessionManagerDeps } from '../sessions/session-manager.ts'
import { JsonlSessionStore } from '../sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../sessions/session-store-sqlite.ts'
import type { SessionStore } from '../sessions/session-store.ts'
import { Tools } from '../tools/registry.ts'
import { CronDispatcher } from './dispatch.ts'
import { projectStoragePath } from '../utils/data-paths.ts'
import {
  assertResultNotification, dispatchWithResultNotification, isResultNotification,
  type ResultNotification, type ResultNotificationOutcome,
} from './result-notifications.ts'

function fixture(t: TestContext) {
  const workspace = mkdtempSync(join(process.cwd(), '.test-result-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))
  const inputs: SessionMessageInput[] = [], outcomes: ResultNotificationOutcome[] = []
  const controller = new AbortController()
  const state = { content: 'actual final', runs: 0, reads: 0, origin: true, reject: false, revokeOnRead: false }
  const sessions: Parameters<typeof dispatchWithResultNotification>[0] = {
    workspace, projectId: 'p',
    assertCanScheduleSession(origin, target) {
      if (!state.origin || origin !== 'web:o' || !['web:o', 'web:p', 'managed'].includes(target)) throw new Error('Access denied')
    },
    isManagedConversation: id => id === 'managed',
    async getExecutionResult(sessionId) {
      state.reads++
      if (state.revokeOnRead) state.origin = false
      return { sessionId, inputId: 'input', turnId: 'turn', source: { kind: 'session', sessionId },
        content: state.content, status: 'completed', error: 'sensitive error' }
    },
    async deliver(sessionId, input) {
      assert(input.kind === 'message')
      inputs.push(input)
      if (state.reject) throw new Error('confidential delivery failure')
      return { status: 'accepted', inputId: input.id, sessionId }
    },
  }
  const run = (mode: ResultNotification['mode'], sessionId?: string, failure?: Error) => dispatchWithResultNotification(sessions,
    { id: '../unsafe', createdAt: 'date', schedule: 'every 5m', session: 'fresh', originSessionId: 'web:o', notification: { mode, sessionId } },
    controller.signal, async () => {
      state.runs++
      if (failure) throw failure
      return `cron:${state.runs}`
    }, outcome => { outcomes.push(outcome) })
  return { state, sessions, run, inputs, outcomes, controller }
}

test('preview validates exact shape, origin, peer and managed inboxes without reading results or touching state', t => {
  const { sessions, state, inputs } = fixture(t)
  for (const value of [null, {}, [], { mode: 'bogus' }, { mode: 'always', url: 'url' }, { mode: 'silent', sessionId: 'peer' },
    { mode: 'always', sessionId: ' ' }, { mode: 'always', sessionId: 1 }]) assert.equal(isResultNotification(value), false)
  assertResultNotification(sessions, undefined, { mode: 'silent' })
  assertResultNotification(sessions, 'web:o', { mode: 'always', sessionId: 'web:p' })
  assert.throws(() => assertResultNotification(sessions, undefined, { mode: 'always' }))
  for (const sessionId of ['managed', 'forbidden']) assert.throws(() => assertResultNotification(sessions, 'web:o', { mode: 'always', sessionId }))
  assert.equal(state.reads + state.runs + inputs.length, 0)
  assert.deepEqual(readdirSync(sessions.workspace), [])
})

test('bounded final-only notification is a silent mailbox event; conditions and errors do not start another turn', async t => {
  const { state, run, inputs, outcomes } = fixture(t)
  state.content += 'x'.repeat(4000)
  await run('silent')
  await run('on-failure')
  const error = new Error('Automation tool budget exhausted: private detail')
  await assert.rejects(run('on-success', undefined, error), e => e === error)
  assert.equal(inputs.length + state.reads, 0)
  assert.equal(await run('always'), 'cron:4')
  assert.equal(outcomes.at(-1)?.sessionId, 'web:o')
  assert.equal(inputs[0].policy, 'silent')
  assert.equal(inputs[0].source.kind, 'event')
  assert.match(inputs[0].content, /actual final/)
  assert(inputs[0].content.length < 1400)
  await run('on-success', 'web:p')
  assert.equal(outcomes.at(-1)?.sessionId, 'web:p')
  await assert.rejects(run('on-failure', undefined, error), e => e === error)
  assert.match(inputs[2].content, /Tool budget exhausted/)
  assert.doesNotMatch(JSON.stringify(inputs), /private detail|sensitive error/)
  assert.equal(state.runs, 6)
})

test('revocation during result read or deleted authority fails closed without affecting execution; no retries', async t => {
  const { state, run, inputs, outcomes, controller } = fixture(t)
  state.revokeOnRead = true
  assert.equal(await run('always'), 'cron:1')
  assert.equal(await run('always', 'web:p'), 'cron:2')
  assert.deepEqual(outcomes.map(o => o.reason), ['not-authorized', 'not-authorized'])
  assert.equal(state.reads, 1)
  state.origin = true; state.revokeOnRead = false; state.reject = true
  assert.equal(await run('always'), 'cron:3')
  const failure = new Error('original exception')
  await assert.rejects(run('always', undefined, failure), e => e === failure)
  assert.equal(outcomes.at(-1)?.status, 'failed')
  assert.doesNotMatch(JSON.stringify([outcomes, inputs]), /confidential|original exception/)
  controller.abort()
  await assert.rejects(run('always', undefined, failure), e => e === failure)
  assert.equal(outcomes.at(-1)?.reason, 'aborted')
  assert.equal(inputs.length, 2)
  assert.equal(state.runs, 5)
})

test('on-change serializes admission, persists only hashes per destination, compares full text and status, never advances on rejection', async t => {
  const { sessions, state, run, inputs, outcomes } = fixture(t)
  state.content = 'confidential result'.repeat(100)
  await Promise.all([run('on-change'), run('on-change')])
  assert.equal(inputs.length, 1)
  assert.equal(outcomes.at(-1)?.reason, 'unchanged')
  const directory = projectStoragePath(sessions.workspace, '.cron')
  const [name] = readdirSync(directory)
  assert.match(name, /^result-[0-9a-f]{64}\.sha256$/)
  assert.match(readFileSync(join(directory, name), 'utf8'), /^[0-9a-f]{64}$/)
  await run('on-change', 'web:p')
  state.content += 'changed beyond truncation'
  state.reject = true
  await run('on-change')
  state.reject = false
  await run('on-change')
  await run('on-change')
  assert.equal(inputs.length, 4)
  const failure = new Error('provider error')
  await assert.rejects(run('on-change', undefined, failure), e => e === failure)
  await assert.rejects(run('on-change', undefined, failure), e => e === failure)
  assert.equal(inputs.length, 5)
  assert.equal(outcomes.at(-1)?.reason, 'unchanged')
})

test('aliased comparison path cannot redirect writes or fail the model result', async t => {
  const { sessions, run, inputs, outcomes } = fixture(t)
  symlinkSync(sessions.workspace, join(sessions.workspace, 'state'), 'junction')
  assert.equal(await run('on-change'), 'cron:1')
  assert.equal(outcomes[0].status, 'failed')
  assert.equal(inputs.length, 0)
  assert.deepEqual(readdirSync(sessions.workspace), ['state'])
})

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: archived fresh receipt reaches an ordinary peer without another inference`, async t => {
    const { sessions: { workspace }, controller: { signal }, outcomes } = fixture(t)
    const store: SessionStore = new Store(join(workspace, 'sessions'))
    await store.init()
    let requests = 0
    const manager = new SessionManager({
      workspace, store, bus: new Bus(), projectId: 'p', tools: new Tools(workspace),
      backgroundTasks: { listTasks: () => [], detachSessionOutput() {} },
      agentTypes: { resolve: (name: string) => ({ name, description: '', prompt: '', source: 'builtin', defaultMode: 'session' }) },
      handoffManager: { shouldHandoff: () => false, getContextPolicy: () => undefined },
      context: { buildSystemPromptDetails: async () => ({ systemPrompt: 'fixture', sections: [] }) },
      getLlmRuntimeConfig: () => ({ model: 'fixture', contextWindow: 128000, temperature: 0 }),
      provider: { name: 'fixture', listModels: () => ['fixture'], chat: async () => ({ content: `answer-${++requests}`, toolCalls: [] }) },
    } as unknown as SessionManagerDeps)
    try {
      await manager.start()
      await manager.buildSession('web:o')
      await manager.buildSession('web:p')
      const dispatcher = new CronDispatcher(manager, async () => assert.fail('unexpected existing-session event'))
      const job = { id: 'job', createdAt: new Date().toISOString(), schedule: 'every 1h', session: 'fresh' as const,
        task: 'report', agentType: 'general', originSessionId: 'web:o', notification: { mode: 'always' as const, sessionId: 'web:p' } }
      const id = await dispatchWithResultNotification(manager, job, signal, () => dispatcher.dispatch(job, signal), o => outcomes.push(o))
      assert.equal(manager.getSessionState(id), null)
      assert.deepEqual(outcomes, [{ status: 'delivered', sessionId: 'web:p' }])
      const deadline = Date.now() + 5000
      while (!JSON.stringify((await manager.getHistory('web:p')).messages).includes('answer-1')) {
        assert(Date.now() < deadline, 'notification did not reach history')
        await new Promise<void>(resolve => setImmediate(resolve))
      }
      assert.equal(requests, 1)
    } finally { await manager.stop(); store.close?.() }
  })
}
