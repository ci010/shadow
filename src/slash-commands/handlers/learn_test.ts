import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLearnCommand } from './learn.ts'
import { CommandDispatcher, type SlashCommandContext } from '../index.ts'
import { fakeSessions } from '../../agent/learning/test-fixtures.ts'
import { withTempWorkspace } from '../../testing/workspace.ts'

const ctx: SlashCommandContext = {
  sessionId: 'web:fixture',
  msg: {
    channel: 'web', chatId: 'fixture', senderId: 'fixture', messageId: 'fixture',
    content: '/learn reflector', timestamp: '2026-09-16T04:00:00Z',
  },
  admin: true,
  llm: { model: 'fixture', contextWindow: 4096, temperature: 0 },
}

test('learning command describes usage and rejects unknown names without triggering', async () => {
  const { sessions } = fakeSessions('.', [])
  const command = createLearnCommand(sessions, async () => assert.fail('must not trigger'))
  assert.equal(command.name, 'learn')
  assert.equal(command.adminOnly, true)
  assert.match(command.description, /learn recover for bounded correction queue help/)
  assert.match(await command.execute(ctx, '  '), /^Usage: \/learn <dreaming\|encapsulator\|soul-reflector\|discord-reflector>/)
  assert.match(await command.execute(ctx, 'help'), /isolated Discord reflection only/)
  assert.match(await command.execute(ctx, ' Unknown '), /Unknown pipeline "unknown"/)
  assert.match(await command.execute(ctx, ' REFLECTOR '), /retired/)
})

test('learning command normalizes names and adapts trigger outcomes', async () => {
  const { sessions, started } = fakeSessions('.', [])
  const calls: string[] = []
  const results: unknown[] = [false, 'accepted-session', true, undefined]
  const command = createLearnCommand(sessions, async pipeline => {
    calls.push(pipeline)
    return results.shift()
  })
  assert.equal(await command.execute(ctx, ' DREAMING '), 'No new activity for dreaming.')
  assert.equal(await command.execute(ctx, ' Encapsulator '), 'Triggered dreaming. Session: accepted-session')
  assert.equal(await command.execute(ctx, ' SOUL-REFLECTOR '), 'Triggered soul-reflector.')
  assert.equal(await command.execute(ctx, 'dreaming'), 'Triggered dreaming.')
  assert.deepEqual(calls, ['encapsulator', 'encapsulator', 'soulReflector', 'encapsulator'])
  assert.equal(started.length, 0)
})

test('learning command cannot bypass the durable learning service', async () => {
  await withTempWorkspace(async workspace => {
    const { sessions } = fakeSessions(workspace, [
      { sessionId: 'web:fixture', segmentIndex: 0, total: 3 },
    ])
    const command = createLearnCommand(sessions)
    for (const pipeline of ['dreaming', 'encapsulator', 'soul-reflector', 'discord-reflector']) {
      await assert.rejects(command.execute(ctx, pipeline), /unavailable/)
    }
  })
})

test('learning command reports rejected triggers instead of success', async () => {
  await withTempWorkspace(async (workspace) => {
    const { sessions } = fakeSessions(workspace, [
      { sessionId: 'web:fixture', segmentIndex: 0, total: 3 },
    ])
    const injected = createLearnCommand(sessions, async () => { throw new Error('Learning stopped') })
    await assert.rejects(injected.execute(ctx, 'dreaming'), /Learning stopped/)
  })
})


test('admin recovery command validates JSON, queues without manual trigger and exposes retained status', async () => {
  const { sessions } = fakeSessions('.', [])
  const queued: unknown[] = []
  const request = { batchId: '6838ed78-7d5c-4fec-887b-bf3b29b6dea3', target: 'existing-lesson', revision: 'a'.repeat(64), correction: 'Correct obsolete requirement', evidence: ['v:memory/topics/fixture.md'], changed: 'Patch support deployed' }
  const command = createLearnCommand(sessions, async () => assert.fail('queue must not trigger'), value => { queued.push(value) }, id => ({ id, state: 'pending', admitted: false }))
  assert.equal(command.adminOnly, true)
  assert.match(await command.execute(ctx, 'recover'), /Example:.*revision/)
  await assert.rejects(command.execute(ctx, 'recover {}'))
  await assert.rejects(command.execute(ctx, 'recover not-json'))
  assert.match(await command.execute(ctx, `recover ${JSON.stringify(request)}`), /not executed/)
  assert.deepEqual(queued, [request])
  assert.match(await command.execute(ctx, `recover-status ${request.batchId}`), /pending/)
})

