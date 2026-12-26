import assert from 'node:assert/strict'
import test from 'node:test'
import { computed, effectScope, nextTick, ref } from 'vue'
import { historyPageLead, historyPresentationRows, historyRevealRow, useProgressiveHistory } from './progressive-history.ts'

test('paging lead expands only for recent upward samples and caps at four screens', () => {
  assert.equal(historyPageLead(600, 10, 16), 450)
  assert.equal(historyPageLead(600, 100, 16), 1500)
  assert.equal(historyPageLead(600, 4000, 1), 2400)
  assert.equal(historyPageLead(600, 4000, 200), 450)
  assert.equal(historyPageLead(200, 0, 0), 240)
})

function fixture() {
  const rows = ref(Array.from({ length: 1000 }, (_, idx) => ({ key: `key-${idx}`, idx })))
  const active = ref(true), following = ref(true), context = ref('session-a'), route = ref('chat')
  const scope = effectScope()
  const commits: Array<number | 'bottom'> = []
  const container = { scrollTop: 0, clientHeight: 400 } as HTMLElement
  const history = scope.run(() => useProgressiveHistory({ rows: computed(() => rows.value.map(row => row)),
    key: row => row.key, context: () => context.value, active: () => active.value, navigation: () => route.value,
    following: () => following.value, container: () => container, commit: top => { commits.push(top) }, onSelection: () => {}, onPendingScroll: () => {},
  }))!
  function scroll(top: number) {
    following.value = false
    container.scrollTop = top
    history.scroll()
  }
  return { rows, active, following, context, route, history, scope, commits, container, scroll }
}

test('shift only on reader prepends, not live appends, promotion, session changes or opening history', async t => {
  const f = fixture()
  t.after(() => f.scope.stop())
  f.scroll(300)
  f.rows.value.unshift({ key: 'older', idx: -1 })
  await nextTick()
  assert.equal(f.history.shift.value, true)
  f.rows.value.push({ key: 'stream', idx: 1000 })
  await nextTick()
  assert.equal(f.history.shift.value, false)
  f.rows.value[1001] = { key: 'committed', idx: 1000 }
  await nextTick()
  assert.equal(f.history.shift.value, false)
  f.context.value = 'session-b'
  f.rows.value.unshift({ key: 'new', idx: -2 })
  await nextTick()
  assert.equal(f.history.shift.value, false)
  assert.deepEqual(f.commits, [])
  f.following.value = true
  f.rows.value.unshift({ key: 'opening', idx: -3 })
  await nextTick()
  await nextTick()
  assert.equal(f.history.shift.value, false)
  assert.equal(f.commits.at(-1), 'bottom')
})

test('the final prepend accounts for the removed older control once, after Virtua shifts', async t => {
  const f = fixture()
  t.after(() => f.scope.stop())
  const list = { offsetTop: 60 }
  Object.assign(f.container, { querySelector: () => list })
  f.scroll(55)
  await nextTick()
  await nextTick()
  assert.equal(f.history.startMargin.value, 60)
  f.rows.value.unshift({ key: 'first', idx: -1 })
  list.offsetTop = 12
  await nextTick()
  f.container.scrollTop += 104
  await nextTick()
  f.history.resize()
  await nextTick()
  assert.deepEqual(f.commits, [55 + 104 - 48])
})

test('a hidden pane ignores scroll changes and restores the reader position, including zero', async t => {
  const f = fixture()
  t.after(() => f.scope.stop())
  for (const position of [100, 0]) {
    f.scroll(position)
    f.active.value = false
    await nextTick()
    f.container.scrollTop = 900
    f.active.value = true
    await nextTick()
    assert.equal(f.commits.at(-1), position)
  }
})

test('reveal cancels on intent, lifecycle and route changes', async () => {
  const f = fixture()
  f.following.value = false
  const controller = new AbortController()
  for (const cancel of [() => f.scroll(0), () => { f.context.value = 'other' }, () => { f.route.value = 'other' },
    () => { f.active.value = false }, () => controller.abort(), () => f.scope.stop()]) {
    f.active.value = true
    const old = f.history.reveal('key-500', controller.signal.aborted ? undefined : controller.signal)
    cancel()
    assert.equal(await old, false)
  }
})

test('presentation selection retains long tool anchors and every execution/question/yield/I/O projection', () => {
  const messages = Array.from({ length: 1002 }, (_, idx) => ({ role: 'assistant', content: '',
    event: idx >= 3 && idx < 1001 ? 'tool_result' : undefined }))
  messages[0] = { role: 'user', content: 'first', event: undefined }
  messages[1001] = { role: 'assistant', content: 'latest', event: undefined }
  // Long group anchored at 2 covers almost the entire raw-message tail.
  const projected = [new Map([[2, { end: 1001 }]]), new Set([1]), new Set([500]), new Set([600]), new Set([700])]
  const rows = historyPresentationRows(messages, { entries: projected,
    after: [new Map([[800, ['io']]]), new Map([[900, ['yield revision']]])], boundaries: new Set([1000]) })
  assert.deepEqual(rows.map(row => row.idx), [0, 1, 2, 500, 600, 700, 800, 900, 1000, 1001])
  assert.equal(rows[2]!.msg, messages[2], 'retain original message identity, not a renumbered slice')
  const simple = historyPresentationRows(messages, { entries: [projected[0]!], after: [], boundaries: new Set() })
  assert.deepEqual(simple.slice(-4).map(row => row.idx), [0, 2, 1001], 'latest group anchor cannot disappear outside a raw tail cut')
})

test('external decision navigation resolves its after anchor before tool-group lookup', () => {
  const rows = [{ idx: 0 }, { idx: 10 }, { idx: 30 }]
  const groups = new Map([[10, { end: 25 }]])
  const after = new Map([[0, [[100, {}] as const]], [20, [[101, {}] as const]]])
  assert.equal(historyRevealRow(100, rows, groups, after), rows[0])
  assert.equal(historyRevealRow(101, rows, groups, after), rows[1])
  assert.equal(historyRevealRow(30, rows, groups, after), rows[2])
  assert.equal(historyRevealRow(102, rows, groups, after), undefined, 'unlinked/streaming fallback stays with caller')
})
