import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DiscordIntegration } from './integration.ts'
import type { DiscordLocation } from './integration-contract.ts'

// Exercise the real assignment selector without transport or deployment writes.
test('stream and arrival selection both honor a disabled exact thread over its enabled parent', () => {
  const parent = { id: 'root', botInstanceId: 'connection', enabled: true, inheritThreads: true, target: { kind: 'channel', guildId: 'guild', channelId: 'root' } }
  const child = { ...parent, id: 'child', enabled: false, target: { ...parent.target, channelId: 'child' } }
  let bindings = [parent, child]
  const integration = new DiscordIntegration({
    bots: { get: () => ({ enabled: true, platform: 'discord' }), accessGuard: () => () => {} },
    store: { bindings: () => bindings, snapshot: () => ({ revision: 1, bindings }), onChange: () => () => {} },
    memory: { onChange: () => () => {} },
  } as unknown as ConstructorParameters<typeof DiscordIntegration>[0])
  const location = (id: string, type = 11): DiscordLocation => ({ id, type, guildId: 'guild', parentId: 'root', name: null, guildName: null, parentName: null, recipientId: null })
  const assigned = (id: string, type = 11) => integration.snapshotInputAssignment('connection')(location(id, type)).assigned
  assert.equal(integration.streamAssigned('connection', 'root'), true)
  assert.equal(integration.streamAssigned('connection', 'child', 'root'), false)
  assert.equal(assigned('child'), false)
  assert.equal(assigned('existing'), true)
  assert.equal(assigned('new'), true)
  assert.equal(assigned('private', 12), false)
  assert.equal(assigned('sibling', 0), false)
  assert.equal(assigned('category', 4), false)
  bindings = [{ ...parent, inheritThreads: false }]
  assert.equal(assigned('new'), false)
  assert.equal(integration.streamAssigned('connection', 'new', 'root'), false)
  assert.equal(integration.streamAssigned('connection', 'root'), true)
})
