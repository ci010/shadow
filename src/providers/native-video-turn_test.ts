import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ChatMessage } from './provider.ts'
import type { NativeMedia } from './native-media.ts'
import { NativeVideoTurn, maxVideoContinuations } from './native-video-turn.ts'

const source = (): NativeMedia => ({ kind: 'video', device: 'main', async read() { throw new Error('unexpected decoder') } })
const message = (): ChatMessage => ({ role: 'user', name: 'runtime-context', content: [
  { type: 'text', text: `<event type="runtime-context-native-video" source="runtime-context" event-id="${crypto.randomUUID()}" />` },
] })
const pair = (call_id: string, mib: number) => [
  { type: 'video_read_call', call_id, video_id: 'video_1' },
  { type: 'video_read_call_output', call_id, output: 'x'.repeat(mib * 1024 * 1024) },
]
function replay(turn: NativeVideoTurn, history: ChatMessage[]) {
  const input: any[] = []
  for (const event of history) {
    turn.replay(event, input, 'before')
    turn.replay(event, input, 'after')
  }
  return input
}

test('cache evicts whole exchanges, not references or individual outputs; capacity never recycles IDs within a turn', () => {
  using turn = new NativeVideoTurn()
  const first = source(), second = source()
  const history = [message()]
  turn.checkScope('original', history)
  turn.bindReceipt(history[0], turn.admit([first]))
  turn.begin(history)
  turn.retain(pair('old', 7))
  const retained = turn.bytes
  history.push(message(), message())
  turn.bindReceipt(history[1])
  turn.checkScope('original', history)
  turn.bindReceipt(history[2], turn.admit([second]))
  turn.begin(history)
  turn.retain(pair('new', 7))
  history.push(message())
  turn.bindReceipt(history[3])
  assert.equal(turn.bytes, retained)
  const items = replay(turn, [message(), ...structuredClone(history)])
  assert.deepEqual(items.map(i => i.type), ['message', 'message', 'video_read_call', 'video_read_call_output'])
  assert.deepEqual(items.slice(0, 2).map(i => i.content.at(-1).video_id), ['video_1', 'video_2'])
  assert.deepEqual(items.slice(2).map(i => i.call_id), ['new', 'new'])
  assert.match(turn.drain(), /"batch":1,"payload":"evicted"/)
  turn.begin(history)
  turn.retain(pair('oversized', 13))
  assert.equal(turn.bytes, retained)
  assert.match(turn.drain(), /"batch":4,"payload":"not cached"/)
  assert.equal(turn.admit(Array.from({ length: 8 }, source)).at(-1), 'video_10')
  assert.throws(() => turn.id(first), /not bound/)
  assert.equal(turn.bytes, 0)
  assert.deepEqual(replay(turn, history), [])
})

test('scope and history replacement drop all bindings, without renewing video continuation allowance', () => {
  using turn = new NativeVideoTurn()
  const video = source()
  const history = [message()]
  turn.checkScope('folder A', history)
  turn.begin(history)
  turn.bindReceipt(history[0], turn.admit([video]))
  turn.retain(pair('private', 1))
  assert.equal(JSON.stringify(turn), '{}')
  turn.takeRound()
  turn.checkScope('folder A', [message()])
  assert.equal(turn.active, false)
  assert.equal(turn.bytes, 0)
  turn.begin(history)
  turn.bindReceipt(history[0], turn.admit([source()]))
  turn.checkScope('folder B', history)
  assert.deepEqual(turn.sources, [])
  assert.deepEqual(replay(turn, history), [])
  for (let i = 1; i < maxVideoContinuations; i++) turn.takeRound()
  assert.throws(() => turn.takeRound(), /continuation limit/)
  assert.throws(() => turn.admit([video]), /new turn/)
  assert.doesNotMatch(turn.drain(), /private|xxxxx/)
})
