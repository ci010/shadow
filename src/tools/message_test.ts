import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Bus } from '../bus/bus.ts'
import { channelSessionId, type OutboundMessage } from '../bus/events.ts'
import type { ExecutionContext } from './context.ts'
import type { DeliveryReceipt, SessionInput } from '../sessions/input.ts'
import { EventService } from '../events/service.ts'
import { EventSubscribeTool } from './event-subscribe.ts'
import { MessageTool } from './message.ts'
import { SessionTools, Tools } from './registry.ts'
import { join } from 'node:path'
import { mkdir, symlink, truncate, writeFile } from 'node:fs/promises'
import { ManagedChildWorkdirs } from '../execution/managed-child-workdirs.ts'
import { LocalExecutor } from '../execution/local-executor.ts'
import { ProcessManager } from '../execution/processes/manager.ts'
import { ProjectExecutor } from '../projects/executor.ts'
import { folderFixture } from '../folders/test-fixtures.ts'
import { sendInboxMessage } from './message-inbox.ts'
import { ReadTool } from './read.ts'

function context(): ExecutionContext {
  return {
    sessionId: 'web:source', physicalSessionId: 'source.0',
    channel: 'discord', chatId: 'reply-address', senderId: 'fixture',
    messageId: 'causal-input', senderName: 'Agent',
    signal: new AbortController().signal,
    tools: new SessionTools(new Tools('.'), '.'),
  }

}

test('peer work messages validate references and distinguish admission from ownership transfer', async () => {
  const bus = new Bus()
  const inputs: SessionInput[] = []
  const checks: [string, string | undefined][] = []
  const tool = new MessageTool(bus, () => true, () => undefined, () => [], async (sessionId, input) => {
    inputs.push(input)
    return { status: 'accepted', sessionId, inputId: input.id }
  }, () => true, (initiativeId, itemId) => {
    if (initiativeId !== 'work:f901fba3-4a09-5d9e-98bb-16ab12dea65e' || itemId !== 'work:b46a3755-f79b-5e59-a315-d99314d402e7') throw new Error('Work reference belongs to another Project or Work')
    checks.push([initiativeId, itemId])
  })
  const receipt = await tool.execute({
    sessionId: 'web:target', content: 'Please review this boundary.', intent: 'handoff', workRoot: 'work:f901fba3-4a09-5d9e-98bb-16ab12dea65e', itemId: 'work:b46a3755-f79b-5e59-a315-d99314d402e7',
  }, context())
  assert.deepEqual(checks, [['work:f901fba3-4a09-5d9e-98bb-16ab12dea65e', 'work:b46a3755-f79b-5e59-a315-d99314d402e7']])
  assert(inputs[0].source.kind === 'session')
  assert.deepEqual(inputs[0].source.coordination, { intent: 'handoff', initiativeId: 'work:f901fba3-4a09-5d9e-98bb-16ab12dea65e', itemId: 'work:b46a3755-f79b-5e59-a315-d99314d402e7' })
  assert.equal(inputs[0].source.sessionId, 'web:source')
  assert.match(receipt, /admission only.*ownership is unchanged/)
  await assert.rejects(tool.execute({ sessionId: 'web:target', content: 'bad', itemId: 'work:b46a3755-f79b-5e59-a315-d99314d402e7' }, context()), /requires workRoot/)
  await assert.rejects(tool.execute({ sessionId: 'web:target', content: 'bad', intent: 'assign' }, context()))
  await assert.rejects(tool.execute({ sessionId: 'web:target', content: 'bad', workRoot: 'work:5e546683-5364-53e9-b8ae-d5d5402b9671', itemId: 'work:b46a3755-f79b-5e59-a315-d99314d402e7' }, context()), /another Project/)
  await assert.rejects(tool.execute({ sessionId: 'web:target', content: 'bad', initiativeId: 'work:f901fba3-4a09-5d9e-98bb-16ab12dea65e' }, context()), /Unsupported context selector/)
  await assert.rejects(tool.execute({ sessionId: 'web:target', content: 'bad', workRoot: 'old-slug' }, context()), /canonical Work key/)
  assert.equal('initiativeId' in tool.parameters.properties!, false)
  assert.equal(inputs.length, 1)
})

