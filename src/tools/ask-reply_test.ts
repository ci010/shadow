import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AskTool } from './ask.ts'
import { ReplyTool } from './reply.ts'
import { InputRequests } from '../sessions/input-requests.ts'
import { YieldError } from '../sessions/input-request.ts'
import type { ExecutionContext } from './context.ts'
import type { SessionState } from '../sessions/session-store.ts'

const invalid = (error: unknown) => error instanceof YieldError && error.code === 'invalid_request'
const forbidden = (error: unknown) => error instanceof YieldError && error.code === 'forbidden'

function harness() {
  const states: Record<string, SessionState> = {
    'web:root': { sessionId: 'web:root', segmentIndex: 0, mode: 'session', agentType: 'general' },
    'sub:child': { sessionId: 'sub:child', segmentIndex: 0, mode: 'task', parentSessionId: 'web:root', agentType: 'sub' },
  }
  const inputs = new InputRequests({
    getState: id => states[id],
    resolveAgentName: state => state.agentType,
    assertAccess: () => {},
    timeout: () => null,
    changed: () => {},
    write: async () => {},
    notify: async () => {},
  })
  const ask = new AskTool(inputs)
  const reply = new ReplyTool(inputs)
  const ctx = (sessionId = 'web:root', extra: Partial<ExecutionContext> = {}): ExecutionContext => ({
    sessionId,
    physicalSessionId: `${sessionId}-0`,
    channel: sessionId.startsWith('web:') ? 'web' : 'virtual',
    inputSource: 'user',
    senderId: 'web-user',
    toolCallId: 'ask-call',
    signal: new AbortController().signal,
    ...extra,
  }) as ExecutionContext
  return { inputs, ask, reply, ctx }
}

test('ask accepts either questions (inline round) or question (plain text) and rejects legacy decision args', async () => {
  const h = harness()
  const c = h.ctx('web:root')
  await assert.rejects(h.ask.execute({ kind: 'decision', question: 'Q?', options: ['A', 'B'], default_option: 'A' }, c), invalid)
  await assert.rejects(h.ask.execute({ action: 'context' }, c), invalid)
  await assert.rejects(h.ask.execute({ question: 'A', questions: [{ content: 'B', options: ['X', 'Y'] }] }, c), invalid)
  await assert.rejects(h.ask.execute({}, c), invalid)
  await assert.rejects(h.ask.execute({ question: 'Q?' }, h.ctx('qq:room', { channel: 'qq' })), forbidden)

  const roundPending = h.ask.execute({ questions: [{ content: 'Pick one?', options: ['Alpha', 'Beta'] }] }, c)
  await new Promise(resolve => setTimeout(resolve, 10))
  const req = h.inputs.get('web:root')!
  assert.ok(req)
  assert.equal(req.questions?.length, 1)
  await h.inputs.replyUserRound('web:root', req.id, [{ option: 'Alpha' }], async () => {})
  const roundResult = JSON.parse(await roundPending as string)
  assert.equal(roundResult.answeredBy, 'user')
  assert.deepEqual(roundResult.answers, [{ option: 'Alpha' }])
  h.inputs.stop()
})

test('child ask(question) is answered by parent reply(request_id, text)', async () => {
  const h = harness()
  const childPending = h.ask.execute({ question: 'Which environment?' }, h.ctx('sub:child', { inputSource: 'session' }))
  await new Promise(resolve => setTimeout(resolve, 10))
  const req = h.inputs.get('sub:child')!
  assert.ok(req)
  assert.equal(req.recipient.kind, 'parent')
  const replyOut = JSON.parse(await h.reply.execute({ request_id: req.id, text: 'staging' }, h.ctx('web:root')))
  assert.equal(replyOut.text, 'staging')
  const childOut = JSON.parse(await childPending as string)
  assert.equal(childOut.text, 'staging')
  assert.equal(childOut.answeredBy, 'parent')
  h.inputs.stop()
})
