import assert from 'node:assert/strict'
import test from 'node:test'
import { entryKey } from './attention-brief.ts'
import { arrange, encodePlaces, layoutKey, parsePlaces, related, type CanvasRow, type Island } from './attention-canvas.ts'

function row(id: string, projectId = 'p'): CanvasRow {
  return { kind: 'current', item: { id, key: entryKey(projectId, id), projectId, project: 'private name', kind: 'topic',
    title: 'Private title', markdown: 'Private draft', at: null, state: 'in_progress', version: 'initial',
    sessionIds: ['web:secret'], destinations: [] } }
}
function coordinates(islands: Island[], key: string) {
  for (const island of islands) for (const card of island.cards) if (card.item.key === key) {
    return [island.x + card.x, island.y + card.y]
  }
}
const a = row('topic:a'), b = row('topic:b'), c = row('topic:c'), d = row('topic:d'), other = row('topic:a','other')

test('canvas keeps positions across version changes, reload, priority changes and new islands', () => {
  const initial = arrange([a,b,c,d,other], parsePlaces(null))
  const encoded = encodePlaces(initial.places)
  assert.doesNotMatch(encoded, /private|secret|initial/i)
  assert.notEqual(layoutKey('https://a.test'), layoutKey('https://b.test'))
  const updated = arrange([row('request:new','third'),other,d,c,{ ...a, kind:'needs', item:{ ...a.item, version:'next' } },row('topic:e')], parsePlaces(encoded))
  for (const survivor of [a,c,d,other]) {
    assert.deepEqual(coordinates(updated.islands,survivor.item.key), coordinates(initial.islands,survivor.item.key))
  }
  assert.deepEqual(coordinates(updated.islands,row('topic:e').item.key), coordinates(initial.islands,b.item.key))
  assert.equal(related(a.item,other.item), false)
  assert.equal(related(a.item,b.item), true)
  assert.equal(related(a.item,{ ...b.item, sessionIds: ['other'] }), false)
})

test('reviewed cards and unavailable projects reserve their old addresses but publish no content', () => {
  const initial = arrange([a,b,c,other], parsePlaces(null))
  const partial = arrange([b,c,d,row('topic:x','third')],initial.places,new Set([a.item.key,other.item.key]))
  assert.equal(coordinates(partial.islands,other.item.key), undefined)
  assert.equal(coordinates(partial.islands,a.item.key), undefined)
  assert.notDeepEqual(coordinates(partial.islands,d.item.key),coordinates(initial.islands,a.item.key))
  const restored = arrange([d,other,c,b,a],parsePlaces(encodePlaces(partial.places)))
  for (const survivor of [a,b,c,other]) assert.deepEqual(coordinates(restored.islands,survivor.item.key),coordinates(initial.islands,survivor.item.key))
})

test('bad cached addresses are ignored and duplicates cannot cause overlaps at scale', () => {
  const cached = parsePlaces(JSON.stringify({ cards: [[a.item.key,0],[b.item.key,0],[c.item.key,-1],['garbage',1]], islands: [['bad',1e8]] }))
  const rows = [a,b,c,...Array.from({length:600},(_,i) => row(`topic:${i}`,`p${i % 3}`))]
  const {islands} = arrange(rows,cached)
  assert.equal(new Set(islands.map(i => `${i.x},${i.y}`)).size,islands.length)
  for (const island of islands) {
    assert.equal(new Set(island.cards.map(card => card.slot)).size,island.cards.length)
    for (const card of island.cards) {
      assert.equal(card.item.projectId,island.projectId)
      assert.ok(card.x + card.width <= island.width && card.y + card.height <= island.height)
      for (const other of island.cards) if (other !== card) assert.ok(card.x + card.width < other.x || other.x + other.width < card.x
        || card.y + card.height < other.y || other.y + other.height < card.y)
    }
  }
})