test('message tool awaits acceptance before displaying one session-origin message', async () => {
  const bus = new Bus()
  const displayed: OutboundMessage[] = []
  bus.on('message.outbound', (message) => { displayed.push(message) })
  const accepted = Promise.withResolvers<DeliveryReceipt>()
  let delivered: SessionInput | undefined
  const tool = new MessageTool(bus, () => true, () => undefined, () => [], (sessionId, input) => {
    assert.equal(sessionId, 'web:target')
    delivered = input
    return accepted.promise
  })
  const result = tool.execute({ sessionId: 'web:target', content: 'task' }, context())
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(displayed.length, 0)
  assert(delivered?.kind === 'message')
  assert.equal(delivered.policy, 'next-step')
  assert.deepEqual(delivered.source, {
    kind: 'session', sessionId: 'web:source', inputId: 'causal-input', senderName: 'Agent',
  })
  accepted.resolve({ status: 'accepted', sessionId: 'web:target', inputId: delivered.id })
  assert.match(await result, /Message sent to web:target/)
  assert.match(await result, /delivery=next-step.*not yet applied/)
  assert.equal(displayed.length, 1)
  assert.equal(displayed[0].chatId, 'target')
  assert.equal(displayed[0].content, 'task')
  assert.equal(displayed[0].done, false)
  assert.deepEqual(displayed[0].sessionMessage, {
    role: 'user', name: 'Agent', timestamp: delivered.timestamp,
    content: [
      { type: 'text', text: '<sender id="web:source" name="Agent" source="session" />' },
      { type: 'text', text: 'task' },
    ],
  })
})

test('message projection carries the target bot address rather than the source or a platform-only address', async () => {
  const bus = new Bus()
  const displayed: OutboundMessage[] = []
  bus.on('message.outbound', message => { displayed.push(message) })
  const tool = new MessageTool(bus, () => true, () => undefined, () => [], async (sessionId, input) =>
    ({ status: 'accepted', sessionId, inputId: input.id }))
  for (const botInstanceId of ['bot-a', 'bot-b']) {
    const address = { projectId: 'org', botInstanceId, platform: 'discord', conversationId: 'same-chat' }
    await tool.execute({ sessionId: channelSessionId(address), content: 'Hello' }, { ...context(), projectId: 'org' })
    assert.deepEqual(displayed.at(-1)?.channelAddress, address)
    assert.equal(displayed.at(-1)?.channel, 'discord')
    assert.equal(displayed.at(-1)?.chatId, 'same-chat')
  }
})

test('rejected cross-session delivery never produces a sent projection', async () => {
  const bus = new Bus()
  let displays = 0
  bus.on('message.outbound', () => { displays++ })
  const tool = new MessageTool(bus, () => true, () => undefined, () => [], async () => {
    throw new Error('target unavailable')
  })
  await assert.rejects(tool.execute({ sessionId: 'web:target', content: 'task' }, context()), /target unavailable/)
  assert.equal(displays, 0)
})

test('initial ephemeral task reserves admission before a concurrent message-tool follow-up', async () => {
  const bus = new Bus()
  const accepted = Promise.withResolvers<DeliveryReceipt>()
  let available = true
  let deliveries = 0
  let firstInputId = ''
  const tool = new MessageTool(bus, () => available, () => undefined, () => [], (_sessionId, input) => {
    available = false
    deliveries++
    firstInputId = input.id
    return accepted.promise
  })
  const first = tool.execute({ sessionId: 'web:ephemeral', content: 'initial task' }, context())
  assert.match(
    await tool.execute({ sessionId: 'web:ephemeral', content: 'follow-up' }, context()),
    /ephemeral/i,
  )
  assert.equal(deliveries, 1)
  accepted.resolve({ status: 'accepted', sessionId: 'web:ephemeral', inputId: firstInputId })
  assert.match(await first, /Message sent/)
  assert.match(
    await tool.execute({ sessionId: 'web:ephemeral', content: 'later follow-up' }, context()),
    /ephemeral/i,
  )
  assert.equal(deliveries, 1)
})

