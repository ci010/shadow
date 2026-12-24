import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import type { ChatMessage } from '../../providers/provider.ts'
import { shortPhysicalReference } from '../../sessions/history-view.ts'
import { physicalSessionId } from '../../sessions/session-identity.ts'
import { JsonlSessionStore } from '../../sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../../sessions/session-store-sqlite.ts'
import { withTempWorkspace } from '../../testing/workspace.ts'
import type { ExecutionContext } from '../../tools/context.ts'
import { ReadTool } from '../../tools/read.ts'
import { createSessionsHandler } from '../../vfs/mounts.ts'
import { VirtualFs } from '../../vfs/virtual-fs.ts'
import { verifyMediaGaps } from './media-gaps.ts'
import { LearningRuntime } from './pipelines.ts'
import { fakeSessions } from './test-fixtures.ts'

const signal = new AbortController().signal
const call = (id: string, name: string, args = {}) => ({ id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } })
const exchange = (path: string, content: string, offset = 1, limit = 100): ChatMessage[] => [
  { role: 'assistant', content: null, tool_calls: [call('read', 'read', { path, offset, limit })] },
  { role: 'tool', tool_call_id: 'read', content },
]

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: a legacy result-coordinate error requires the exact later paired call, never the adjacent event`, async () => withTempWorkspace(async home => {
    const store = new Store(join(home, 'sessions'))
    await store.init()
    try {
      const sessionId = 'web:source'
      const { sessions, records } = fakeSessions(home, [{ sessionId, segmentIndex: 1, total: 4 }])
      const source = records.get(sessionId)!
      const physical = physicalSessionId(source, 0), short = `v:sessions/${shortPhysicalReference(physical)}`
      const wrong = `${short}/c/3.1`, correct = `${short}/c/1.2`, full = `v:sessions/${physical}/full`
      const legacy = 'Error executing read: Unknown tool call coordinate in physical session.'
      const messages: ChatMessage[] = [
        { role: 'assistant', content: null, tool_calls: [call('other', 'read'), call('exact', 'ask')] },
        { role: 'tool', tool_call_id: 'other', content: 'other result' },
        { role: 'tool', tool_call_id: 'exact', content: [{ type: 'text', text: '{"media":["restricted-path"]}' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,c2VjcmV0' } }] },
        { role: 'user', content: 'background event' },
      ]
      await store.createSessionLog(physical, messages.map(m => ({ ...m })))
      const runtime = new LearningRuntime(sessions, 'a'), { ledger } = runtime
      const { id } = ledger.create('encapsulator', [], [{ id: 'log', path: 'memory/events/day.jsonl', origin: 'v:memory/topics/wiki.md', who: 'reflector', what: 'review', when: 'then' }])
      for (const sessionId of ['cron:old', 'cron:new']) {
        records.set(sessionId, { sessionId, projectId: 'a', segmentIndex: 0 })
        ledger.bind(id, sessionId)
        if (sessionId === 'cron:old') ledger.interrupt(id, 'retry')
      }
      const old = physicalSessionId(records.get('cron:old')!)
      let later: ChatMessage[] = []
      let inventories = 0, histories = 0
      sessions.listHistoryStates = async () => { inventories++; return [...records.values()] }
      sessions.getHistory = async (key, query) => {
        if (key === sessionId) histories++
        if (key === 'cron:new') return { messages: later, total: later.length }
        const entries = await Array.fromAsync(store.readSessionLog(query!.physicalId!)) as unknown as ChatMessage[]
        const start = query?.offset ?? 0
        return { messages: entries.slice(start, start + (query?.pageSize ?? entries.length)), total: entries.length }
      }
      const vfs = new VirtualFs(), handler = createSessionsHandler(sessions)
      vfs.mount('v:sessions', 'fixture', handler.read, handler.list)
      const reader = new ReadTool(home, vfs)
      const read = async (path: string, offset = 1, limit = 100) => String(await reader.execute({ path, offset, limit }, { sessionId: 'cron:new', signal } as ExecutionContext))
      let hinted = ''
      await assert.rejects(read(wrong), (error: Error) => {
        hinted = `Error executing read: ${error.message}`
        return /#3 is a tool result. Use \/c\/1\.2/.test(hinted)
      })
      await assert.rejects(read(`${short}/c/4.1`), /only assistant calls/)
      const content = await read(correct)
      assert.match(content, /\[object Object\]/)
      assert.doesNotMatch(content, /restricted-path|c2VjcmV0|other result|background event/)
      const event = await read(full, 13, 2)
      assert.match(event, /#4 .*\nbackground event/)
      await store.createSessionLog(old, exchange(wrong, legacy, 50, 1).map(m => ({ ...m })))
      const audit = () => runtime.inspectEffects(ledger.batch(id), false, true)
      await assert.rejects(audit(), /Unknown tool call coordinate/)
      const view = exchange(full, event, 13, 2)
      later = [...exchange(full, event, 10, 2), ...exchange(correct, content)]
      await assert.rejects(audit(), /Unknown tool call coordinate/)
      const withOrigin = (refs: string[]) => {
        const current = ledger.batch(id)
        current.inputEvents = current.inputEvents.map(log => ({ ...log, origin: sessionId, refs }))
        return runtime.inspectEffects(current, false, true)
      }
      later = exchange(correct, content)
      await assert.rejects(withOrigin([]), /Unknown tool call coordinate/)
      await withOrigin([full])
      await withOrigin([`${short}/calls/exact`])
      await assert.rejects(withOrigin([`${short}/calls/other`]), /Unknown tool call coordinate/)
      const otherSegment = physicalSessionId(source, 1)
      later = [...view, ...exchange(correct, content)]
      await withOrigin([])
      for (const ref of [`v:sessions/${otherSegment}/full`, `v:sessions/${shortPhysicalReference(otherSegment)}/overview`]) {
        await assert.rejects(withOrigin([ref]), /Unknown tool call coordinate/)
        await withOrigin([ref, `${short}/full`])
      }
      for (const path of [full, `${short}/full`]) {
        const misplaced = exchange(full, event, 10, 2)
        const nested = '    #3 [TOOL]\n' + event
        later = [...misplaced, ...exchange(path, nested, 12, 3), ...exchange(correct, content)]
        await withOrigin([])
      }
      later = [...view, ...exchange(`${short}/c/2.1`, legacy), ...exchange(`v:sessions/${physical}/c/3.2`, legacy),
        ...exchange(`${short}/c/1.1`, await read(`${short}/c/1.1`)), ...exchange(correct, content)]
      inventories = histories = 0
      await audit()
      assert.deepEqual({ inventories, histories }, { inventories: 1, histories: 1 })
      later = view
      await assert.rejects(audit(), /\/c\/1\.2 lines \[1, 8\)/)
      const gaps: string[] = []
      await runtime.inspectEffects(ledger.batch(id), false, false, signal, gaps)
      assert.deepEqual(gaps, [`${correct} lines [1, 8) (Rejected result coordinate ${wrong}; read the paired assistant call instead)`])
      for (const bad of [exchange(correct, 'forged'), exchange(correct, await read(correct, 1, 4), 1, 4),
        exchange(correct, content.replace('exact', 'fabricated')), exchange(`${short}/c/1.1`, await read(`${short}/c/1.1`))]) {
        later = [...view, ...bad]
        await assert.rejects(audit(), /Unresolved/)
      }
      later = [...view, ...exchange(correct, await read(correct, 1, 4), 1, 4), ...exchange(correct, await read(correct, 5, 4), 5, 4)]
      await audit()
      source.projectId = 'foreign'
      await assert.rejects(audit(), /Unknown tool call coordinate/)
      source.projectId = 'a'
      later.push(...exchange(correct, 'Error: access denied'))
      await assert.rejects(audit(), /access denied/)
      later = [...view, ...exchange(wrong, hinted), ...exchange(`v:sessions/${physical}/c/1.2`, content)]
      await audit()
      for (const [path, error] of [[wrong, 'Error: access denied'], [wrong, `${legacy} forged`], [`${short}/c/4.1`, legacy], [correct, legacy]]) {
        later = [...view, ...exchange(path, error), ...exchange(correct, content)]
        await assert.rejects(audit(), /Unresolved/)
      }
      later = [...view, ...exchange(correct, content), ...exchange(wrong, legacy)]
      await assert.rejects(audit(), /Unresolved/)
      const batch = ledger.create('reflector', [{ sessionId, physicalId: physical, segmentIndex: 0, offset: 0, end: 4 }], [])
      const items = [{ physicalId: physical, message: 3, kind: 'tool_image_object' as const }]
      assert.deepEqual(await verifyMediaGaps(sessions, 'a', batch, { onlyUnresolved: true, items }, signal), items)
      assert.deepEqual(await Array.fromAsync(store.readSessionLog(physical)), messages)
      await store.appendRawEvents(physical, [{ ...messages[0] }])
      later = [...view, ...exchange(correct, content)]
      await assert.rejects(audit(), /Unknown tool call coordinate/)
    } finally { store.close?.() }
  }))
}
