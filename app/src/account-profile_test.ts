import assert from 'node:assert/strict'
import test from 'node:test'
import { effectScope } from 'vue'
import { useAccountDevices } from './account-devices.ts'
import { canConfigureUnownedChannel, canWriteSession, discoverTeam, displayNameFor, memberLabel, refreshTeamState, team, teamMode, userStorage } from './team.ts'

const profile = { displayName: 'admin', completed: false }
const owner = { user: 'admin', projects: [], initialUser: 'admin', profile, displayNames: { lee: '小李' },
  portalUsers: ['alice', 'bob'], legacyChildren: [{ id: '1', label: 'Desk', node: 'desk', user: 'admin' }] }

test('only the original desktop principal imports old preferences, once, without overwriting personal values', async t => {
  const previous = globalThis.fetch
  t.after(() => { globalThis.fetch = previous; Reflect.deleteProperty(globalThis, 'localStorage') })
  const draft = 'shadow:composer:v1:["base","p","web:a"]'
  const old = new Map([['theme', 'dark'], ['shadow.locale', 'zh-CN'], [draft, 'message'], [draft + ':activity', 'time'],
    ['shadow:notification-sounds:v1', 'sounds'], ['shadow.live-timeouts', 'timeouts'], ['shadow:task-notifications:v1', 'true'],
    ['shadow:projects-sidebar:base', 'width'], ['shadow:bot-sidebar:["base","p"]', 'bots'], ['shadow:otio-description:1:["base"]', 'note'],
    ['shadow:attention:v1:base', 'pins'], ['shadow.reply-reads.v1:["p","web:a"]', 'reads']])
  const values = new Map(old)
  values.set('unrelated', 'private')
  values.set('shadow.team:admin:theme', 'light')
  Object.assign(globalThis, { localStorage: {
    get length() { return values.size }, key: (i: number) => [...values.keys()][i],
    getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  } })
  const base = 'https://desktop.invalid'
  globalThis.fetch = async () => new Response(null, { status: 404 })
  await discoverTeam(base, 'child')
  assert.equal(teamMode, false)
  globalThis.fetch = async () => Response.json({ ...owner, desktop: 'child', legacyOwner: false })
  await discoverTeam(base, 'child')
  assert.equal(userStorage().getItem(draft), null)
  assert.deepEqual(team.portalUsers, [])
  assert.deepEqual(team.legacyChildren, [])
  globalThis.fetch = async () => Response.json({ ...owner, desktop: 'main', legacyOwner: true })
  await discoverTeam(base, 'main')
  assert.deepEqual(team.legacyChildren, owner.legacyChildren)
  for (const [key, value] of old) assert.equal(userStorage().getItem(key), key === 'theme' ? 'light' : value)
  assert.equal(userStorage().getItem('unrelated'), null)
  userStorage().removeItem(draft)
  await discoverTeam(base, 'main')
  assert.equal(userStorage().getItem(draft), null)
  assert.equal(memberLabel('lee'), '小李 · lee')
  assert.equal(displayNameFor('constructor'), 'constructor')
})

test('only confirmed Main can configure unowned channels, without gaining session writes', async t => {
  const previous = globalThis.fetch
  t.after(() => { globalThis.fetch = previous })
  for (const desktop of ['child', 'main'] as const) {
    globalThis.fetch = async () => Response.json({ ...owner, desktop })
    await discoverTeam('https://desktop.invalid', desktop)
    const project = `project-${desktop}`
    assert.equal(canConfigureUnownedChannel(project, 'qq:group'), false)
    globalThis.fetch = async () => Response.json({ user: 'admin', initialUser: 'admin', owners: { 'qq:owned': 'alice', 'web:b': 'alice' }, personal: {} })
    refreshTeamState(project)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(canConfigureUnownedChannel(project, 'qq:group'), desktop === 'main')
    assert.equal(canWriteSession(project, 'qq:group'), false)
    for (const id of ['qq:owned', 'web:b', 'web:legacy', '']) assert.equal(canConfigureUnownedChannel(project, id), false)
    globalThis.fetch = async () => Response.json({})
    refreshTeamState(project)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(canConfigureUnownedChannel(project, 'qq:group'), false)
  }
})

test('profile edits use only displayName, preserve login and collapse after confirmed save', async () => {
  team.user = 'admin'
  const scope = effectScope()
  const calls: unknown[] = []
  const ui = scope.run(() => useAccountDevices(async (action, data) => {
    if (action === 'status') return { ...owner, hasRecovery: false, devices: [] }
    calls.push([action, data])
    if (data?.displayName === 'taken') throw new Error('reserved')
    return { profile: { displayName: data?.displayName, completed: true } }
  }, 'admin', '', 'https://web.invalid'))!
  await ui.load()
  assert.equal(team.profile?.completed, false)
  await ui.saveProfile()
  assert.equal(team.profile?.completed, true)
  ui.editProfile(true)
  ui.draft.value = '名'.repeat(33)
  await ui.saveProfile()
  assert.equal(calls.length, 1)
  ui.draft.value = 'taken'
  await ui.saveProfile()
  assert.equal(ui.error.value, 'profile')
  assert.equal(ui.editing.value, true)
  ui.draft.value = '  林青  '
  await Promise.all([ui.saveProfile(), ui.saveProfile()])
  assert.deepEqual(calls, ['admin', 'taken', '林青'].map(displayName => ['profile', { displayName }]))
  assert.equal(ui.editing.value, false)
  assert.equal(team.user, 'admin')
  assert.equal(memberLabel('admin'), '林青 · admin')
  scope.stop()
})

test('portal admission requires Main and explicit confirmation for exactly one pending login', async () => {
  for (const role of ['', 'child', 'main'] as const) {
    team.portalUsers = [...owner.portalUsers]
    const scope = effectScope()
    const calls: unknown[] = []
    const ui = scope.run(() => useAccountDevices(async (action, data) => {
      if (action === 'status') return { user: 'admin', hasRecovery: false, devices: [] }
      calls.push([action, data])
      return {}
    }, 'admin', role, 'https://web.invalid'))!
    await ui.load()
    ui.open({ kind: 'admit', user: 'unlisted' })
    assert.equal(ui.panel.value, undefined)
    ui.open({ kind: 'admit', user: 'alice' })
    ui.close()
    ui.open({ kind: 'admit', user: 'bob' })
    assert.equal(calls.length, 0)
    await Promise.all([ui.confirm(), ui.confirm()])
    assert.deepEqual(calls, role === 'main' ? [['admit', { user: 'bob' }]] : [])
    assert.deepEqual(team.portalUsers, role === 'main' ? ['alice'] : owner.portalUsers)
    scope.stop()
  }
})