test('message tool preserves silent policy and refuses self or another parent child', async () => {
  const bus = new Bus()
  const inputs: SessionInput[] = []
  const tool = new MessageTool(
    bus, () => true, (id) => id === 'web:owned' ? { id: 'web:other' } : undefined,
    () => [], async (sessionId, input) => {
      inputs.push(input)
      return { status: 'accepted', sessionId, inputId: input.id }
    },
  )
  assert.match(await tool.execute({ sessionId: 'web:source', content: 'task' }, context()), /current session/)
  assert.match(await tool.execute({ sessionId: 'web:owned', content: 'task' }, context()), /another session/)
  assert.equal(inputs.length, 0)
  const receipt = await tool.execute({ sessionId: 'web:target', content: 'record', silent: true }, context())
  assert(inputs[0].kind === 'message')
  assert.equal(inputs[0].policy, 'silent')
  assert.match(receipt, /delivery=silent/)
  assert.match(receipt, /admission only/)
})

test('routine progress defaults to archival while explicit delivery remains available', async () => {
  const inputs: SessionInput[] = []
  const tool = new MessageTool(new Bus(), () => true, () => undefined, () => [], async (sessionId, input) => {
    inputs.push(input)
    return { status: 'accepted', sessionId, inputId: input.id }
  })
  for (const intent of ['request', 'question', 'progress', 'handoff', 'acknowledgement']) {
    for (const silent of [undefined, false, true]) {
      const receipt = await tool.execute({ sessionId: 'web:target', content: 'Fixture context', intent, ...(silent === undefined ? {} : { silent }) }, context())
      const input = inputs.at(-1)!
      assert(input.kind === 'message' && input.source.kind === 'session')
      const archived = silent === true || silent === undefined && ['progress', 'acknowledgement'].includes(intent)
      assert.equal(input.policy, archived ? 'silent' : 'next-step')
      assert.equal(input.source.coordination?.intent, intent)
      assert.match(receipt, new RegExp(`delivery=${input.policy}`))
    }
  }
})

test('delivery is the only advertised scheduling control and attention never rewrites explicit delivery', async () => {
  const inputs: SessionInput[] = []
  const tool = new MessageTool(new Bus(), () => true, () => undefined, () => [], async (sessionId, input) => {
    inputs.push(input)
    return { status: 'accepted', sessionId, inputId: input.id }
  })
  assert(!('silent' in tool.parameters.properties))
  assert.deepEqual(tool.parameters.properties.delivery.enum, ['next-step', 'queue', 'silent'])
  for (const attention of [undefined, 'routine', 'correction', 'blocker', 'decision', 'milestone']) {
    for (const delivery of ['next-step', 'queue', 'silent']) {
      const args = { sessionId: 'web:target', content: 'Context', intent: 'request', attention, delivery }
      if (delivery === 'silent' && attention && attention !== 'routine') {
        await assert.rejects(tool.execute(args, context()), /cannot be silently/)
      } else {
        await tool.execute(args, context())
        const input = inputs.at(-1)!
        assert(input.kind === 'message')
        assert.equal(input.policy, delivery)
      }
    }
    await tool.execute({ sessionId: 'web:target', content: 'Legacy correction', silent: false, attention }, context())
    const input = inputs.at(-1)!
    assert(input.kind === 'message')
    assert.equal(input.policy, 'next-step')
  }
  const count = inputs.length
  for (const silent of [true, false]) {
    await assert.rejects(tool.execute({ sessionId: 'web:target', content: 'Mixed', delivery: 'next-step', silent }, context()), /do not combine/)
  }
  await assert.rejects(tool.execute({ sessionId: 'web:target', content: 'Invalid', silent: 'false' }, context()))
  assert.equal(inputs.length, count)
})

