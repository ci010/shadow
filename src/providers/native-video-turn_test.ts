import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ChatMessage } from './provider.ts'
import type { NativeMedia } from './native-media.ts'
import { NativeVideoTurn, maxVideoContinuations } from './native-video-turn.ts'

const source = (): NativeMedia => ({ kind: 'video', device: 'main', async read() { throw new Error('unexpected decoder') } })
const message = (): ChatMessage => ({ role: 'user', content: 'video_1' })
const pair = (call_id: string, mib: number) => [
  { type: 'video_read_call', call_id, video_id: 'video_1' },
  { type: 'video_read_call_output', call_id, output: 'x'.repeat(mib * 1024 * 1024) },
]

test('live references belong only to admitted messages and survive adapter spreads, not persisted copies', () => {
  using turn = new NativeVideoTurn()
  const original = message()
  turn.admit([{ source: source(), message: original }, { source: source(), message: original }])
  const projected = turn.projectSource(original, { ...original })
  assert.deepEqual(turn.references({ ...projected }), ['video_1', 'video_2'])
  assert.deepEqual(turn.references(structuredClone(projected)), [])
  assert.deepEqual(turn.references(turn.projectSource(message(), message())), [])
  assert.deepEqual(JSON.parse(JSON.stringify(projected)), original)
  turn.release()
  assert.deepEqual(turn.references(projected), [])
})

test('cache uses complete local call groups, not array offsets, and evicts indivisible exchanges', () => {
  using turn = new NativeVideoTurn()
  const first = source()
  turn.admit([{ source: first, message: message() }])
  const a = turn.observation('a', 'metadata'), b = turn.observation('b', 'read'), c = turn.observation('c', 'read')
  turn.retain(['a', 'b'], pair('old', 7))
  const retained = turn.bytes
  assert.equal(turn.exchange([message(), { ...a }, { ...b }], 1)?.items.length, 2)
  assert.equal(turn.exchange([a], 0), undefined)
  assert.equal(turn.exchange([a, c], 0), undefined)
  assert.equal(turn.exchange([b, a], 0), undefined)
  turn.retain(['c'], pair('new', 7))
  assert.equal(turn.bytes, retained)
  assert.equal(turn.exchange([a, b], 0), undefined)
  assert.equal(turn.exchange([c], 0)?.items.length, 2)
  turn.retain(['d'], pair('oversized', 13))
  assert.equal(turn.bytes, retained)
  assert.equal(turn.exchange([turn.observation('d', 'read')], 0), undefined)
  const batch = Array.from({ length: 8 }, () => ({ source: source(), message: message() }))
  turn.admit(batch)
  assert.equal(turn.id(batch[7].source), 'video_9')
  assert.throws(() => turn.id(first), /not bound/)
  assert.equal(turn.bytes, 0)
})

test('scope and history replacement drop all bindings without renewing video continuation allowance', () => {
  using turn = new NativeVideoTurn()
  const video = source()
  const history = [message()]
  turn.checkScope('folder A', history)
  turn.admit([{ source: video, message: history[0] }])
  turn.retain(['a'], pair('private', 1))
  assert.equal(JSON.stringify(turn), '{}')
  turn.takeRound()
  turn.checkScope('folder A', [message()])
  assert.equal(turn.active, false)
  assert.equal(turn.bytes, 0)
  turn.admit([{ source: source(), message: history[0] }])
  turn.checkScope('folder B', history)
  assert.deepEqual(turn.sources, [])
  for (let i = 1; i < maxVideoContinuations; i++) turn.takeRound()
  assert.throws(() => turn.takeRound(), /continuation limit/)
  assert.throws(() => turn.admit([{ source: video, message: history[0] }]), /new turn/)
})
