import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { Hono } from 'hono'
import { Bus } from '../bus/bus.ts'
import type { InboundMessage } from '../bus/events.ts'
import { WebChannel } from '../channels/web.ts'
import { channelMessageEnvelope } from '../channels/input.ts'
import type { BotInstanceStore } from '../channels/bot-store.ts'
import { openIdentityStore } from '../identity/store.ts'
import { TeamStore } from '../identity/team-store.ts'
import { bindTeam, runTeam, TeamReadOnly } from '../identity/team.ts'
import { createProjectScope } from '../projects/scope.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { MessageTool } from '../tools/message.ts'
import { handleSessionInput } from './input-listeners.ts'
import { channelMessageInput, inputAdmin, type SessionMessageInput } from './input.ts'
import { sessionsApiPlugin } from './routes.ts'
import { isOwnerSession } from './owner-policy.ts'
import { SessionManager, type SessionManagerDeps } from './session-manager.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'

for (const Store of [JsonlSessionStore, SqliteSessionStore]) test(`${Store.name}: Web ownership follows authenticated requests and server-side session provenance`, () => withTempWorkspace(async workspace => {
  const projectId = 'fixture'
  const scope = createProjectScope(projectId)
  const db = openIdentityStore(workspace)
  db.exec(`INSERT INTO users(user,seed,recovery,lastStep) VALUES ('alice','','',1),('bob','','',2)`)
  const team = new TeamStore(db)
  team.enable('alice')
  bindTeam(scope, team)
  const bus = new Bus()
  const store = new Store(join(workspace, 'sessions'))
  await store.init()
  const sessions = new SessionManager({
    workspace, projectId, scope, store, bus,
    agentTypes: { resolve: () => ({ name: 'fixture', description: '', prompt: '', defaultMode: 'session' }) },
  } as unknown as SessionManagerDeps)
  const app = new Hono()
  const received: InboundMessage[] = []
  const bots = { projectId } as BotInstanceStore
  const channel = new WebChannel(bus, { sessionManager: sessions, authorize: () => true,
    prepareSession: id => sessions.prepareCommandSession(id) })
  channel.setReceiver(async message => {
    const id = `web:${message.chatId}`
    const result = await handleSessionInput(id, channelMessageEnvelope(bots, message), { bots, sessions, receive: async msg => {
      sessions.authorizeConversationInput(id, channelMessageInput(msg))
      received.push(msg)
      return { status: 'accepted', sessionId: id, inputId: msg.messageId }
    } })
    assert(result !== true)
    return result
  })
  await channel.start(app)
  sessionsApiPlugin(sessions, { authorizeOwnerDecision: () => true })(app)
  const post = (path: string, body: object = {}) => app.request(`/api/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  try {
    await scope.run(async () => {
      await sessions.prepareCommandSession('web:legacy')
      await runTeam(team, 'alice', async () => {
        assert.equal((await post('chat/send', { chatId: 'a', content: 'one' })).status, 200)
        assert.equal((await post('chat/send', { chatId: 'legacy', content: 'two' })).status, 200)
        assert.equal(received[1].admin, false)
        assert.equal(isOwnerSession(sessions.getSessionState('web:legacy'), projectId), false)
        assert.equal(sessions.canSendSessionMessage('web:a', 'web:legacy'), true)
      })
      await runTeam(team, 'bob', async () => {
        const forged = { chatId: 'a', content: '/help', admin: true, senderId: 'web-user', senderName: 'alice' }
        for (const extra of [{}, { retry: true }, { delivery: 'queue', config: { model: 'other' } }]) {
          assert.equal((await post('chat/send', { ...forged, ...extra })).status, 403)
        }
        assert.equal((await post('chat/message', forged)).status, 403)
        assert.equal((await post('chat/send', { ...forged, chatId: 'legacy' })).status, 403)
        for (const path of ['ask', 'cancel', 'resume', 'work', `input-delivery/${crypto.randomUUID()}/send-now`]) {
          assert.equal((await post(`sessions/web%3Aa/${path}`)).status, 403)
        }
        assert.equal((await app.request('/api/sessions/web%3Aa/ask')).status, 200)
        assert.equal(received.length, 2)
        assert.equal((await post('chat/send', { ...forged, chatId: 'b', parentChatId: 'a', delivery: 'queue' })).status, 200)
        assert.equal(team.owner(projectId, 'web:b'), 'bob')
        const msg = received[2]
        assert.equal(msg.senderId, 'team:bob')
        assert.equal(msg.senderName, 'bob')
        assert.equal(msg.admin, false)
        assert.equal(msg.delivery, 'queue')
        await assert.rejects(sessions.deliver('web:a', channelMessageInput(received[0])), TeamReadOnly)
        await assert.rejects(sessions.resumeSession('web:a', 'recovery'), TeamReadOnly)
      })
      // No HTTP actor: delayed messages use the actual source session, not the desktop owner.
      const source = { kind: 'session' as const, sessionId: 'web:b' }
      const event = { kind: 'event' as const, source: 'system', eventId: 'event', type: 'notice' }
      const origin = { sessionId: 'web:b', inputId: 'origin', source }
      const input: SessionMessageInput = { id: 'id', kind: 'message', timestamp: new Date().toISOString(), policy: 'silent', content: 'hello', source }
      for (const provenance of [source, { ...event, origin }, { ...event, coalesced: { count: 1, eventIds: ['event'], origins: [origin] } }]) {
        await assert.rejects(sessions.deliver('web:a', { ...input, source: provenance }), TeamReadOnly)
      }
      sessions.authorizeConversationInput('web:b', { ...input, source: event })
      assert.equal(inputAdmin('web:b', { ...input, source: event }, sessions.getSessionState('web:b')!), false)
      assert.equal(sessions.canSendSessionMessage('web:b', 'web:a'), false)
      for (const mode of ['task', 'call'] as const) {
        const child = `virtual:${mode}`
        await sessions.buildSession(child, undefined, { mode, parentSessionId: 'web:b' })
        assert.equal(team.owner(projectId, child), 'bob')
        sessions.authorizeConversationInput(child, input)
        assert.equal(sessions.canSendSessionMessage(child, 'web:a'), false)
      }
      assert.equal(team.isMember(projectId, 'web:legacy'), false)
      assert.equal(inputAdmin('web:legacy', { ...input, source: event }, sessions.getSessionState('web:legacy')!), true)
      const tool = new MessageTool(bus, () => true, () => undefined, () => [], async () => assert.fail('delivery must not run'))
      for (const delivery of ['queue', 'silent', 'next-step']) {
        await assert.rejects(tool.execute({ sessionId: 'web:a', content: 'hello', delivery }, { projectId, sessionId: 'web:b', signal: new AbortController().signal } as ExecutionContext), TeamReadOnly)
      }
    })
  } finally {
    await channel.stop()
    store.close?.()
    db.close()
    scope.close()
  }
}))
