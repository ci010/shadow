import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { effectScope, ref } from 'vue'
import { useStreamReveal } from './stream-reveal.ts'

function setup(t: TestContext, initial = '', raf = true) {
  const scope = effectScope()
  const text = ref(initial)
  const id = ref('a')
  const motion = Object.assign(new EventTarget(), { matches: false })
  const doc = Object.assign(new EventTarget(), { hidden: false })
  const pending = new Map<number, FrameRequestCallback>()
  let now = 0
  let serial = 0
  const globals = {
    document: doc,
    window: { matchMedia: () => motion },
    performance: { now: () => now },
    requestAnimationFrame: raf ? (callback: FrameRequestCallback) => {
      pending.set(++serial, callback)
      return serial
    } : undefined,
    cancelAnimationFrame: (handle: number) => pending.delete(handle),
  }
  // Stop while the mock cancellation API is still installed.
  t.after(() => scope.stop())
  for (const [key, value] of Object.entries(globals)) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, key, prior)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  const shown = scope.run(() => useStreamReveal(() => text.value, () => id.value))!
  function step(ms: number) {
    now += ms
    const callbacks = [...pending.values()]
    pending.clear()
    for (const callback of callbacks) callback(now)
  }
  return { shown, text, id, step, motion, doc, pending, scope }
}

test('first content is immediate; Chinese advances by elapsed time and catches up within the original deadline', t => {
  const { shown, text, step, pending } = setup(t)
  text.value = '开头'
  assert.equal(shown.value, '开头')
  text.value += '一二三四五六'
  step(20)
  assert.equal(shown.value, '开头一')
  text.value += '七八九十'
  text.value += '甲乙'
  assert.equal(pending.size, 1)
  step(40)
  assert.equal(shown.value, '开头一二三四五六')
  step(60)
  assert.equal(shown.value, text.value)
  assert.equal(pending.size, 0)
})

test('finishes ordinary English words and never reveals partial emoji clusters', t => {
  const { shown, text, step } = setup(t, '>')
  text.value += 'hello world'
  step(16)
  assert.equal(shown.value, '>hello')
  step(104)
  const pieces = ['👨‍👩‍👧‍👦', '🇨🇳', '👩🏽‍💻', 'e\u0301', '好']
  const prefix = shown.value
  const valid = pieces.map((_, i) => prefix + pieces.slice(0, i + 1).join(''))
  text.value += pieces.join('')
  step(5)
  assert.equal(shown.value, valid[0])
  for (let i = 1; i < 24; i++) {
    step(5)
    assert.ok(valid.includes(shown.value))
  }
  assert.equal(shown.value, text.value)
})

test('large identifiers progress without segmenting the full buffer', t => {
  const { text, shown, step } = setup(t, 'a')
  const segment = t.mock.method(Intl.Segmenter.prototype, 'segment')
  text.value += 'x'.repeat(120_000)
  step(60)
  assert.equal(shown.value.length, 60_001)
  assert.ok(segment.mock.calls.every(call => call.arguments[0].length <= 192))
  step(80)
  assert.equal(shown.value, text.value)
})

test('identity and corrections (even in the pending suffix) snap and cancel frames', t => {
  const { text, shown, id, pending } = setup(t, 'start')
  text.value += 'abcdef'
  id.value = 'b'
  assert.equal(shown.value, text.value)
  assert.equal(pending.size, 0)
  text.value += '123'
  text.value = 'startabcdef124'
  assert.equal(shown.value, text.value)
  assert.equal(pending.size, 0)
  text.value = ''
  text.value = 'fresh'
  assert.equal(shown.value, 'fresh')
})

test('motion preference and background transitions drain immediately; disposal removes callbacks', t => {
  const { text, shown, motion, doc, pending, scope } = setup(t, 'seed')
  for (const [source, event] of [[motion, 'change'], [doc, 'visibilitychange']] as const) {
    text.value += 'abc'
    assert.equal(pending.size, 1)
    motion.matches = source === motion
    doc.hidden = source === doc
    source.dispatchEvent(new Event(event))
    assert.equal(pending.size, 0)
    assert.equal(shown.value, text.value)
    text.value += 'def'
    assert.equal(shown.value, text.value)
    motion.matches = doc.hidden = false
  }
  const last = shown.value
  text.value += 'pending'
  scope.stop()
  assert.equal(pending.size, 0)
  motion.matches = doc.hidden = true
  motion.dispatchEvent(new Event('change'))
  doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(shown.value, last)
})

test('no animation frames means no buffering', t => {
  const { text, shown } = setup(t, 'seed', false)
  text.value += 'append'
  assert.equal(shown.value, text.value)
})
