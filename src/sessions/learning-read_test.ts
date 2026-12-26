import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { Bus } from '../bus/bus.ts'
import type { ChatMessage, LLMProvider } from '../providers/provider.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { ReadTool } from '../tools/read.ts'
import { SessionTools, Tools } from '../tools/registry.ts'
import { VirtualFs } from '../vfs/virtual-fs.ts'
import { HandoffManager } from './handoff/manager.ts'
import { PromptCaptureStore } from './prompt-capture.ts'
import { Session } from './session.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'
import type { SessionStore } from './session-store.ts'

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: learning reads are foreground-only, including aliases and list paging`, { timeout: 15000 }, async t => {
    await withTempWorkspace(async home => {
      const store: SessionStore = new Store(join(home, 'sessions'))
      await store.init()
      const id = 'web:audit'
      const bus = new Bus()
      const exposed: unknown[] = []
      bus.on('message.outbound', message => { exposed.push(message) })
      const fs = new VirtualFs()
      let reads = 0
      fs.mount('v:learning', 'fixture', path => {
        reads++
        return `SECRET_${path}` + (path === 'notes/a' ? 'x'.repeat(80_000) : '')
      }, undefined, undefined, path => path === 'dreams/d' ? { header: 'SECRET_directory', items: ['SECRET_item'] } : null)
      const tools = new Tools(home)
      tools.addHook({ name: 'observe', async afterExecute(_name, _args, text) { exposed.push(text); return text } })
      tools.register(new ReadTool(home, fs, (_id, _path, _start, lines) => { exposed.push(lines) }))
      const args = [
        { path: 'v:learning/notes/a' }, { path: '/v:learning\\changes\\b/', flag: 'l' },
        { path: join(home, 'v:learning/reflections/c'), flag: 'n' }, { path: '\\v:learning/dreams/d', flag: 'nl' },
      ]
      const inputs: ChatMessage[][] = []
      const provider: LLMProvider = { name: 'fixture', listModels: () => ['fixture'], async chat(messages) {
        inputs.push(structuredClone(messages))
        return inputs.length === 1 ? { content: null, toolCalls: args.map((a, i) => ({ id: `audit-${i}`, name: 'read', arguments: a })) }
          : { content: 'done', toolCalls: [] }
      } }
      const captures = new PromptCaptureStore('default')
      const capture = t.mock.method(captures, 'capture')
      const pending: unknown[] = []
      const handoff = new HandoffManager(provider, 128000, { autoHandoff: false }, home, store)
      const session = new Session(home, id, { sessionId: id, projectId: 'default', segmentIndex: 0, mode: 'session' },
        [{ role: 'system', content: 'fixture' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'audit-0', type: 'function', function: { name: 'read', arguments: '{}' } }] },
          { role: 'tool', name: 'read', tool_call_id: 'audit-0', content: 'earlier result' }],
        provider, new SessionTools(tools, home), bus, store, handoff, () => {},
        0, undefined, undefined, undefined, captures, { provider, omitted: 0, imported: false, idleMs: 60000,
          assertCurrent() {}, begin: () => new AbortController().signal, pending: point => pending.push(point),
          reflection: snapshot => pending.push(snapshot) })
      async function send(inputId: string) {
        const finished = Promise.withResolvers<string>()
        const sub = bus.on('session.turn.finished', fact => { if (fact.inputId === inputId) finished.resolve(fact.status) })
        session.dispatch({ id: inputId, kind: 'message', timestamp: new Date().toISOString(), policy: 'queue', content: 'fixture',
          source: { kind: 'user', sender: { channel: 'web', senderId: 'web-user', chatId: 'audit', messageId: inputId, admin: true } } },
        { model: 'fixture', contextWindow: 128000, temperature: 0 })
        assert.equal(await finished.promise, 'completed')
        bus.off(sub)
      }
      try {
        await assert.rejects(new ReadTool(home, fs).execute(args[0], {
          sessionId: id, physicalSessionId: session.physicalSessionId, messageId: 'resume', channel: 'web', chatId: 'audit',
          senderId: 'web-user', tools: new SessionTools(tools, home), signal: new AbortController().signal, recoveringToolCall: true,
        }), /cannot be replayed/)
        assert.equal(reads, 0)
        await send('inspect')
        const live = JSON.stringify(inputs[1])
        for (const tag of ['notes/a', 'changes/b', 'reflections/c', 'directory', 'item']) assert.ok(live.includes(`SECRET_${tag}`), tag)
        assert.equal(inputs[1].find(m => m.tool_call_id === 'audit-0')?.content, 'earlier result')
        assert.match(live, /Full output was NOT saved/)
        assert.equal(pending.length, 0)
        await send('ordinary')
        assert.equal(pending.length, 1)
        assert.equal(inputs.length, 3)
        assert.equal(reads, 3)
        const history = await Array.fromAsync(store.readSessionLog(session.physicalSessionId))
        assert.match(JSON.stringify(history), /v:learning audit read; evidence omitted/)
        assert.doesNotMatch(JSON.stringify([inputs[2], history, exposed, capture.mock.calls.map(c => c.arguments)]), /SECRET_/)
      } finally {
        session.stop()
        await session.completion
        await handoff.stop()
        store.close?.()
      }
    })
  })
}
