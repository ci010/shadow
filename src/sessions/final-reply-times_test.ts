import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { Bus } from '../bus/bus.ts'
import type { LLMProvider } from '../providers/provider.ts'
import { observeSessionInvalidations } from '../runtime/main/session-realtime.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { SessionTools, Tools } from '../tools/registry.ts'
import { BaseSession } from './base-session.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'
import type { SessionTurnFact } from './input.ts'

class ReplySession extends BaseSession {
  rejectNext = true
  protected override acceptFinalResponse() {
    if (!this.rejectNext) return true
    this.rejectNext = false
    return false
  }

  async turn(status: SessionTurnFact['status'] = 'completed') {
    const signal = new AbortController().signal
    const content = await this.runLlmLoop({ sessionId: this.id, physicalSessionId: this.physicalSessionId,
      channel: 'web', chatId: 'chat-fixture', senderId: 'user', messageId: 'fixture', tools: this.tools, signal },
    { model: 'fixture', contextWindow: 128000, temperature: 0 }, signal)
    await this.finishTurn({ sessionId: this.id, turnId: 'turn', inputId: 'input', status, content,
      source: { kind: 'session', sessionId: 'test' } })
  }
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: only completed replies index their persisted assistant card, capped across reload`, async () => withTempWorkspace(async home => {
    const dir = join(home, '.sessions')
    const sessionId = 'web:chat-fixture'
    const store = new Store(dir)
    await store.init()
    const bus = new Bus()
    const invalidations: string[] = []
    const replyFlags: Array<true | undefined> = []
    const stop = observeSessionInvalidations(bus, { invalidateSessions: (id, turn, changes, finalReply) => {
      if (id === sessionId && changes?.includes('metadata')) replyFlags.push(finalReply)
      if (id === sessionId && turn && changes?.includes('metadata')) invalidations.push(turn)
    } })
    const prior = Array.from({ length: 105 }, (_, i) => new Date(i).toISOString())
    let expected: string[]
    try {
      const legacy = { sessionId, mode: 'session' as const, segmentIndex: 0 }
      await store.saveState(sessionId, legacy)
      assert.equal((await store.getState(sessionId))?.finalReplyTimes, undefined)
      await store.saveState(sessionId, { ...legacy, finalReplyTimes: prior })
      const state = (await store.getState(sessionId))!
      assert.deepEqual(state.finalReplyTimes, prior.slice(-100))
      const tools = new Tools(home)
      tools.register({ name: 'read', description: 'test', parameters: { type: 'object', properties: {} }, async execute() { return 'ok' } })
      const replies = ['intermediate', 'superseded', 'answer', 'failed', 'cancelled', '   ']
      const provider: LLMProvider = { name: 'fixture', listModels: () => [], chat: async () => {
        const content = replies.shift()!
        return { content, toolCalls: content === 'intermediate' ? [{ name: 'read', id: 'tool1', arguments: {} }] : [] }
      } }
      const session = new ReplySession(home, sessionId, state, [{ role: 'user', content: 'test' }], provider,
        new SessionTools(tools, home), bus, store)
      await session.turn()
      assert.deepEqual(invalidations, ['turn'])
      const cards = (await Array.fromAsync(store.readSessionLog(session.physicalSessionId))).filter(row => row.role === 'assistant')
      assert.deepEqual(cards.map(card => card.content), ['intermediate', 'superseded', 'answer'])
      assert.equal(typeof cards[2].timestamp, 'string')
      expected = [...prior.slice(-99), cards[2].timestamp as string]
      assert.deepEqual(state.finalReplyTimes, expected)
      await session.turn('failed')
      await session.turn('cancelled')
      await session.turn()
      assert.deepEqual(replyFlags, [true, undefined, undefined, undefined], 'Only the accepted answer signals a final reply')
      assert.deepEqual(state.finalReplyTimes, expected)
    } finally { stop(); bus.stopAll(); store.close?.() }
    const reopened = new Store(dir)
    await reopened.init()
    try { assert.deepEqual((await reopened.getState(sessionId))?.finalReplyTimes, expected) }
    finally { reopened.close?.() }
  }))
}
