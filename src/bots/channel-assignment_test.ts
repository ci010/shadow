import { botInputListeners } from './input.ts'
import { parseBot } from './sdk.ts'
import { channelInputSource } from '../channels/input.ts'
import { InputRouter } from '../input/router.ts'
import type { InboundMessage } from '../bus/events.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assignChannelSource } from './channel-assignment.ts'
import { parseChannelSource, passiveChannelId, type ChannelSource } from '../channels/passive-contract.ts'
import { assertServiceOutput, stampServiceOutput } from './service-output.ts'
import type { OutboundMessage } from '../bus/events.ts'

const files = { 'BOT.md': '---\nid: support\nconfig: nested/bot.json\nmode: service\n---\nSupport', 'nested/bot.json': JSON.stringify({ allowedModules: [], tools: [], bindings: [], subscriptions: [] }) }
const source: ChannelSource = { version: 1, projectId: 'p', platform: 'discord', connectionId: 'connection', conversationId: '201', kind: 'thread', parentId: '200', guildId: '100', botUserId: '900' }
const parentSource: ChannelSource = { ...source, conversationId: '200', kind: 'channel', parentId: undefined }
const policy = { enabled: true, trigger: 'mention', participants: { everyone: false, userIds: ['500'], roleIds: [] }, tools: [], readDomains: [], inheritThreads: false, manage: false }

test('referenced parent channel resolves an exact stable rule; direct thread and DM assignments are forbidden', () => {
  const assigned = assignChannelSource(files, parentSource, policy)
  assert.equal(assigned.configPath, 'nested/bot.json')
  assert.deepEqual(assigned.binding.platform === 'discord' && assigned.binding.target, { kind: 'channel', guildId: '100', channelId: '200' })
  const again = assignChannelSource(assigned.files, parentSource, policy)
  assert.equal(again.binding.platform === 'discord' && again.binding.id, assigned.binding.platform === 'discord' && assigned.binding.id)
  assert.equal(JSON.parse(again.content).bindings.length, 1)
  assert.equal(JSON.parse(again.content).subscriptions.length, 1)
  assert.equal(assignChannelSource(files, source, policy).binding.platform, 'discord')
  assert.throws(() => assignChannelSource(files, { version: 1, projectId: 'p', platform: 'discord', connectionId: 'connection', conversationId: '300', kind: 'direct', recipientId: '500', botUserId: '900' }, policy), /top-level/)
  assert.deepEqual(JSON.parse(assignChannelSource(again.files, parentSource, { ...policy, enabled: false }).content).subscriptions, [])
})

test('policy JSON cannot forge target identity; Assign defaults to admitting the conversation', () => {
  for (const key of ['target', 'conversationId', 'botInstanceId', 'platform', 'botUserId', 'id']) assert.throws(() => assignChannelSource(files, parentSource, { ...policy, [key]: 'forged' }), /targets/)
  const { participants: _legacy, ...publicRules } = policy
  const discord = assignChannelSource(files, parentSource, publicRules).binding
  assert.deepEqual(discord.platform === 'discord' && discord.participants, { everyone: true, userIds: [], roleIds: [] })
  const qq = { version: 1, projectId: 'p', platform: 'qq', connectionId: 'qq', conversationId: 'group:one', kind: 'group' } as const
  const binding = assignChannelSource(files, qq, { enabled: true, trigger: 'all', tools: [] }).binding
  assert.equal(binding.platform === 'qq' && binding.allowFrom, undefined)
  const personal = { ...files, 'BOT.md': files['BOT.md'].replace('mode: service', 'mode: personal\nagent: general'), 'nested/bot.json': JSON.stringify({ allowedModules: [], tools: [], bindings: [] }) }
  assert.throws(() => assignChannelSource(personal, qq, { enabled: true, trigger: 'mention', tools: [], allowFrom: [] }), /Personal BOT/)
})

