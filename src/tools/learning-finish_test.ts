import assert from 'node:assert/strict'
import test from 'node:test'
import { SessionTools, Tools } from './registry.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import type { ExecutionContext } from './context.ts'

test('learning finish preserves receipt tool/argument capacity and denies hidden work', async () => withTempWorkspace(async workspace => {
  const base = new Tools(workspace)
  const executed: string[] = []
  for (const name of ['read', 'learning_result']) base.register({ name, description: name,
    parameters: { type: 'object', properties: {}, additionalProperties: true }, execute: async () => { executed.push(name); return 'ok' } })
  const tools = new SessionTools(base, workspace)
  tools.setTrustedLimits({ allowedTools: ['read', 'learning_result'], inferenceRequests: 2, toolCalls: 2, argumentBytes: 1000 })
  tools.reserveReceipt('learning_result')
  const context = { sessionId: 'fixture', tools, signal: new AbortController().signal } as ExecutionContext
  assert.match(String(await tools.execute('read', { text: 'a'.repeat(800) }, context)), /receipt capacity/)
  assert.equal(await tools.execute('read', {}, context), 'ok')
  assert.match(String(await tools.execute('read', {}, context)), /receipt capacity/)
  tools.restrictToReceipt('learning_result')
  assert.match(String(await tools.execute('read', {}, context)), /finish boundary/)
  assert.equal(await tools.execute('learning_result', { summary: 'honest partial' }, context), 'ok')
  assert.deepEqual(executed, ['read', 'learning_result'])
}))


test('encapsulation checks UTF-8 bytes before charging exploration; only targeted saves may use the write reserve', async () => withTempWorkspace(async workspace => {
  const base = new Tools(workspace)
  const allowedTools = ['read', 'search', 'write', 'learned_skill', 'learning_memory', 'learning_result']
  for (const name of allowedTools) base.register({ name, description: name,
    parameters: { type: 'object', properties: {}, additionalProperties: true }, execute: async () => 'ok' })
  const tools = new SessionTools(base, workspace)
  tools.setTrustedLimits({ allowedTools, inferenceRequests: 8, toolCalls: 24, argumentBytes: 192000 })
  tools.reserveReceipt('learning_result')
  const ctx = { sessionId: 'fixture', tools, signal: new AbortController().signal } as ExecutionContext
  assert.equal(await tools.execute('search', { q: 'a'.repeat(123992) }, ctx), 'ok')
  assert(tools.needsSaveBoundary)
  for (const name of ['read', 'search', 'write', 'learned_skill', 'learning_memory']) {
    assert.match(String(await tools.execute(name, { action: 'read' }, ctx)), /Exploration limit/)
  }
  assert.match(String(await tools.execute('learned_skill', { action: 'save', content: '字'.repeat(18000) }, ctx)), /receipt capacity/)
  assert.equal(await tools.execute('learned_skill', { action: 'patch', replacement: '字'.repeat(8000) }, ctx), 'ok')
  assert.equal(await tools.execute('learning_memory', { action: 'save', guidance: '字'.repeat(8000) }, ctx), 'ok')
  assert.equal(await tools.execute('learning_result', { summary: '字'.repeat(2600) }, ctx), 'ok')
}))
