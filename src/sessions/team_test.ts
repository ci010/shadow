import assert from 'node:assert/strict'
import test from 'node:test'
import { TeamDelegations, parseTeamState } from './team.ts'
import type { SessionState } from './session-store.ts'
import type { SessionTurnFact } from './input.ts'

const first = `team:${'a'.repeat(64)}`, second = `team:${'b'.repeat(64)}`
function fixture() {
  const state: SessionState = { sessionId: 'web:member', mode: 'session', teamParentSessionId: 'web:parent', segmentIndex: 0 }
  const inputs: string[] = [], notices: string[] = []
  let unavailable = false
  const desk = new TeamDelegations({
    states: () => [state], physical: () => 'member-segment',
    async send(_, input) { inputs.push(input.id) },
    async save(s) { parseTeamState(s.team) },
    async notify(t, kind) {
      if (unavailable) throw new Error('Fixture delivery interrupted')
      notices.push(`${kind}:${t.taskId}:${t.revision}`)
    },
    async cancel() { throw new Error('Fixture has no running process') },
  })
  const fact = (inputId: string): SessionTurnFact => ({ inputId, sessionId: state.sessionId, turnId: `turn:${inputId}`,
    status: 'completed', reported: true, content: 'evidence', source: { kind: 'session', sessionId: 'web:parent' } })
  return { state, desk, inputs, notices, fact, offline: (value: boolean) => { unavailable = value } }
}

test('only the matching report settles; negative and late reports cannot deliver success or consume a later delegation', async () => {
  const { state, desk, inputs, notices, fact } = fixture()
  await Promise.all([desk.enqueue(state, first, 'first', 2, ''), desk.enqueue(state, second, 'second', 2, '')])
  await desk.settle(state, fact('ordinary'))
  assert.deepEqual(notices, [])
  await desk.settle(state, { ...fact(inputs[0]), status: 'failed', error: 'blocked by permission' })
  await desk.settle(state, fact(inputs[0]))
  assert.equal(inputs.length, 2)
  assert.equal(state.team?.active?.taskId, second)
  assert.equal(state.team?.history[0].workflow.failure, 'blocked by permission')
  assert.deepEqual(notices, [`failed:${first}:0`])
  await desk.recover(state)
  assert.equal(inputs.length, 2)
  assert.match(state.team!.history[1].workflow.failure!, /restart/)
})

test('recovery retries a missing review notice without ever replaying the worker', async () => {
  const { state, desk, inputs, notices, fact, offline } = fixture()
  await desk.enqueue(state, first, 'first', 1, '')
  offline(true)
  await desk.settle(state, fact(inputs[0]))
  assert.equal(state.team?.active?.status, 'in_review')
  offline(false)
  await desk.recover(state)
  await desk.recover(state)
  assert.deepEqual(notices, [`review:${first}:1`])
  assert.equal(inputs.length, 1)
  assert.equal((await desk.review('web:parent', first, 1, 'changes_requested', 'revise')).workflow.terminal, 'failed')
})