test('important reports cannot be hidden and stale work messages are archived with their basis', async () => {
  const inputs: SessionInput[] = []
  const tool = new MessageTool(new Bus(), () => true, () => undefined, () => [], async (sessionId, input) => {
    inputs.push(input)
    return { status: 'accepted', sessionId, inputId: input.id }
  }, undefined, undefined, () => false)
  await assert.rejects(tool.execute({ sessionId: 'web:target', content: 'Failure', intent: 'progress', attention: 'blocker', silent: true }, context()), /cannot be silently/)
  await tool.execute({ sessionId: 'web:target', content: 'Failure', intent: 'progress', attention: 'blocker' }, context())
  assert.equal(inputs[0].kind === 'message' && inputs[0].policy, 'next-step')
  await tool.execute({ sessionId: 'web:target', content: 'Old completion', intent: 'request' },
    { ...context(), workStamps: [{ key: 'item:old', revision: 1 }] })
  assert.equal(inputs[1].kind === 'message' && inputs[1].policy, 'silent')
  assert.match(inputs[1].kind === 'message' ? inputs[1].content : '', /obsolete work revision/)
})

test('message routes to actual parent and same-owner siblings, but never across unrelated owners', async () => {
  const bus = new Bus()
  const parents: Record<string, { id: string }> = {
    'web:source': { id: 'web:parent' }, 'web:parent': { id: 'web:grandparent' },
    'web:sibling': { id: 'web:parent' }, 'web:foreign': { id: 'web:other' },
  }
  const delivered: string[] = []
  const tool = new MessageTool(bus, () => true, id => parents[id], () => [], async (sessionId, input) => {
    delivered.push(sessionId)
    return { status: 'accepted', sessionId, inputId: input.id }
  })
  assert.match(await tool.execute({ sessionId: 'web:parent', content: 'Parent' }, context()), /Message sent/)
  assert.match(await tool.execute({ sessionId: 'web:sibling', content: 'Sibling' }, context()), /Message sent/)
  assert.match(await tool.execute({ sessionId: 'web:foreign', content: 'Foreign' }, context()), /another session/)
  assert.deepEqual(delivered, ['web:parent', 'web:sibling'])
})

test('task target admission guard blocks delivery and outbound projection', async () => {
  const bus = new Bus()
  let projections = 0
  bus.on('message.outbound', () => { projections++ })
  const tool = new MessageTool(bus, () => true, () => undefined, () => [], async () => {
    throw new Error('Should not deliver')
  }, () => false)
  assert.match(await tool.execute({ sessionId: 'web:parent', content: 'Follow-up work' }, context()), /failed send does not stop it/)
  assert.equal(projections, 0)
})

test('team targeting applies before message admission and directed event changes', async () => {
  const bus = new Bus()
  const deny = (source: string, target: string) => {
    assert.equal(source, 'web:source')
    assert.equal(target, 'web:peer')
    return false
  }
  const deliver = async () => assert.fail('unexpected delivery')
  const message = new MessageTool(bus, () => true, () => undefined, () => [], deliver, deny)
  for (const delivery of ['queue', 'silent', 'next-step']) {
    assert.match(await message.execute({ sessionId: 'web:peer', content: 'hello', delivery }, context()), /direct manager/)
  }
  const events = new EventSubscribeTool(new EventService('.', bus, deliver), deny)
  for (const action of ['emit', 'subscribe', 'register_source']) {
    await assert.rejects(events.execute({ action, event: 'custom', target_session: 'web:peer' }, context()), /direct manager/)
  }
})

