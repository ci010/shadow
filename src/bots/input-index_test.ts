import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { InputRouter } from '../input/router.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { BotDeployments } from './deployments.ts'
import { DirectoryBots } from './runtime.ts'
import { botFiles } from './sdk-test-fixture.ts'
import { BotDefinitionSchema } from './sdk.ts'

function fixture(workspace: string) {
  const store = new BotDeployments({ directory: join(workspace, 'deployments'), projectId: 'p', runGit: async () => { throw Error('No git') } })
  const deploy = async (id: string, bindings: unknown[]) => {
    const files = botFiles('', { bindings })
    files['BOT.md'] = files['BOT.md']!.replace('id: demo', `id: ${id}`)
    return store.deploy({ id, source: { folderId: 'fixture', directory: id }, ...store.freeze(files), expectedRevision: store.read(id)?.deployment.revision })
  }
  return { store, deploy, directory: new DirectoryBots(store) }
}

const route = { source: { type: 'qq', id: 'connection' }, kind: 'message', topic: 'group:one' }
const qq = (conversationId: string) => ({ platform: 'qq', botInstanceId: 'connection', conversationId, tools: [] })

test('hot lookup keeps strict enumeration but reuses projections, not Workflow state or returned objects', async () => {
  await withTempWorkspace(async workspace => {
    const { store, deploy, directory } = fixture(workspace)
    await deploy('demo', [qq(route.topic)])
    const read = store.read.bind(store)
    let reads = 0
    store.read = id => { reads++; return read(id) }
    let enabled = false
    directory.setExecutionPolicy(() => ({ enabled, generation: String(enabled) }))
    assert.deepEqual(directory.inputCandidates(route), [])
    assert.equal(reads, 1, 'cold index construction reads and hashes each package once')
    enabled = true
    const [hit] = directory.inputCandidates(route)
    assert.equal(reads, 2, 'hot lookup still verifies integrity once')
    assert.ok(hit)
    hit.source.id = hit.target.id = hit.topic = 'edited'
    assert.deepEqual(directory.inputCandidates(route), [{ ...route, target: { kind: 'bot', id: 'demo' } }])
    enabled = false
    assert.deepEqual(directory.inputCandidates(route), [])
    assert.equal(reads, 4)
    writeFileSync(join(store.runtimeDirectory('demo'), 'BOT.md'), 'changed')
    assert.throws(() => directory.inputCandidates(route), /integrity/)
  })
})

test('rebuilds for changed deployments, isolates invalid packages and rejects a raced activation before publishing', async () => {
  await withTempWorkspace(async workspace => {
    const { store, deploy, directory } = fixture(workspace)
    await deploy('demo', [qq(route.topic)])
    assert.equal(directory.inputCandidates(route).length, 1)
    await deploy('demo', [qq('group:two')])
    assert.deepEqual(directory.inputCandidates(route), [])
    await deploy('broken', [{}])
    await deploy('other', [qq(route.topic)])
    const read = store.read.bind(store)
    let reads = 0
    store.read = id => {
      const value = read(id)!
      if (++reads === 1) value.deployment.generation = randomUUID()
      return value
    }
    assert.throws(() => directory.inputCandidates(route), /deployment changed/i)
    assert.deepEqual(directory.inputCandidates(route).map(l => l.target.id), ['other'])
    assert.deepEqual(directory.diagnostics().map(d => d.id), ['broken'])
    assert.equal(directory.inputListeners().length, 2)
    const before = directory['inputIndex']
    const path = join(store.runtimeDirectory('other'), '..', 'active.json')
    const slots = JSON.parse(readFileSync(path, 'utf8'))
    slots.current.generation = randomUUID()
    writeFileSync(path, JSON.stringify(slots))
    reads = 0
    store.read = id => { reads++; return read(id) }
    assert.equal(directory.inputCandidates(route).length, 1)
    assert.notEqual(directory['inputIndex'], before, 'generation alone invalidates the index')
    assert.equal(reads, 6, 'a changed activation needs a fresh snapshot after the metadata-only inventory')
  })
})

