import assert from 'node:assert/strict'
import test from 'node:test'
import { InitiativeStore } from '../initiatives/store.ts'
import { organizerPatch, organizerRecord, organizerSource } from '../testing/work-organization.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { projectFocusSnapshotSchema, type ProjectFocusSnapshot } from './focus-contract.ts'
import { WorkOrganizer, type OrganizationTopic } from './work-organizer.ts'

const DAY = 86_400_000, now = Date.UTC(2026, 11, 20)
const sid = (i: number) => `web:chat-${i}`
const key = (i: number) => `session:${sid(i)}`
const ctx = { projectId: 'fixture', sessionId: 'organizer:run', physicalSessionId: 'segment', signal: new AbortController().signal } as ExecutionContext
const topic = (i: number, age: number): OrganizationTopic => ({ key: key(i), sequence: 1, title: `Topic ${i}`, definition: 'Goal',
  changedAt: new Date(now - age * DAY).toISOString(), observation: { sessionId: sid(i) } })
const node = (id: string) => ({ id, title: id, purpose: 'Display' })
function patch(i: number, revision: number) {
  const patch = organizerPatch(i, revision)
  patch.groups[0]!.topicKeys = [key(i)]
  patch.hierarchy = [{ ...node('top'), groupIds: [patch.groups[0]!.id] }]
  return patch
}
const initial = Array.from({ length: 200 }, (_, i) => topic(i, 250 - i))
function fixture() {
  const groups = initial.map((_, i) => patch(i, 0).groups[0]!)
  groups[0]!.topicKeys.push(key(1))
  groups[0]!.cards[0]!.sources.push(groups[1]!.cards[0]!.sources[0]!)
  groups[2]!.cards[0]!.state = 'in_progress'
  groups[4]!.topicKeys.push(key(5))
  groups[4]!.cards.push(groups[5]!.cards[0]!)
  const kept = groups.filter((_, i) => i !== 1 && i !== 5)
  return projectFocusSnapshotSchema.parse({ origin: 'model_interpretation', inferredAt: new Date(now).toISOString(), inputCount: 200, omittedCount: 0,
    sources: initial.map(({ key, sequence }) => ({ key, sequence })), evidence: initial.slice(0, 7).map((_, i) => organizerSource(i)),
    result: { groups: kept.map((g, i) => i > 4 ? { ...g, cards: [] } : g), hierarchy: [
      { ...node('top'), groupIndexes: kept.map((_, i) => i).filter(i => i !== 3 && i !== 4) },
      { ...node('branch'), parentId: 'top', groupIndexes: [] },
      { ...node('mixed'), parentId: 'branch', groupIndexes: [3] },
      { ...node('single'), parentId: 'branch', groupIndexes: [4] },
    ] } })
}
function deps(topics: OrganizationTopic[]) {
  const times = new Map(topics.map(t => [t.observation!.sessionId, t.changedAt]))
  return { projectId: 'fixture', now: () => now, busy: (id: string) => id === sid(3), activity: () => '', changed() {},
    lastHumanAt: (id: string) => times.get(id), evidence: async (id: string) => ({ sources: [organizerSource(Number(id.slice(9)))], partial: false }) }
}