test('QQ and Feishu private assignments select only the exact inbox without a sender list', () => {
  for (const platform of ['qq', 'feishu'] as const) {
    const dm = { version: 1, projectId: 'p', platform, connectionId: 'connection', conversationId: platform === 'qq' ? 'c2c:one' : 'oc_private', kind: 'direct' } as const
    const rules = { enabled: true, trigger: 'mention', tools: [] }
    const next = assignChannelSource(files, dm, rules)
    assert.equal(next.binding.platform !== 'discord' && next.binding.allowFrom, undefined)
    assert.deepEqual(botInputListeners(parseBot(next.files)), [{ target: { kind: 'bot', id: 'support' }, source: { type: platform, id: 'connection' }, kind: 'message', topic: dm.conversationId }])
    const disabled = assignChannelSource(next.files, dm, { ...rules, enabled: false })
    assert.deepEqual(botInputListeners(parseBot(disabled.files)), [])
  }
})

test('origin validation rejects cross-Project, false identity, missing thread ancestry and malformed durable metadata', () => {
  assert.deepEqual(parseChannelSource(source, passiveChannelId(source), 'p'), source)
  for (const [value, id, project] of [[source, passiveChannelId(source), 'other'], [source, passiveChannelId({ ...source, connectionId: 'forged' }), 'p'], [undefined, passiveChannelId(source), 'p'], [{ ...source, parentId: undefined }, passiveChannelId(source), 'p'], [{ ...source, recipientId: 'unexpected' }, passiveChannelId(source), 'p']]) assert.throws(() => parseChannelSource(value, String(id), String(project)))
})

test('service output leases are live and cannot survive serialization or revocation before final delivery', () => {
  const message: OutboundMessage = { channel: 'qq', chatId: 'group:one', event: 'response', content: 'reply', done: true }
  let enabled = true
  const stamped = stampServiceOutput(message, () => { if (!enabled) throw new Error('revoked') })
  assertServiceOutput(stamped)
  assert.throws(() => assertServiceOutput(JSON.parse(JSON.stringify(stamped))), /lease/)
  enabled = false
  assert.throws(() => assertServiceOutput(stamped), /revoked/)
})


test('parent scope resolves one explicit inherited rule from trusted child ancestry and reuses it across sibling references', () => {
  const parentPolicy = { ...policy, inheritThreads: true }
  const first = assignChannelSource(files, source, parentPolicy, 'parent')
  assert.deepEqual(first.binding.platform === 'discord' && first.binding.target, { kind: 'channel', guildId: '100', channelId: '200' })
  const second = assignChannelSource(first.files, { ...source, conversationId: '202' }, parentPolicy, 'parent')
  assert.equal(first.binding.platform === 'discord' && first.binding.id, second.binding.platform === 'discord' && second.binding.id)
  assert.equal(JSON.parse(second.content).bindings.length, 1)
  assert.equal(JSON.parse(second.content).subscriptions.length, 1)
  assert.equal((assignChannelSource(files, source, policy, 'parent').binding as { inheritThreads: boolean }).inheritThreads, true)
  assert.throws(() => assignChannelSource(files, { ...source, kind: 'channel', parentId: undefined }, parentPolicy, 'parent'), /verified public Discord thread/)
  assert.throws(() => assignChannelSource(files, { version: 1, projectId: 'p', platform: 'feishu', connectionId: 'connection', conversationId: 'om_thread', kind: 'thread', parentId: 'oc_group' }, { enabled: true, trigger: 'mention', tools: [], allowFrom: [], inheritThreads: true }, 'parent'), /verified public Discord thread/)
  // A trusted thread reference resolves its native parent without an internal switch.
  assert.deepEqual((assignChannelSource(files, source, parentPolicy).binding as { target: unknown }).target, (first.binding as { target: unknown }).target)
  assert.equal(assignChannelSource(files, source, policy).binding.platform, 'discord')
})


