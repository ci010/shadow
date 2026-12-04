import assert from 'node:assert/strict'
import test from 'node:test'
import { followUpInput } from './session-follow-up.ts'

test('followUpInput includes extracted OPTION follow-up choices during self_check', () => {
  const entry = { phase: 'self_check' as const, inputId: 'in-1', dueAt: 1000, startedAt: 1000, wakes: 0 }
  const withOptions = followUpInput(entry, undefined, ['Run tests', 'Commit changes'])
  assert.match(withOptions.content as string, /The previous reply offered these follow-up options: "Run tests", "Commit changes"\./)
  assert.match(withOptions.content as string, /Pick the best option and either schedule a concrete followUp to proceed with it, use ask if user input is truly required, or mark completed: true if no further action is needed\./)

  const withoutOptions = followUpInput(entry)
  assert.doesNotMatch(withoutOptions.content as string, /The previous reply offered these follow-up options/)
})

test('followUpInput preserves scheduled follow_up prompt even if options are passed', () => {
  const entry = { phase: 'follow_up' as const, inputId: 'in-2', dueAt: 5000, startedAt: 1000, wakes: 1 }
  const input = followUpInput(entry, { next: 'Check CI status', after: 30 }, ['Ignored option'])
  assert.match(input.content as string, /Scheduled Session follow-up/)
  assert.match(input.content as string, /Check CI status/)
  assert.doesNotMatch(input.content as string, /Ignored option/)
})