test('event tool awaits directed acceptance and preserves session causality', async () => {
  let observed: SessionInput | undefined
  const gate = Promise.withResolvers<void>()
  const events = new EventService('.', new Bus(), async (sessionId, input) => {
    assert.equal(sessionId, 'web:source')
    observed = input
    await gate.promise
    return { status: 'accepted', sessionId, inputId: input.id }
  })
  const tool = new EventSubscribeTool(events)
  let returned = false
  const result = tool.execute({
    action: 'emit', event: 'custom-result', content: 'result',
    meta_json: JSON.stringify({ urgency: 'steering' }),
  }, context()).then((value) => { returned = true; return value })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(returned, false)
  assert(observed?.kind === 'message' && observed.source.kind === 'event')
  assert.equal(observed.policy, 'queue')
  assert.equal(observed.source.origin?.sessionId, 'web:source')
  assert.equal(observed.source.origin?.inputId, 'causal-input')
  gate.resolve()
  assert.match(await result, /Emitted event custom-result/)

  const failing = new EventSubscribeTool(new EventService('.', new Bus(), async () => {
    throw new Error('Event target unavailable')
  }))
  await assert.rejects(
    failing.execute({ action: 'emit', event: 'custom-result', content: 'result' }, context()),
    /Event target unavailable/,
  )
})

const inboxTarget = 'shadow:192.168.1.8:8080'
function inboxOwner(cwd?: string): ExecutionContext {
  const base = new Tools('.')
  base.register(new ReadTool('.'))
  const tools = new SessionTools(base, '.')
  tools.setExecutionScope('session', [])
  return { ...context(), tools, cwd, projectId: 'test-project', channel: 'web', inputSource: 'user', admin: true }
}

test('message requires exactly one address and refuses untrusted, replayed or mixed inbox sends', async () => {
  const tool = new MessageTool(new Bus(), () => true, () => undefined, () => [], async () => assert.fail('unexpected session delivery'))
  const args = { target: inboxTarget, content: 'hi' }
  assert.deepEqual(tool.parameters.required, ['content'])
  assert(tool.parameters.properties.target)
  assert(tool.getChatTextDisplay(args).includes(inboxTarget))
  await assert.rejects(tool.execute({ content: 'hi' }, inboxOwner()), /exactly one/)
  await assert.rejects(tool.execute({ ...args, sessionId: 'web:other' }, inboxOwner()), /exactly one/)
  for (const extra of [{ delivery: 'silent' }, { workRoot: 'x' }, { files: [] }, { content: 1 }, { target: null }]) {
    await assert.rejects(tool.execute({ ...args, ...extra }, inboxOwner()), /only target and content/)
  }
  const denied: Partial<ExecutionContext>[] = [
    { sessionId: 'virtual:child' }, { channel: 'discord' }, { isGroup: true }, { admin: false }, { inputSource: 'event' },
    { inputSource: 'session' }, { scriptInvocation: true }, { javascriptInvocation: true }, { projectId: undefined },
  ]
  for (const patch of denied) await assert.rejects(tool.execute(args, { ...inboxOwner(), ...patch }), /owner Web/)
  await assert.rejects(tool.execute(args, { ...inboxOwner(), recoveringToolCall: true }), /not replayed/)
  await assert.rejects(tool.execute({ target: 'shadow:192.168.1.8', content: 'hi' }, inboxOwner()))
})

function inboxFixture(ctx: ExecutionContext) {
  const deliveries: unknown[][] = []
  const transport: NonNullable<Parameters<typeof sendInboxMessage>[3]> = {
    assertInboxTarget(target) { assert.equal(target, inboxTarget) },
    async sendInbox(...args) {
      deliveries.push(args)
      return { delivered: true, threadId: 'thread', messageId: 'message' }
    },
  }
  const send = (content: string) => sendInboxMessage({ target: inboxTarget, content }, ctx, () => {}, transport)
  return { deliveries, send }
}