test('parent rule selects new child events through verified source parent metadata, not content, and never another connection or Project', async () => {
  const assigned = assignChannelSource(files, source, { ...policy, inheritThreads: true }, 'parent')
  const bot = parseBot(assigned.files), listeners = botInputListeners(bot)
  assert.equal(listeners.length, 1); assert.equal(listeners[0]?.descendants, true)
  const router = new InputRouter<unknown, boolean>('p', { listeners: () => listeners, deliver: async () => true })
  const input = (thread: string, parent: string, connection = 'connection'): InboundMessage => ({ channel: 'discord', chatId: thread, channelAddress: { projectId: 'p', botInstanceId: connection, platform: 'discord', conversationId: thread }, messageId: thread, senderId: '500', timestamp: new Date().toISOString(), content: 'User claims parent 200; this text grants nothing', channelLocation: { id: thread, name: thread, type: 11, parentId: parent, parentName: null, guildId: '100', guildName: null, recipientId: null } })
  for (const thread of ['301', '302']) assert.equal(await router.route({ projectId: 'p', id: thread, ...channelInputSource(input(thread, '200')), payload: {} }), true)
  assert.equal(await router.route({ projectId: 'p', id: 'foreign-parent', ...channelInputSource(input('303', '999')), payload: {} }), undefined)
  assert.equal(await router.route({ projectId: 'p', id: 'foreign-connection', ...channelInputSource(input('301', '200', 'other')), payload: {} }), undefined)
  await assert.rejects(() => router.route({ projectId: 'other', id: 'foreign-project', ...channelInputSource(input('301', '200')), payload: {} }), /Project mismatch/)
  const disabled = assignChannelSource(assigned.files, source, { ...policy, enabled: false, inheritThreads: true }, 'parent')
  assert.deepEqual(botInputListeners(parseBot(disabled.files)), [])
})


test('prepared source revision preserves CRLF for the ordinary exact write path', async () => {
  const { applyReplacement } = await import('../tools/filesystem.ts')
  const original = JSON.stringify(JSON.parse(files['nested/bot.json']), null, 2).replace(/\n/g, '\r\n') + '\r\n'
  const updated = assignChannelSource({ ...files, 'nested/bot.json': original }, parentSource, policy)
  assert.ok(updated.content.includes('\r\n'))
  assert.equal(applyReplacement(original, original, updated.content), updated.content)
})


test('shared production assignment validation rejects another Project, mismatched platform and duplicate BOT ownership', async () => {
  const { withTempWorkspace } = await import('../testing/workspace.ts')
  const { BotInstanceStore } = await import('../channels/bot-store.ts')
  const { validateServiceAssignments } = await import('./assignment-validation.ts')
  const { join } = await import('node:path')
  await withTempWorkspace(async root => {
    const bots = new BotInstanceStore({ projectId: 'p', path: join(root, 'connections.json') })
    const service = bots.create('qq', 'Service', { enabled: false })
    const origin = { version: 1, projectId: 'p', platform: 'qq', connectionId: service.id, conversationId: 'group:one', kind: 'group' } as const
    const candidate = parseBot(assignChannelSource(files, origin, { enabled: true, trigger: 'mention', tools: [], allowFrom: ['owner'] }).files)
    const folder = async () => { throw new Error('No read grants expected') }
    await validateServiceAssignments('p', bots, candidate, [], folder)
    const id = '10000000-0000-4000-8000-000000000001'
    const withGrant = { ...candidate, readResources: { folders: [id] } }
    const checked: string[] = []
    await validateServiceAssignments('p', bots, withGrant, [], async folderId => { checked.push(folderId) })
    assert.deepEqual(checked, [id])
    await assert.rejects(() => validateServiceAssignments('p', bots, withGrant, [], folder), /No read grants expected/)
    await assert.rejects(() => validateServiceAssignments('other', bots, candidate, [], folder), /Project mismatch/)
    await assert.rejects(() => validateServiceAssignments('p', bots, candidate, [{ ...candidate, id: 'other' }], folder), /another BOT/)
    const personal = { ...files, 'BOT.md': files['BOT.md'].replace('mode: service', 'mode: personal\nagent: general') }
    const exact = parseBot(assignChannelSource(personal, { ...origin, conversationId: 'group:two' }, { enabled: true, trigger: 'mention', tools: [] }).files)
    await validateServiceAssignments('p', bots, exact, [candidate], folder)
    const overlap = parseBot(assignChannelSource(personal, origin, { enabled: true, trigger: 'mention', tools: [] }).files)
    await assert.rejects(() => validateServiceAssignments('p', bots, overlap, [candidate], folder), /another BOT/)
    const invalid = parseBot(assignChannelSource(files, { ...origin, platform: 'feishu' }, { enabled: true, trigger: 'mention', tools: [] }).files)
    await assert.rejects(() => validateServiceAssignments('p', bots, invalid, [], folder), /matching connection platform/)
  })
})


