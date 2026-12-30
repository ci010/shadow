import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ImportTool } from './load-tool.ts'
import { InvokeTool } from './invoke-tool.ts'
import { Tools, SessionTools } from './registry.ts'
import type { ExecutionContext } from './context.ts'

test('retired session_create is not discoverable or invokable locally or remotely', async () => {
  const base = new Tools(process.cwd())
  const importer = new ImportTool(new Map(), process.cwd())
  base.register(new InvokeTool(importer))
  const tools = new SessionTools(base, process.cwd())
  const context = { projectId: 'p', sessionId: 'web:actor', tools, signal: new AbortController().signal } as ExecutionContext
  assert(!tools.names().includes('session_create'))
  assert.equal(importer.canInvokeFromRemote('session_create'), false)
  const result = await tools.execute('invoke_tool', { name: 'session_create', args: { topic: 'Should not start' } }, context)
  assert.match(String(result), /not found|unknown|unavailable|error/i)
  assert(!tools.hasDynamic('session_create'))
})