test('only explicit admin Discord retry can reach the scoped callback, never the private pipeline', async () => {
  const { sessions } = fakeSessions('.', [])
  const dispatcher = new CommandDispatcher()
  let retries = 0
  dispatcher.register(createLearnCommand(sessions, async () => assert.fail('no private scan'), undefined, undefined, async () => {
    retries++
    if (retries === 1) return false
    if (retries === 2) return 'scoped-session'
    throw new Error('Discord recovery denied')
  }))
  const raw = '/learn discord-reflector'
  assert.match((await dispatcher.dispatch(raw, { ...ctx, admin: false }))!, /Permission denied/)
  assert.match((await dispatcher.dispatch('/learn reflector', ctx))!, /retired/)
  assert.match((await dispatcher.dispatch(`${raw} extra`, ctx))!, /Unknown pipeline/)
  assert.equal(retries, 0)
  assert.equal(await dispatcher.dispatch(raw, ctx), 'No new activity for discord-reflector.')
  assert.equal(await dispatcher.dispatch('/learn DISCORD-REFLECTOR', ctx), 'Triggered discord-reflector. Session: scoped-session')
  await assert.rejects(dispatcher.dispatch(raw, ctx), /Discord recovery denied/)
  assert.equal(retries, 3)
})

test('feedback is an exact interactive private Web owner command, not a learning trigger', async () => {
  const { sessions, started, records } = fakeSessions('.', [{ sessionId: ctx.sessionId, segmentIndex: 0, total: 0 }])
  Object.assign(sessions, { projectId: 'a' })
  const id = 'd'.repeat(64)
  const content = `/learn feedback ${id} helpful`
  const msg = { ...ctx.msg, senderId: 'web-user', admin: true, platformMessageId: ctx.msg.messageId, content }
  const dispatcher = new CommandDispatcher()
  const calls: string[] = []
  dispatcher.register(createLearnCommand(sessions, async () => assert.fail(), undefined, undefined, undefined,
    (source, change, rating) => {
      assert.equal(source.msg, msg)
      assert.equal(change, id)
      calls.push(rating)
      return 'saved'
    }))
  assert.match((await dispatcher.dispatch('/learn help', ctx))!, /learn feedback/)
  for (const patch of [{ isGroup: true }, { channel: 'discord' }, { senderId: 'bot' }, { admin: false },
    { chatId: 'another' }, { retry: true }, { silent: true }, { delivery: 'queue' as const },
    { eventMeta: {} }, { channelAdmissionId: 'external' }, { content: '/learn dreaming' }, { platformMessageId: undefined }]) {
    assert.match((await dispatcher.dispatch(content, { ...ctx, msg: { ...msg, ...patch } }))!, /unavailable/)
  }
  for (const command of ['/learn feedback', `${content} private-comment`, content.replace(id, 'short'), content.replace('helpful', 'other')]) {
    const output = await dispatcher.dispatch(command, { ...ctx, msg: { ...msg, content: command } })
    assert.match(output!, /^Usage:/)
    assert.doesNotMatch(output!, /private-comment/)
  }
  assert.match(await createLearnCommand(sessions).execute({ ...ctx, msg }, content.slice(7)), /unavailable/)
  assert.equal(await dispatcher.dispatch(content, { ...ctx, msg }), 'saved')
  records.get(ctx.sessionId)!.projectId = 'b'
  assert.match((await dispatcher.dispatch(content, { ...ctx, msg }))!, /unavailable/)
  assert.deepEqual(calls, ['helpful'])
  assert.equal(started.length, 0)
})