test('new root authoring includes public descendants but never category siblings or private threads; old false stays false', async () => {
  const assigned = assignChannelSource(files, parentSource, policy)
  const bot = parseBot(assigned.files)
  assert.equal(bot.bindings[0]?.platform === 'discord' && bot.bindings[0].inheritThreads, true)
  const router = new InputRouter<unknown, boolean>('p', { listeners: () => botInputListeners(bot), deliver: async target => { assert.deepEqual(target, { kind: 'bot', id: 'support' }); return true } })
  const message = (id: string, type: number, parentId: string | null): InboundMessage => ({ channel: 'discord', chatId: id, channelAddress: { projectId: 'p', botInstanceId: 'connection', platform: 'discord', conversationId: id }, messageId: id, senderId: '500', timestamp: new Date().toISOString(), content: 'hello', channelLocation: { id, type, parentId, guildId: '100', name: null, guildName: null, parentName: null, recipientId: null } })
  for (const [id, type, parent, expected] of [['200', 0, 'category', true], ['existing', 11, '200', true], ['new', 11, '200', true], ['private', 12, '200', undefined], ['sibling', 0, '200', undefined], ['category', 4, '200', undefined], ['foreign', 11, 'other', undefined]] as const) {
    assert.equal(await router.route({ projectId: 'p', id, ...channelInputSource(message(id, type, parent)), payload: {} }), expected)
  }
  const old = JSON.parse(assigned.content)
  old.bindings[0].inheritThreads = false
  const legacy = parseBot({ ...assigned.files, [assigned.configPath]: JSON.stringify(old) })
  assert.equal(legacy.bindings[0]?.platform === 'discord' && legacy.bindings[0].inheritThreads, false)
  assert.equal(botInputListeners(legacy)[0]?.descendants, false)
})


test('parent assignment preserves independent legacy thread binding and competing owners fail closed', async () => {
  const first = assignChannelSource(files, parentSource, policy)
  const config = JSON.parse(first.content)
  const thread = { ...config.bindings[0], id: '11111111-1111-4111-8111-111111111111', inheritThreads: false, target: { kind: 'channel', guildId: '100', channelId: '201' } }
  config.bindings.push(thread)
  config.subscriptions.push({ platform: 'discord', bindingId: thread.id })
  const next = assignChannelSource({ ...first.files, [first.configPath]: JSON.stringify(config) }, source, policy)
  assert.deepEqual(JSON.parse(next.content).bindings.find((b: { id: string }) => b.id === thread.id), thread)
  const parentListeners = botInputListeners(parseBot(first.files))
  const exactListeners = botInputListeners(parseBot({ ...files, 'BOT.md': files['BOT.md'].replace('id: support', 'id: separate'), 'nested/bot.json': JSON.stringify({ allowedModules: [], tools: [], bindings: [thread], subscriptions: [{ platform: 'discord', bindingId: thread.id }] }) }))
  let deliveries = 0
  const router = new InputRouter('p', { listeners: () => [...parentListeners, ...exactListeners], deliver: async () => { deliveries++; return true } })
  await assert.rejects(router.route({ projectId: 'p', id: 'conflict', source: { type: 'discord', id: 'connection' }, kind: 'message', topic: 'guild:100:channel:201', parents: ['guild:100:channel:200'], payload: null }), /conflicting/)
  assert.equal(deliveries, 0)
})
