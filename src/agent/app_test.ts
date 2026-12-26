import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Hono } from 'hono'
import { Bus } from '../bus/bus.ts'
import { WebChannel } from '../channels/web.ts'
import { CommandDispatcher } from '../slash-commands/index.ts'
import { createLearnCommand } from '../slash-commands/handlers/learn.ts'
import { fakeSessions } from './learning/test-fixtures.ts'
import { AgentApp, type AgentOptions } from './app.ts'

test('Web send → AgentApp: only direct feedback reaches the command, queued feedback never reaches the model', async t => {
  const bus = new Bus()
  const { sessions } = fakeSessions('.', [{ sessionId: 'web:fixture', segmentIndex: 0, total: 0 }])
  const noop = () => {}
  const delivered: unknown[] = []
  Object.assign(sessions, {
    projectId: 'a', start: noop, stop: noop, acquireFolderAccess: () => noop, assertFolderAccess: noop,
    authorizeConversationInput: noop, prepareCommandSession: noop, recordCommandResult: noop,
    deliver(sessionId: string, input: { id: string; policy: string; content: string }) {
      delivered.push([input.policy, input.content])
      return { status: 'accepted', sessionId, inputId: input.id }
    },
  })
  const commandDispatcher = new CommandDispatcher()
  const ratings: unknown[] = []
  commandDispatcher.register(createLearnCommand(sessions, async () => assert.fail(), undefined, undefined, undefined,
    ({ msg }, id, rating) => {
      ratings.push([msg.messageId, msg.platformMessageId, id, rating])
      return 'Saved'
    }))
  const catalog = { load: noop, startWatching: noop, stopWatching: noop }
  const agent = new AgentApp({ bus, sessions, commandDispatcher, agentTypes: catalog, skills: catalog,
    mcpManager: { ensureLoaded: noop, stop: noop }, getLlmRuntimeConfig: () => ({ model: 'fixture' }),
  } as unknown as AgentOptions)
  const channel = new WebChannel(bus, { authorize: () => true })
  channel.setReceiver(message => agent.receiveChannelMessage(message))
  const app = new Hono()
  t.after(async () => { await channel.stop(); await agent.shutdown(); bus.stopAll() })
  await agent.start()
  await channel.start(app)
  const send = async (content: string, delivery?: 'queue') => {
    const response = await app.request('/api/chat/send', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId: 'fixture', content, delivery }),
    })
    assert.equal(response.status, 200)
    return response.json()
  }
  const change = 'a'.repeat(64)
  const command = `/learn feedback ${change} helpful`
  const direct = await send(command)
  assert.equal(direct.commandReceipt.output, 'Saved')
  const queued = await send(command, 'queue')
  assert.equal(queued.commandReceipt.failed, true)
  assert.match(queued.commandReceipt.output, /cannot be queued/)
  assert.deepEqual(ratings, [[direct.requestId, direct.requestId, change, 'helpful']])
  assert.deepEqual(delivered, [])
  assert.equal((await send('/probe', 'queue')).commandReceipt, undefined)
  assert.deepEqual(delivered, [['queue', '/probe']])
})
