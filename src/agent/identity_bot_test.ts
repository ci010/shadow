import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { IdentityManager } from './identity.ts'
import { BotInstanceStore } from '../channels/bot-store.ts'
import { createTempWorkspace } from '../testing/workspace.ts'

test('identity keeps default legacy profiles and confirmations, but never assigns legacy challenges to a new bot', async t => {
  const workspace = await createTempWorkspace()
  t.after(() => rm(workspace, { recursive: true, force: true }))
  await mkdir(join(workspace, 'memory', 'identities'), { recursive: true })
  const old = {
    version: 2, accounts: { 'discord:alice': 'Alice', 'qq:bob': 'Bob' },
    accountChats: { 'qq:bob': 'room' }, pendingLinks: {
      LEGACY: { requesterAccount: 'discord:alice', targetAccount: 'qq:bob',
        createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() },
    },
  }
  await writeFile(join(workspace, 'memory', 'identities', 'index.json'), JSON.stringify(old))
  const foreign = new IdentityManager(workspace, 'new-org')
  await assert.rejects(foreign.confirmLink('qq', 'bob', 'LEGACY',
    { projectId: 'new-org', botInstanceId: 'bot', platform: 'qq', conversationId: 'room' }), /Legacy confirmation/)
  const identity = new IdentityManager(workspace, 'default')
  const bots = new BotInstanceStore({ projectId: 'default', path: join(workspace, 'bots.v1.json') })
  const requester = { projectId: 'default', botInstanceId: bots.create('discord', 'Discord', { enabled: false }).id, platform: 'discord', conversationId: 'room' }
  const target = { ...requester, botInstanceId: bots.create('qq', 'QQ', { enabled: false }).id, platform: 'qq' }
  const forged = { ...requester, botInstanceId: 'legacy-discord', legacySessionId: true }
  assert.match((await identity.lookupByAccount('discord', 'alice', forged)).personContext, /No profile found/)
  await assert.rejects(identity.createLinkChallenge('discord', 'alice', 'qq', 'bob', { requesterAddress: forged }), /Target bot address is unavailable/)
  assert.equal((await identity.observeInboundAccount('discord', 'alice', 'room', 'New Alice', requester))?.profileName, 'New Alice')
  assert.equal((await identity.observeInboundAccount('qq', 'bob', 'room', 'New Bob', target))?.profileName, 'New Bob')
  const profile = (await identity.lookupByAccount('discord', 'alice')).personContext
  assert.match(profile, /Profile path: .*Alice\.md/)
  assert.doesNotMatch(profile, /System found user profile/)
  assert.match(profile, /memory continuity/)
  assert.match(profile, /stable personal preferences here with source\/context/)
  assert.match(profile, /distinguish explicit statements from observations/)
  assert.match(profile, /Project practices and Work constraints do not belong in a personal profile/)
  await assert.rejects(identity.confirmLink('qq', 'bob', 'LEGACY', target), /Legacy confirmation/)
  await assert.rejects(identity.confirmLink('qq', 'bob', 'LEGACY', { ...target, botInstanceId: 'legacy-qq', legacySessionId: true }), /Legacy confirmation/)
  assert.equal((await identity.confirmLink('qq', 'bob', 'LEGACY')).profileName, 'Alice')
  assert.match((await identity.lookupByAccount('qq', 'bob', target)).personContext, /\/New Bob\.md/)
  const challenge = await identity.createLinkChallenge('discord', 'alice', 'qq', 'bob', { requesterAddress: requester })
  assert.deepEqual(challenge.targetAddress, target)
  await assert.rejects(identity.confirmLink('qq', 'bob', challenge.code, { ...target, botInstanceId: 'other' }), /target bot and conversation/)
  assert.equal((await identity.confirmLink('qq', 'bob', challenge.code, target)).profileName, 'New Alice')
  assert.match((await identity.lookupByAccount('qq', 'bob')).personContext, /\/Alice\.md/)

  const legacy = new IdentityManager(join(workspace, 'unscoped'))
  await legacy.assignProfile('discord', 'alice', 'Alice', 'origin')
  await legacy.assignProfile('qq', 'bob', 'Bob', 'room')
  const unscoped = await legacy.createLinkChallenge('discord', 'alice', 'qq', 'bob')
  assert.equal(unscoped.targetChatId, 'room')
  assert.equal(unscoped.targetAddress, undefined)
  await legacy.confirmLink('qq', 'bob', unscoped.code)
})

test('identity serializes concurrent observations and isolates same sender/display name across bot instances', async t => {
  const workspace = await createTempWorkspace()
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const identity = new IdentityManager(workspace, 'org')
  const addresses = ['a', 'b', 'c'].map(botInstanceId =>
    ({ projectId: 'org', botInstanceId, platform: 'qq', conversationId: 'same' }))
  const assigned = await Promise.all(addresses.map(address =>
    identity.observeInboundAccount('qq', 'same-sender', 'same', 'Same Name', address)))
  assert.equal(new Set(assigned.map(result => result?.profileName)).size, 3)
  const reloaded = new IdentityManager(workspace, 'org')
  await assert.rejects(reloaded.lookupByAccount('qq', 'same-sender'), /Source bot address is unavailable/)
  for (const address of addresses) {
    const challenge = await reloaded.createLinkChallenge('qq', 'same-sender', 'qq', 'same-sender',
      { requesterAddress: addresses[0], targetBotInstanceId: address.botInstanceId })
    assert.deepEqual(challenge.targetAddress, address)
  }
  await assert.rejects(reloaded.observeInboundAccount('discord', 'sender', 'same', undefined, addresses[0]), /platform address mismatch/)
  await assert.rejects(reloaded.observeInboundAccount('qq', 'sender', 'other', undefined, addresses[0]), /chat address mismatch/)
  await assert.rejects(new IdentityManager(workspace, 'foreign').lookupByAccount('qq', 'sender'), /project mismatch/)
})

test('identity rejects malformed persisted addresses without overwriting identity history', async t => {
  const workspace = await createTempWorkspace()
  t.after(() => rm(workspace, { recursive: true, force: true }))
  await mkdir(join(workspace, 'memory', 'identities'), { recursive: true })
  const path = join(workspace, 'memory', 'identities', 'index.json')
  const content = JSON.stringify({ accounts: { 'qq:sender': 'Keep' }, accountAddresses: { key: { projectId: 'org' } } })
  await writeFile(path, content)
  await assert.rejects(new IdentityManager(workspace, 'org').lookupByAccount('qq', 'sender'))
  assert.equal(await readFile(path, 'utf8'), content)
})

test('profile guidance distinguishes personal defaults from a continuing role in this chat', async t => {
  const workspace = await createTempWorkspace()
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const identity = new IdentityManager(workspace, 'fixture')
  await identity.assignProfile('web','owner','Owner')
  const profile = (await identity.lookupByAccount('web','owner')).personContext
  assert.match(profile, /Profile path: v:memory\/identities\//)
  assert.match(profile, /Duration is not scope/)
  assert.match(profile, /across independent conversations/)
  assert.match(profile, /this chat or its lead agent stay in this conversation/)
})