test('full cache: atomic out-of-order partial rotation, SQLite reopen and shared hierarchy preservation', async () => withTempWorkspace(async home => {
  let victimVersion = 1
  const options = { sessionTopicSequence: (id: string) => id === sid(4) ? victimVersion : 1 }
  let store = new InitiativeStore(home, options)
  const topics = [...initial, topic(200, 1), topic(201, 2), ...Array.from({ length: 127 }, (_, i) => topic(i + 202, 31))]
  const config = deps(topics)
  let organizer = new WorkOrganizer(store, config)
  try {
    const seed = fixture()
    store.saveProjectFocus(seed)
    assert(organizer.hasDelta(topics))
    assert.deepEqual(organizer.lastPreflight(), { candidates: 329, unchanged: 200, atCapacity: 127, eligible: 2, rotations: 2, busy: 0, cooling: 0, hierarchyPending: false })
    const task = organizer.begin(ctx.sessionId, 'delta', ctx.signal, topics)
    assert.deepEqual(JSON.parse(task).manifest.map((r: OrganizationTopic) => r.key), [key(200), key(201)])
    await organizer.initialContext(task)
    const second = patch(201, 0)
    victimVersion = 2
    await assert.rejects(organizer.patch(second, ctx), /Topics changed/)
    victimVersion = 1
    const lastHumanAt = config.lastHumanAt
    config.lastHumanAt = id => id === sid(4) ? topic(4, 0).changedAt : lastHumanAt(id)
    await assert.rejects(organizer.patch(second, ctx), /Reserved conversation changed/)
    config.lastHumanAt = lastHumanAt
    await assert.rejects(organizer.patch({ ...second, hierarchy: [{ ...second.hierarchy[0]!, title: 'Overwrite' }] }, ctx), /unrelated hierarchy/)
    assert.deepEqual(store.projectFocus(), seed)
    await organizer.patch(second, ctx)
    assert.equal(JSON.parse(await organizer.patch(second, ctx)).idempotent, true)
    await assert.rejects(organizer.finish({ pruneTopicKeys: [key(201)] }, ctx), /Pruning/)
    organizer.end()
    store.close(); store = new InitiativeStore(home, options)
    const saved = store.projectFocus()!
    assert.equal(saved.organization?.status, 'partial')
    assert.equal(saved.sources.length, 200)
    assert.deepEqual(saved.sources.filter(s => !seed.sources.some(old => old.key === s.key)).map(s => s.key), [key(201)])
    assert(!saved.sources.some(s => s.key === key(4)))
    assert.deepEqual(saved.result.groups.slice(0, 3), seed.result.groups.slice(0, 3))
    assert.deepEqual(saved.result.groups[3], { ...seed.result.groups[3], topicKeys: [key(5)], cards: seed.result.groups[3]!.cards!.slice(1) })
    assert.deepEqual(saved.result.hierarchy!.slice(1), seed.result.hierarchy!.slice(1))
    assert(!saved.evidence!.some(s => s.sessionId === sid(4)))
    organizer = new WorkOrganizer(store, config)
    assert(!organizer.hasDelta(topics), 'partial failure cooldown and no cold refill')
    config.now = () => now + 60_000
    assert(organizer.hasDelta(topics))
    await organizer.initialContext(organizer.begin(ctx.sessionId, 'delta', ctx.signal, topics))
    await organizer.patch(patch(200, 1), ctx)
    await organizer.finish({}, ctx); organizer.end()
    assert(!organizer.hasDelta(topics))
    assert.deepEqual(store.projectFocus()!.result.hierarchy!.map(n => n.id), ['top', 'branch', 'single'])
  } finally { organizer.end(); store.close() }
}))

function memoryStore(seed: ProjectFocusSnapshot) {
  let value = seed
  return { projectFocus: () => value, workRecords: () => [], workObservations: () => [],
    saveProjectFocus(snapshot: ProjectFocusSnapshot, _keys?: readonly string[], revision?: number) {
      assert.equal(revision, value.revision ?? 0)
      value = snapshot
    } }
}

test('strict recency and host evidence: neither stale, tied, near-tied nor autonomous candidates churn the cache', async () => {
  const store = memoryStore(fixture())
  const topics = [...initial.map((_, i) => topic(i, 10)), topic(200, 10), topic(201, 9.5), topic(202, 30), topic(203, 1)]
  const config = deps(topics)
  const organizer = new WorkOrganizer(store, config)
  config.busy = id => id === sid(203)
  assert(!organizer.hasDelta(topics))
  const lastHumanAt = config.lastHumanAt
  config.busy = () => false
  config.lastHumanAt = id => id === sid(203) ? undefined : lastHumanAt(id)
  assert(!organizer.hasDelta(topics))
  config.lastHumanAt = lastHumanAt
  config.evidence = async () => ({ sources: [], partial: true })
  assert(organizer.hasDelta(topics))
  const task = organizer.begin(ctx.sessionId, 'full', ctx.signal, topics)
  assert(!JSON.parse(task).manifest.some((r: OrganizationTopic) => r.key === key(3)), 'reserved source not writable by full manifest')
  await organizer.initialContext(task)
  const empty = patch(203, 0)
  empty.groups[0]!.cards = []
  await assert.rejects(organizer.patch(empty, ctx), /requires human evidence/)
  organizer.end()
  assert.equal(store.projectFocus().revision, undefined)
})

