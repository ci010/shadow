import assert from 'node:assert/strict'
import test from 'node:test'
import type { SessionState } from './session-store.ts'
import { allowsTeamMessage } from './team-message.ts'

function session(sessionId: string, teamParentSessionId?: string): SessionState {
  return { sessionId, teamParentSessionId, mode: 'session', segmentIndex: 0 }
}

test('only explicit direct team edges or an actual execution owner allow member messages', () => {
  const root = session('web:root')
  const member = session('web:member', root.sessionId)
  const sibling = session('web:sibling', root.sessionId)
  const junior = session('web:junior', member.sessionId)
  const peer = { ...session('web:legacy'), createdBySessionId: member.sessionId }
  const task = { ...session('task:child'), mode: 'task' as const, parentSessionId: member.sessionId }
  const fork = { ...session('web:fork'), parentSessionId: member.sessionId }
  function both(a: SessionState, b: SessionState, expected: boolean) {
    assert.equal(allowsTeamMessage(a, b), expected)
    assert.equal(allowsTeamMessage(b, a), expected)
  }
  both(root, member, true)
  both(root, peer, true)
  both(member, junior, true)
  both(member, task, true)
  both(member, member, true)
  both(member, sibling, false)
  both(member, peer, false)
  both(member, fork, false)
  both(root, junior, false)
  both(sibling, task, false)
  assert.equal(allowsTeamMessage(member, undefined), false)
  assert.equal(allowsTeamMessage(null, member), false)
})