test('inbox preserves parsed text, literal examples, and workspace file bytes without exposing paths', async t => {
  const { workspace } = await folderFixture(t)
  const ctx = inboxOwner(workspace)
  const { send, deliveries } = inboxFixture(ctx)
  const data = Buffer.alloc(65540, 0xff)
  await mkdir(join(workspace, 'nested'))
  await writeFile(join(workspace, 'nested', 'a b.png'), data)
  const content = '`MEDIA:example`\r\nMEDIA:"nested/a b.png"\r\nMiddle\nMEDIA:nested/a b.png\nEnd'
  assert.deepEqual(JSON.parse(await send(content)), { delivered: true, threadId: 'thread', messageId: 'message' })
  assert.deepEqual(deliveries, [[inboxTarget, JSON.stringify([ctx.projectId, ctx.sessionId]), [
    { type: 'text', text: '`MEDIA:example`' }, { type: 'file', name: 'a b.png', data },
    { type: 'text', text: 'Middle' }, { type: 'file', name: 'a b.png', data }, { type: 'text', text: 'End' },
  ], ctx.signal]])
})

test('inbox rejects escaping paths, blocked reads, LayerFS and oversize messages without partial delivery', async t => {
  const { workspace, folders } = await folderFixture(t)
  const ctx = inboxOwner(workspace)
  const { deliveries, send } = inboxFixture(ctx)
  for (const path of ['../escape', 'https://example.com', 'v:uploads/file', '.tmp/file', '/absolute', 'C:\\file', 'dir/../file']) {
    await assert.rejects(send(`MEDIA:${path}`), /workspace-relative/)
  }
  await symlink(folders, join(workspace, 'alias'), 'junction')
  await writeFile(join(folders, 'outside'), 'outside')
  await assert.rejects(send('MEDIA:alias/outside'), /denied/)
  await assert.rejects(send('人'.repeat(22000)), /64 KiB/)
  await assert.rejects(send(Array.from({ length: 17 }, (_, i) => `MEDIA:${i}`).join('\n')), /16 attachments/)
  await writeFile(join(workspace, 'one'), '1')
  await writeFile(join(workspace, 'big'), '')
  await truncate(join(workspace, 'big'), 16 * 1024 * 1024)
  await assert.rejects(send('MEDIA:one\nMEDIA:big'), /16 MiB/)
  ctx.tools.setExecutionPolicy(() => 'Path blocked')
  await assert.rejects(send('MEDIA:one'), /Path blocked/)
  ctx.layerfsWorkdir = { workspace: 'layerfs:demo' }
  await assert.rejects(send('MEDIA:one'), /No fallback/)
  assert.equal(deliveries.length, 0)
})

test('inbox uses the selected Child executor and never reads same-named Main files on denial', async t => {
  const { root, workspace, folders } = await folderFixture(t)
  const ctx = inboxOwner(workspace)
  const managed = new ManagedChildWorkdirs(join(root, 'managed'), 'child', [{ workdirId: 'registered', rootPath: folders }])
  await managed.init()
  const local = new LocalExecutor(new ProcessManager(), 'child', managed.operationHandlers, (request, signal) => managed.assertCanExecute(request, signal))
  const executor = new ProjectExecutor('test-project', local, request => assert.equal(request.operation, 'filesystem.copy.read'))
  ctx.remoteWorkdir = { nodeId: 'child', workdirId: 'registered', executor }
  ctx.folderId = 'f'
  ctx.resolveToolTarget = async () => ({ remoteWorkdir: ctx.remoteWorkdir, fileChangeTarget: { nodeId: 'child', workdirId: 'registered' } })
  const { send, deliveries } = inboxFixture(ctx)
  await writeFile(join(workspace, 'file'), 'Main')
  await assert.rejects(send('MEDIA:file'))
  await writeFile(join(folders, 'file'), 'Child')
  await send('MEDIA:file')
  assert.deepEqual(deliveries[0]?.[2], [{ type: 'file', name: 'file', data: Buffer.from('Child') }])
  ctx.resolveToolTarget = async () => { throw new Error('Grant revoked') }
  await assert.rejects(send('MEDIA:file'), /Grant revoked/)
  assert.equal(deliveries.length, 1)
})
