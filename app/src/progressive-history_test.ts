import assert from 'node:assert/strict'
import test from 'node:test'
import { computed, effectScope, nextTick, ref } from 'vue'
import { HistoryLayout, historyPresentationRows, historyRevealRow, useProgressiveHistory } from './progressive-history.ts'

function fixture() {
  const rows = ref(Array.from({ length: 1000 }, (_, idx) => ({ key: `key-${idx}`, idx })))
  const active = ref(true), following = ref(true), context = ref('session-a'), route = ref('chat')
  const scope = effectScope()
  const container = { scrollTop: 0 } as HTMLElement
  const history = scope.run(() => useProgressiveHistory({ rows: computed(() => rows.value.map(row => row)),
    key: row => row.key, context: () => context.value, active: () => active.value, navigation: () => route.value,
    following: () => following.value, container: () => container, commit: () => {}, onSelection: () => {}, onPendingScroll: () => {},
  }))!
  function scroll(top: number) {
    following.value = false
    container.scrollTop = top
    history.scroll()
  }
  const visible = () => history.mountedRows.value.map(item => item.row.idx)
  return { rows, active, following, context, route, history, scope, visible, scroll }
}

test('a bounded window recycles in both directions and follows appends only at the tail', async t => {
  const f = fixture()
  t.after(() => f.scope.stop())
  assert.equal(f.visible().at(-1), 999)
  for (const i of [0, 450, 40, 980, 500]) {
    f.scroll(i * 128)
    assert.ok(f.visible().includes(i))
    assert.ok(f.visible().length < 16)
    assert.ok(f.history.after.value > 0)
  }
  const before = f.visible()
  f.rows.value.push({ key: 'new', idx: 1000 })
  await nextTick()
  assert.deepEqual(f.visible(), before)
  f.rows.value = [{ key: 'older', idx: 0 }, ...f.rows.value.map(row => ({ ...row, idx: row.idx + 1 }))]
  await nextTick()
  assert.deepEqual(f.visible(), before.map(i => i + 1))
  assert.equal(f.history.mountedRows.value[0]!.row.key, `key-${before[0]}`)
  f.following.value = true
  await nextTick()
  assert.equal(f.visible().at(-1), 1001)
  assert.equal(f.history.after.value, 0)
})

test('reveal mounts a distant group directly, survives append and cancels on intent or lifecycle changes', async () => {
  const f = fixture()
  f.following.value = false
  const pending = f.history.reveal('key-500')
  f.rows.value.push({ key: 'new', idx: 10000 })
  assert.equal(await pending, true)
  assert.ok(f.visible().includes(500) && f.visible().length < 16)
  const controller = new AbortController()
  for (const cancel of [() => f.scroll(0), () => { f.context.value = 'other' }, () => { f.route.value = 'other' },
    () => { f.active.value = false }, () => controller.abort(), () => f.scope.stop()]) {
    f.active.value = true
    const old = f.history.reveal('key-500', controller.signal.aborted ? undefined : controller.signal)
    cancel()
    assert.equal(await old, false)
  }
})

test('anchor stays on the first visible key even with a header above it and two measurement commits', () => {
  const layout = new HistoryLayout()
  layout.replace(['first', 'second'])
  const prepend = layout.anchor(-5, 'first')
  layout.replace(['older', 'first', 'second'])
  const adjust = layout.anchor(prepend(), 'first')
  layout.measure([['older', 78.5], ['second', 800]], 8)
  assert.equal(adjust(), 81.5)
  const above = layout.anchor(adjust(), 'first')
  layout.measure([['older', 258.5]], 8)
  assert.equal(above(), 261.5)
  layout.replace(['first', 'second'])
  assert.equal(layout.heights.has('older'), false)
})

test('pinning a selection, focus or playing media never retains the intervening rows', () => {
  const layout = new HistoryLayout()
  layout.replace(Array.from({ length: 1000 }, (_, i) => String(i)))
  const { rows, after } = layout.window(500 * 128, 600, new Set(['0', '901']))
  assert.equal(rows[0]!.i, 0)
  assert.equal(rows.at(-1)!.i, 901)
  assert.ok(rows.length < 20)
  assert.equal(rows.reduce((height, row) => height + (row.before ? row.before + 8 : 0) + 128, 0) + after + 8, layout.total)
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
