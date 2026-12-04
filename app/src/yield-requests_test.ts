import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseYieldResponse, yieldDeadlineText, type AskRequest } from './yield-requests.ts'

function inputRequest(overrides: Partial<AskRequest> = {}): AskRequest {
  return {
    kind: 'input',
    id: 'req-1',
    sessionId: 'web:root',
    question: 'Which environment?',
    recipient: { kind: 'user', sessionId: 'web:root' },
    origin: { physicalId: 'web:root-0' },
    createdAt: '2026-01-01T00:00:00.000Z',
    deadline: null,
    ...overrides,
  }
}

test('parseYieldResponse parses null, plain input, and inline round requests and rejects legacy decision payloads', () => {
  assert.equal(parseYieldResponse({ request: null }, 'web:root'), null)
  const plain = inputRequest()
  assert.deepEqual(parseYieldResponse({ request: plain }, 'web:root'), plain)
  const round = inputRequest({
    question: 'Pick one?',
    questions: [{ content: 'Pick one?', options: ['A', 'B'] }],
  })
  assert.deepEqual(parseYieldResponse({ request: round }, 'web:root'), round)
  assert.throws(() => parseYieldResponse({ request: { id: 'old', sessionId: 'web:root', question: 'Legacy?', options: ['A', 'B'], defaultOption: 'A' } }, 'web:root'))
  assert.throws(() => parseYieldResponse({}, 'web:root'))
})

test('yieldDeadlineText formats input deadlines and returns empty string when null', () => {
  assert.equal(yieldDeadlineText(inputRequest({ deadline: null }), Date.now()), '')
  const text = yieldDeadlineText(inputRequest({ deadline: '2026-01-01T00:05:00.000Z' }), Date.now())
  assert.match(text, /expires|自动|输入/i)
})