test('more than a full generation of arrivals, with periodic full runs, converges without backfill or loss of protected members', async () => {
  const store = memoryStore(fixture())
  const topics = [...initial]
  for (let i = 200; i < 404; i += 3) {
    topics.push(topic(i, 200-i), topic(i+1, 199-i), topic(i+2, 198-i))
    const config = { ...deps(topics), now: () => now + (i - 198) * DAY }
    const organizer = new WorkOrganizer(store, config)
    assert(organizer.hasDelta(topics))
    assert.equal(organizer.lastPreflight()?.rotations, 3)
    const mode = i % 7 === 0 ? 'full' : 'delta'
    const task = organizer.begin(ctx.sessionId, mode, ctx.signal, topics)
    await organizer.initialContext(task)
    const revision = store.projectFocus().revision ?? 0
    const batch = [i, i+1, i+2].map(id => patch(id, revision).groups[0]!)
    await organizer.patch({ patchId: `batch-${i}`, expectedRevision: revision, groups: batch, hierarchy: [{ ...node('top'), groupIds: batch.map(g => g.id) }] }, ctx)
    await organizer.finish({ partial: mode === 'full' }, ctx); organizer.end()
    const snapshot = store.projectFocus()
    assert.equal(snapshot.sources.length, 200)
    for (const id of [0, 1, 2, 3, i, i+1, i+2]) assert(snapshot.sources.some(s => s.key === key(id)))
    assert(!new WorkOrganizer(store, config).hasDelta(topics), 'stable across restarts')
  }
  assert.deepEqual(store.projectFocus().result.hierarchy!.map(n => n.id), ['top'])
})

test('a stale full run cannot rebase, prune or overwrite the winning delta status and cooldown', async () => {
  const store = memoryStore(fixture())
  const topics = [...initial, topic(200, 1), topic(201, 2)]
  const full = new WorkOrganizer(store, deps(topics)), delta = new WorkOrganizer(store, deps(topics))
  await full.initialContext(full.begin(ctx.sessionId, 'full', ctx.signal, topics))
  await delta.initialContext(delta.begin(ctx.sessionId, 'delta', ctx.signal, topics))
  await delta.patch(patch(200, 0), ctx); delta.end()
  const winner = store.projectFocus()
  await assert.rejects(full.patch(patch(201, 1), ctx), /revision changed/)
  await assert.rejects(full.finish({ partial: true }, ctx), /revision changed/)
  const lost = full.end()
  assert.equal(lost?.status, 'partial')
  assert.equal(lost?.mode, 'full')
  assert.equal(lost?.coveredCount, 0)
  assert.equal(lost?.patches, 0)
  assert.equal(full.end(), undefined)
  assert.equal(full.status()?.mode, 'delta')
  assert.equal(full.status()?.coveredCount, 1)
  assert.equal(store.projectFocus(), winner)
  assert.equal(winner.organizerAdmission?.failures[0]?.key, key(201))
})

test('no rotation when only Work, busy/shared/active, recent and unverifiable legacy entries remain', () => {
  const seed = fixture(), work = organizerRecord(4)
  const source = seed.sources[4]!
  source.key = work.key
  seed.result.groups[3]!.topicKeys[0] = work.key
  const store = { ...memoryStore(projectFocusSnapshotSchema.parse(seed)), workRecords: () => [work] }
  const topics = [...initial.slice(0, 4), topic(5, 2), topic(6, 7), topic(200, 0)]
  const organizer = new WorkOrganizer(store, deps(topics))
  assert(!organizer.hasDelta(topics))
  assert.equal(organizer.lastPreflight()?.atCapacity, 1)
  assert.equal(organizer.lastPreflight()?.rotations, undefined)
  assert(organizer.hasDelta([...topics, { ...topic(7, 40), sequence: 2 }]), 'a changed incumbent remains writable')
  assert.equal(organizer.lastPreflight()?.eligible, 1)
  assert.equal(organizer.lastPreflight()?.atCapacity, 1)
})

