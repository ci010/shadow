import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createServer as reservePort } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { ConfigSchema } from '../../config/schema.ts'
import { projectPaths } from '../../projects/contracts.ts'
import type { SessionTurnFact } from '../../sessions/input.ts'
import { physicalSessionId } from '../../sessions/session-identity.ts'
import type { SessionState } from '../../sessions/session-store.ts'
import { JsonlSessionStore } from '../../sessions/session-store-jsonl.ts'
import { withTempWorkspace } from '../../testing/workspace.ts'
import { workspacePath } from '../../utils/paths.ts'
import { startMainRuntime } from './start.ts'

type Message = { role: string; content: unknown }

function includesMessage(messages: Message[], role: string, text: string) {
  return messages.some(m => m.role === role && JSON.stringify(m.content)?.includes(text))
}

const report = 'The daily total increased to 42.'
const question = 'Which entries changed?'
const followUp = 'What was the previous total?'
const answers = ['Entries A and B changed.', 'The previous total was 37.']

async function seedPublication(home: string) {
  const store = new JsonlSessionStore(workspacePath(projectPaths(home, 'default').home, '.sessions'))
  await store.init()
  try {
    const jobId = randomUUID(), runId = randomUUID(), sessionId = `cron:${runId}`
    const publishedAt = new Date().toISOString()
    const state: SessionState = {
      sessionId, executionId: sessionId, projectId: 'default', ownershipVersion: 2, physicalIdVersion: 2,
      mode: 'task', segmentIndex: 0, executionStatus: 'completed', automationCallerSettled: true, lastActivityAt: publishedAt,
      automation: { jobId, runId, name: 'Daily totals', contextMode: 'fresh', startedAt: publishedAt, attentionAt: publishedAt,
        config: { source: 'cron', schedule: 'daily', attention: { mode: 'auto', criteria: 'Changed totals' } } },
      statePersistence: { version: 1, kind: 'fresh-automation', jobId },
    }
    const receipt: SessionTurnFact = { sessionId, turnId: randomUUID(), inputId: randomUUID(),
      source: { kind: 'event', eventId: randomUUID(), type: 'cron', source: 'cron' },
      status: 'completed', finalReply: true, content: report }
    await store.saveState(sessionId, state)
    await store.createSessionLog(physicalSessionId(state), [{ execution_receipt: receipt }])
    await store.archiveState(state)
    return sessionId
  } finally { store.close() }
}

test('Main links an archived publication to an authorized Web discussion and continues it through chat', { timeout: 30_000 }, async () => {
  await withTempWorkspace(async root => {
    const home = join(root, 'home')
    const runSessionId = await seedPublication(home)
    const calls: Message[][] = []
    const provider = createServer(async (req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url !== '/v1/chat/completions') return res.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }] }))
      const body = JSON.parse(Buffer.concat(await req.toArray()).toString('utf8'))
      // Settle each ordinary turn explicitly so no automatic self-check consumes the next reply.
      const message = calls.length % 2 === 0
        ? { role: 'assistant', tool_calls: [{ id: `settle_${calls.length}`, type: 'function', function: {
            name: 'write', arguments: JSON.stringify({ path: 'v:sessions/self.json', content: '{"completed":true}' }),
          } }] }
        : { role: 'assistant', content: answers[Math.floor(calls.length / 2)] ?? 'Unexpected call' }
      calls.push(body.messages)
      res.end(JSON.stringify({ choices: [{ message }] }))
    }).listen(0, '127.0.0.1')
    await once(provider, 'listening')
    try {
      const providerAddress = provider.address()
      assert(providerAddress && typeof providerAddress !== 'string')
      const reservation = reservePort().listen(0, '127.0.0.1')
      await once(reservation, 'listening')
      const address = reservation.address()
      assert(address && typeof address !== 'string')
      await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()))
      const credential = randomUUID()
      const config = ConfigSchema.parse({
        agent: { workspace: home, sessionStorage: 'jsonl', model: 'deepseek-chat@deepseek', thinking: { type: 'disabled' } },
        providers: { deepseek: { apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${providerAddress.port}/v1` } },
        channels: {}, mcp: {},
      })
      const runtime = await startMainRuntime(config, { gateway: { host: '127.0.0.1', port: address.port, launchCredential: credential } })
      try {
        await runtime.ready
        const request = (path: string, body?: object, authorized = true) => fetch(`http://127.0.0.1:${address.port}/projects/default/api/${path}`, {
          method: body ? 'POST' : 'GET', body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
          headers: { 'content-type': 'application/json', ...(authorized ? { authorization: `Bearer ${credential}` } : {}) },
        })
        async function api(path: string, body?: object) {
          const response = await request(path, body)
          const data = await response.json()
          assert.equal(response.status, 200, `${path}: ${JSON.stringify(data)}`)
          return data
        }
        const replies = 'automation-replies'
        const lookup = (id: string) => `${replies}?sessionId=${encodeURIComponent(id)}`
        const intent = { runSessionId, requestId: randomUUID(), message: question }
        assert.equal((await request(lookup(runSessionId), undefined, false)).status, 401)
        assert.equal((await request(replies, intent, false)).status, 401)
        assert.equal((await api(lookup(runSessionId))).discussion, null)
        const { discussion } = await api(replies, intent)
        assert.equal(discussion.runSessionId, runSessionId)
        assert.equal(discussion.excerpt, report)
        const { sessionId } = discussion
        assert.match(sessionId, /^web:chat-[0-9a-f-]{36}$/)
        const chatId = sessionId.slice('web:'.length)
        // Both sends acknowledge admission, not completion. Wait for the actual assistant reply.
        async function historyThrough(answer: string) {
          const signal = AbortSignal.timeout(8000)
          for (;;) {
            const { history } = await api(`chat/session?chatId=${encodeURIComponent(chatId)}`)
            if (includesMessage(history, 'assistant', answer)) return history
            await delay(30, undefined, { signal })
          }
        }
        assert.ok(includesMessage(await historyThrough(answers[0]), 'user', question))
        assert.equal((await api('chat/send', { chatId, content: followUp, stream: false })).chatId, chatId)
        const history = await historyThrough(answers[1])
        assert.equal(calls.length, 4)
        assert.ok(includesMessage(calls[0], 'user', report))
        assert.ok(includesMessage(calls[0], 'user', question))
        for (const messages of [history, calls[2]]) {
          assert.ok(includesMessage(messages, 'assistant', answers[0]))
          assert.ok(includesMessage(messages, 'user', followUp))
        }
        for (const id of [runSessionId, sessionId]) assert.deepEqual((await api(lookup(id))).discussion, discussion)
        const { sessions } = await api('sessions/summary?scope=navigation')
        assert.equal(sessions.find((row: { sessionId: string }) => row.sessionId === sessionId)?.automationReplyTo, runSessionId)
      } finally { await runtime.shutdown() }
    } finally { await new Promise<void>((resolve, reject) => provider.close(error => error ? reject(error) : resolve())) }
  })
})
