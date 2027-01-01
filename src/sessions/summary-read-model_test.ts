import test from 'node:test'
import assert from 'node:assert/strict'
import { SessionCatalog } from './session-catalog.ts'
import { sameNavigationRow, SummaryRowCache } from './summary-read-model.ts'
import { createSessionInventoryReader } from './routes.ts'
import type { SessionManager } from './session-manager.ts'
import type { SessionState } from './session-store.ts'

test('summary archive snapshot reads once, overlays live state, and invalidates archive/deletion', async () => {
  let revision = '0', reads = 0
  let archived = [{ sessionId: 'old', segmentIndex: 0 }]
  const live: Record<string, { sessionId: string; segmentIndex: number }> = { live: { sessionId: 'live', segmentIndex: 0 } }
  const catalog = new SessionCatalog('p', {
    archiveRevision: async () => revision, queryArchivedStates: async () => { reads++; return archived },
  }, () => Object.values(live))
  assert.equal((await catalog.listSummaryStates()).length, 2)
  await catalog.listSummaryStates()
  assert.equal(reads, 1, 'unchanged navigation must not reread archive pages')
  live.live.segmentIndex++
  assert.equal((await catalog.listSummaryStates())[0].segmentIndex, 1)
  assert.equal(reads, 1, 'a live row change does not reread the archive')
  archived = [...archived, live.live]; delete live.live; revision = '1'
  assert.equal((await catalog.listSummaryStates()).length, 2)
  assert.equal(reads, 2)
  archived = archived.slice(1); revision = '2'
  assert.deepEqual((await catalog.listSummaryStates()).map(s => s.sessionId), ['live'])
  assert.equal(reads, 3)
})

test('row fingerprints reuse unchanged assembly, replace one row, prune deleted identities and bound memory', () => {
  const cache = new SummaryRowCache<object>(1000)
  let assembled = 0
  const get = (id: string, version: string) => {
    let row = cache.get(id, version)
    if (!row) { assembled++; row = { id, version }; cache.set(id, version, row) }
    return row
  }
  const a = get('a', '0'), b = get('b', '0')
  assert.equal(get('a', '0'), a); assert.equal(get('b', '0'), b)
  assert.equal(assembled, 2)
  get('a', '1'); assert.equal(get('b', '0'), b); assert.equal(assembled, 3)
  cache.retain(new Set(['a'])); assert.equal(cache.get('b', '0'), undefined)
  cache.set('large', 'x'.repeat(1001), {}); assert.equal(cache.get('large', 'x'.repeat(1001)), undefined)
})

test('pull validation detaches nested navigation inputs and never serializes cache hits', () => {
  const cache = new SummaryRowCache<object>()
  const input = { config: { model: 'old' }, waiting: false }
  const row = { title: 'Row' }
  cache.set('id', input, row)
  const stringify = JSON.stringify
  try {
    JSON.stringify = (() => { throw new Error('cache hit must not serialize') }) as typeof JSON.stringify
    assert.equal(cache.get('id', { config: { model: 'old' }, waiting: false }), row)
    input.config.model = 'new'
    assert.equal(cache.get('id', input), undefined)
  } finally { JSON.stringify = stringify }
})

test('named comparison covers every emitted DTO field including both conditional spreads', async () => {
  const read = createSessionInventoryReader({
    listSummaryStates: async () => [{ sessionId: 'id', segmentIndex: 0, topic: 'A', touchedFolderIds: ['folder'], automationReplyTo: 'run' }],
    inputs: new Map(), getSessionInferenceDefaults: () => ({ model: 'model' }),
  } as unknown as SessionManager)
  const row = (await read()).sessions[0]!
  assert('touchedFolderIds' in row && 'automationReplyTo' in row)
  assert(sameNavigationRow(row, structuredClone(row)))
  for (const key of Object.keys(row)) {
    assert.equal(sameNavigationRow(row, { ...row, [key]: Symbol('changed') }), false, key)
  }
})

test('warm named inventory equals cold pulls across in-place dependencies, identity and scope changes', async () => {
  const live: SessionState = { sessionId: 'live', segmentIndex: 0, topic: 'Named', config: { model: 'local' },
    touchedFolderIds: ['one'], finalReplyTimes: ['2026-01-01'], automationReplyTo: 'run' }
  const other = { sessionId: 'other', segmentIndex: 0, topic: 'Other' }
  const states = [live, other]
  const defaults = { model: 'global' }
  let waiting = false, first: string | undefined, reads = 0, pull = 0
  const inputs = new Map()
  const manager = {
    listSummaryStates: async () => states, inputs,
    createInventoryInferenceReader: () => ++pull,
    getSessionInferenceDefaults(id: string, generation: number) {
      reads++
      if (generation !== pull) throw Error('stale settings reader')
      return id === 'live' ? defaults : null
    },
    isWaitingForCall: (id: string) => id === 'live' && waiting,
    getFirstUserMessage: async () => first,
  } as unknown as SessionManager
  const warm = createSessionInventoryReader(manager)
  const check = async () => {
    const count = reads, generation = pull
    const data = await warm(true, 'navigation')
    assert.equal(reads, count + states.length)
    assert.equal(pull, generation + 1)
    const cold = await createSessionInventoryReader(manager)(true, 'navigation')
    assert.equal(JSON.stringify(data), JSON.stringify(cold))
    return data.sessions
  }
  const initial = await check()
  const saved = JSON.stringify(initial)
  assert.equal((await check())[0], initial[0])
  for (const mutate of [
    () => { defaults.model = 'updated' }, () => { live.config!.model = 'changed' },
    () => { live.finalReplyTimes![0] = '2026-01-02' }, () => { live.touchedFolderIds!.length = 0 },
    () => { delete live.automationReplyTo }, () => { waiting = true },
    () => { waiting = false; inputs.set('live', {}) }, () => { inputs.clear() },
    () => { delete live.topic }, () => { first = 'A first message' }, () => { live.topic = 'Restored' },
  ]) {
    mutate()
    assert.equal((await check())[1], initial[1])
  }
  assert.equal(JSON.stringify(initial), saved)
  await warm(true, 'navigation', ['live'])
  assert.equal((await check())[1], initial[1], 'an explicit subset cannot evict unrequested rows')
  states.pop(); await check(); states.push(other)
  assert.notEqual((await check())[1], initial[1], 'full pulls prune removed rows')
})