test('verified revisions reuse parsing, never share mutable definitions or skip integrity checks', async t => {
  await withTempWorkspace(async workspace => {
    const { store, deploy, directory } = fixture(workspace)
    const parse = t.mock.method(BotDefinitionSchema, 'parse')
    await deploy('demo', [qq(route.topic)])
    await deploy('other', [qq('group:other')])
    assert.equal(directory.inputCandidates(route).length, 1)
    assert.equal(parse.mock.callCount(), 2)
    const returned = directory.definition('demo')!
    returned.bindings[0]!.enabled = false
    directory.definitions().find(item => item.bot.id === 'demo')!.bot.bindings.length = 0
    assert.equal(directory.definition('demo')?.bindings[0]?.enabled, true)
    assert.equal(parse.mock.callCount(), 2, 'fresh snapshots do not reparse the same packages')
    await deploy('demo', [qq('group:new')])
    assert.deepEqual(directory.inputCandidates(route), [])
    assert.equal(parse.mock.callCount(), 3, 'only the changed package is parsed')
    assert.equal(new DirectoryBots(store).definitions().length, 2)
    assert.equal(parse.mock.callCount(), 5, 'another runtime cannot inherit the cache')
    writeFileSync(join(store.runtimeDirectory('other'), 'BOT.md'), 'changed')
    assert.throws(() => directory.definition('demo'), /integrity/)
  })
})

test('Personal lookup checks competing Service owners in the same verified inventory', async t => {
  await withTempWorkspace(async workspace => {
    const { store, deploy, directory } = fixture(workspace)
    const address = { ...qq(route.topic), platform: 'qq' as const }
    const files = botFiles('', { mode: 'personal', agent: 'general', tools: [], bindings: [address] })
    await store.deploy({ id: 'demo', source: { folderId: 'fixture', directory: 'demo' }, ...store.freeze(files) })
    const scan = t.mock.method(store, 'snapshots')
    const assignment = directory.personalInbox(address)!
    assert.equal(assignment.enabled, true)
    assert.equal(scan.mock.callCount(), 1)
    assignment.binding.enabled = false
    assert.equal(directory.personalInbox(address)?.enabled, true)
    await deploy('other', [{ ...address, enabled: false }])
    assert.throws(() => directory.personalInbox(address), /multiple BOT deployments/)
  })
})

test('only explicit Discord parents inherit; retain both same-owner overlaps and competing owners', async () => {
  await withTempWorkspace(async workspace => {
    const { deploy, directory } = fixture(workspace)
    const channel = (channelId: string, inheritThreads = false) => ({
      platform: 'discord', botInstanceId: 'connection', id: randomUUID(), botUserId: '123',
      target: { kind: 'channel', guildId: '123', channelId }, inheritThreads,
      enabled: true, trigger: 'mention', participants: { everyone: true, userIds: [], roleIds: [] }, tools: [], readDomains: [], manage: false,
    })
    await deploy('one', [channel('456', true), channel('789')])
    await deploy('two', [channel('456'), channel('789')])
    const thread = { source: { type: 'discord', id: 'connection' }, kind: 'message', topic: 'guild:123:channel:789' }
    const parent = 'guild:123:channel:456'
    assert.equal(directory.inputCandidates(thread).length, 2)
    const inherited = { ...thread, parents: [parent, parent, thread.topic] }
    assert.deepEqual(directory.inputCandidates(inherited).map(l => l.target.id).sort(), ['one', 'one', 'two'])
    assert.deepEqual(directory.inputCandidates({ ...inherited, kind: 'observation' }), [])
    assert.deepEqual(directory.inputCandidates({ ...inherited, source: route.source }), [])
    assert.deepEqual(directory.inputCandidates({ ...inherited, source: { ...thread.source, id: 'other' } }), [])

    await deploy('one', [channel('456', true)])
    let paused = false
    directory.setExecutionPolicy(id => ({ enabled: id !== 'one' || !paused, generation: String(paused) }))
    const delivered: string[] = []
    const router = new InputRouter('p', {
      listeners: query => directory.inputCandidates(query),
      deliver: async target => delivered.push(target.id),
    })
    const input = { ...thread, parents: [parent], projectId: 'p', id: 'thread-message', payload: null }
    await assert.rejects(router.route(input), /conflicting/)
    paused = true
    await router.route(input)
    paused = false
    await assert.rejects(router.route(input), /conflicting/)
    assert.deepEqual(delivered, ['two'], 'only the unambiguous exact owner may run while inheritance is paused')
  })
})