test('linked Work uses real human time and converts a former standalone slot without consuming a cold reservation', async () => withTempWorkspace(async home => {
  const store = new InitiativeStore(home, { sessionTopicSequence: () => 1 })
  const linked = new Map<string, string>()
  const times = [topic(6, 2), topic(201, 1), topic(202, 40), topic(203, 0)]
  const config = { ...deps([...initial, ...times]), sessionForWork: (key: string) => linked.get(key) }
  const organizer = new WorkOrganizer(store, config)
  try {
    const seed = fixture()
    store.saveProjectFocus(seed)
    for (const i of [6, 201, 202, 203]) {
      const work = organizerRecord(i)
      work.changedAt = topic(i, i === 202 ? 0 : 100).changedAt
      store.saveWork(work, 0, 'fixture', 'created')
      if (i !== 203) linked.set(work.key, sid(i))
    }
    const topics = initial.filter(t => t.key !== key(6))
    assert(organizer.hasDelta(topics))
    assert.equal(organizer.lastPreflight()?.rotations, 2)
    assert.equal(organizer.lastPreflight()?.atCapacity, 2, 'stale human time and unverified links cannot promote a Work')
    const task = organizer.begin(ctx.sessionId, 'delta', ctx.signal, topics)
    assert.deepEqual(JSON.parse(task).manifest.map((r: OrganizationTopic) => r.key), [organizerRecord(201).key, organizerRecord(6).key])
    await organizer.initialContext(task)
    const workPatch = (i: number, revision: number) => {
      const value = patch(i, revision)
      value.groups[0]!.id = `work-group-${i}`
      value.groups[0]!.cards[0]!.id = `work-card-${i}`
      value.groups[0]!.topicKeys = [organizerRecord(i).key]
      value.hierarchy[0]!.groupIds = [value.groups[0]!.id]
      return value
    }
    await organizer.patch(workPatch(6, 0), ctx)
    const converted = store.projectFocus()!
    assert.equal(converted.sources.length, 200)
    assert(!converted.sources.some(s => s.key === key(6)))
    assert(converted.sources.some(s => s.key === organizerRecord(6).key))
    assert(converted.sources.some(s => s.key === key(4)))
    await organizer.patch(workPatch(201, 1), ctx)
    await organizer.finish({}, ctx)
    const receipt = organizer.end()
    assert.equal(receipt?.coveredCount, 2)
    assert.equal(receipt?.status, 'completed')
    assert(!store.projectFocus()!.sources.some(s => s.key === key(4)))
    assert(!organizer.hasDelta(topics))
  } finally { organizer.end(); store.close() }
}))

test('a stale linked Work bid cannot drop an incumbent, even when a caller provides an outdated association', async () => withTempWorkspace(async home => {
  const store = new InitiativeStore(home, { sessionTopicSequence: () => 1 })
  const work = organizerRecord(210)
  const config = { ...deps([...initial, topic(211, 1)]), sessionForWork: () => sid(211) }
  const organizer = new WorkOrganizer(store, config)
  try {
    const seed = fixture()
    store.saveProjectFocus(seed)
    store.saveWork(work, 0, 'fixture', 'created')
    await organizer.initialContext(organizer.begin(ctx.sessionId, 'delta', ctx.signal, initial))
    const bid = patch(211, 0)
    bid.groups[0]!.topicKeys = [work.key]
    await assert.rejects(organizer.patch(bid, ctx), /Linked conversation changed/)
    assert.deepEqual(store.projectFocus(), seed)
    const outcome = organizer.end()
    assert.equal(outcome?.patches, 0)
    assert.equal(outcome?.status, 'partial')
  } finally { organizer.end(); store.close() }
}))


test('legacy full cache stays quiet and ordinary rotations validate live semantic sequences', async () => withTempWorkspace(async home => {
  const store = new InitiativeStore(home, { sessionTopicSequence: () => 1 })
  const topics = initial.map(t => ({ ...t, legacySequence: 2 }))
  const incoming = topic(200, 1)
  const config = deps([...topics, incoming])
  const organizer = new WorkOrganizer(store, config)
  try {
    const seed = fixture()
    for (const s of seed.sources) s.sequence = 2
    store.saveProjectFocus(seed, [])
    assert.equal(organizer.hasDelta(topics), false)
    assert.equal(organizer.lastPreflight()?.unchanged, 200)
    assert.deepEqual(store.projectFocus(), seed)
    const request = organizer.begin(ctx.sessionId, 'delta', ctx.signal, [...topics, incoming])
    assert.deepEqual(JSON.parse(request).manifest.map((r: OrganizationTopic) => r.key), [incoming.key])
    await organizer.initialContext(request)
    await organizer.patch(patch(200, 0), ctx)
    assert(store.projectFocus()?.sources.some(s => s.key === incoming.key && s.sequence === 1))
  } finally { organizer.end(); store.close() }
}))
