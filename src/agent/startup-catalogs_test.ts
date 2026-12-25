import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withTempWorkspace } from '../testing/workspace.ts'
import { workspacePath } from '../utils/paths.ts'
import { AgentApp, type AgentOptions } from './app.ts'
import { AgentTypesManager } from './types/manager.ts'

test('workspace Agent edits during a slow skill scan reach the first session load', async () => {
  await withTempWorkspace(async home => {
    const dir = workspacePath(home, 'agents', 'general')
    await mkdir(dir, { recursive: true })
    const change = (model: string) => writeFile(join(dir, 'AGENT.md'), `---\nname: general\nmodel: ${model}\n---\nFixture`)
    await change('before')
    const agentTypes = new AgentTypesManager(home)
    const skills = Promise.withResolvers<void>(), scanning = Promise.withResolvers<void>()
    const events: string[] = []
    const agent = new AgentApp({
      mcpManager: { ensureLoaded: async () => { events.push('mcp') } },
      skills: { load: () => { scanning.resolve(); return skills.promise }, startWatching: () => events.push('skills-watch') },
      agentTypes,
      sessions: { start: async () => {
        assert.equal(agentTypes.resolve('general')?.model, 'after')
        assert.ok(agentTypes.resolve('sub'))
        events.push('sessions')
      } },
    } as unknown as AgentOptions)
    const started = agent.start()
    try {
      await scanning.promise
      assert.deepEqual(events, ['mcp'])
      assert.equal(agentTypes.resolve('general'), undefined)
      await change('after')
      skills.resolve()
      await started
      assert.deepEqual(events, ['mcp', 'skills-watch', 'sessions'])
    } finally {
      skills.resolve()
      try { await started } finally { await agentTypes.stopWatching() }
    }
  })
})
