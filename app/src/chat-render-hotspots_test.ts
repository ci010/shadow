import { createResourceStores } from './stores/app.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { computed, createRenderer, defineComponent, h, nextTick, onUpdated, ref } from 'vue'
import { createCommitBottomScroll, firstSessionIndex, withCallActivity } from './chat-render-hotspots.ts'
import { useMessageClock } from './message-clock.ts'

test('session index preserves first duplicate and tracks replacement, mutation and ID changes', () => {
  const sessions = ref([{ sessionId: 'a', label: 'first' }, { sessionId: 'a', label: 'second' }])
  const index = computed(() => firstSessionIndex(sessions.value))
  assert.equal(index.value.get('a')?.label, 'first')
  sessions.value[0]!.label = 'renamed'
  assert.equal(index.value.get('a')?.label, 'renamed')
  sessions.value[0]!.sessionId = 'b'
  assert.equal(index.value.get('a')?.label, 'second')
  sessions.value.unshift({ sessionId: 'a', label: 'inserted' })
  assert.equal(index.value.get('a')?.label, 'inserted')
  sessions.value = [{ sessionId: 'c', label: 'replacement' }]
  assert.equal(index.value.get('a'), undefined)
  assert.equal(index.value.get('c')?.label, 'replacement')
})

test('repeated indexed event lookups do not revisit session proxy fields', () => {
  let idReads = 0
  const sessions = Array.from({ length: 1000 }, (_, i) => ({
    get sessionId() { idReads++; return `session-${i}` },
  }))
  const index = firstSessionIndex(sessions)
  const buildReads = idReads
  for (let event = 0; event < 500; event++) assert.equal(index.get('session-999'), sessions[999])
  assert.equal(idReads, buildReads, '500 lookups add zero sessionId getter reads')
  assert.equal(buildReads, sessions.length, 'one ID read per session during index construction')
})

function layout() {
  let reads = 0, writes = 0, topReads = 0, top = 0, height = 100
  const element = {
    get scrollHeight() { reads++; return height },
    get scrollTop() { topReads++; return top },
    set scrollTop(value: number) { writes++; top = value },
  } as HTMLElement
  return { element, counts: () => ({ reads, writes, topReads }), resize: () => { height += 100 } }
}

test('same-commit sibling callbacks perform one height read, one scroll write and one top read', async () => {
  const follow = createCommitBottomScroll(), f = layout()
  await Promise.all([nextTick(() => follow(f.element, 1, 0, 0)), nextTick(() => follow(f.element, 1, 0, 0))])
  assert.deepEqual(f.counts(), { reads: 1, writes: 1, topReads: 1 })
  // Browser resize/image completion without a Vue commit must not reuse stale data.
  f.resize()
  assert.equal(follow(f.element, 1, 0, 0), 200)
  assert.deepEqual(f.counts(), { reads: 2, writes: 2, topReads: 2 })
})

test('different commit, user version, context generation and element never reuse a bottom write', () => {
  const follow = createCommitBottomScroll(), f = layout(), other = layout()
  follow(f.element, 1, 0, 0)
  follow(f.element, 2, 0, 0)
  follow(f.element, 2, 1, 0)
  follow(f.element, 2, 1, 1)
  follow(other.element, 2, 1, 1)
  assert.deepEqual(f.counts(), { reads: 4, writes: 4, topReads: 4 })
  assert.deepEqual(other.counts(), { reads: 1, writes: 1, topReads: 1 })
})

// Use Vue's real renderer/update/nextTick lifecycle rather than a simulated queue.
function createTestRenderer() {
  type Node = { children: Node[] }
  return createRenderer<Node, Node>({
    patchProp() {}, insert(child, parent) { parent.children.push(child) }, remove() {},
    createElement: () => ({ children: [] }), createText: () => ({ children: [] }),
    createComment: () => ({ children: [] }), setText() {}, setElementText() {},
    parentNode: () => null, nextSibling: () => null,
  })
}

test('mounting another virtual row does not tick every visible timestamp', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let updates = 0
  const timestamp = defineComponent({ setup() {
    const clock = useMessageClock()
    onUpdated(() => { updates++ })
    return () => h('time', clock.value.toISOString())
  } })
  const renderer = createTestRenderer()
  const mount = () => {
    const app = renderer.createApp(timestamp)
    app.mount({ children: [] })
    t.after(() => app.unmount())
  }
  mount()
  await nextTick()
  updates = 0
  mount()
  await nextTick()
  assert.equal(updates, 0)
  t.mock.timers.tick(15_000)
  await nextTick()
  assert.equal(updates, 2)
})

test('Vue component commit stamp coalesces bottom/progressive callbacks without delaying reveal', async () => {
  const renderer = createTestRenderer()
  const rows = ref(4), f = layout(), follow = createCommitBottomScroll()
  let commit = 0
  const app = renderer.createApp(defineComponent({ setup() {
    onUpdated(() => { commit++ })
    return () => h('div', String(rows.value))
  } }))
  app.use(createResourceStores())
  app.mount({ children: [] })
  try {
    for (let batch = 0; batch < 3; batch++) {
      rows.value += 4
      const expected = batch + 1
      const bottom = nextTick(() => { assert.equal(commit, expected); follow(f.element, commit, 0, 0) })
      const progressive = nextTick(() => follow(f.element, commit, 0, 0))
      await Promise.all([bottom, progressive])
      assert.deepEqual(f.counts(), { reads: expected, writes: expected, topReads: expected })
    }
  } finally { app.unmount() }
})

test('activity changes copy only changed waiting flags, without modifying the shared inventory', () => {
  const input = Array.from({ length: 1500 }, (_, i) => Object.freeze({
    sessionId: `s${i}`, label: 'Example', parentSessionId: null, depth: 0, isCurrent: true,
    isDirectChat: true, waitingForCall: false,
  }))
  const stages = Object.fromEntries(input.map(row => [row.sessionId, 'inactive']))
  assert.equal(withCallActivity(input, stages), input)
  stages.s100 = 'waiting-for-call'
  const waiting = withCallActivity(input, stages)
  assert.notEqual(waiting, input)
  assert.equal(waiting.filter((row, i) => row !== input[i]).length, 1)
  assert.equal(waiting[100]!.waitingForCall, true)
  assert.equal(withCallActivity(waiting, {}), waiting)
  assert.equal(withCallActivity(waiting, { s100: 'waiting' })[100]!.waitingForCall, false)
  assert.equal(input[100]!.waitingForCall, false)
})
