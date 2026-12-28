import assert from 'node:assert/strict'
import test from 'node:test'
import { composeHome, homeOrder, homeDestination, type HomeRow } from './home-document.ts'
import { parseHomeMarkdown as homeBlocks } from '../../src/shared/home-markdown.ts'
import { sectionFor, entryKey } from './attention-brief.ts'

function row(id:string, projectId = 'p'): HomeRow {
  return { kind:'current', item:{ id, projectId, project:projectId, key:entryKey(projectId,id), kind:'topic',
    title:'Private title', markdown:'Private note', at:null, state:'in_progress', version:'one',
    sessionIds:['first','second'],destinations:[{id:'second',title:'Recent'}] } }
}

test('a project stays contiguous and current across partial updates and reordering', () => {
  const a = row('a'), b = row('b'), c = row('c'), other = row('a','q')
  const initial = composeHome([a,other,b,c])
  assert.deepEqual(initial.map(p=>p.rows),[[a,b,c],[other]])
  const change = row('a')
  change.item.title = 'Latest'
  const updated = composeHome([other,c,change], homeOrder(initial))
  assert.deepEqual(updated.map(p=>p.rows),[[change,c],[other]])
  const ask = row('ask')
  ask.item.kind = 'request'
  assert.deepEqual(composeHome([ask,c],homeOrder(updated)).map(p=>p.rows),[[ask,c]])
})

test('unavailable references cannot redirect to the next conversation; blocked notes do not imply a question', () => {
  const { item } = row('a')
  assert.equal(homeDestination(item, 1),undefined)
  assert.equal(homeDestination(item, 2)?.id,'second')
  assert.equal(homeDestination(item, 3),undefined)
  assert.equal(sectionFor({...item,state:'blocked'}, {}, Date.now()),'current')
  assert.equal(sectionFor({...item,state:'blocked'}, {seen:item.version}, Date.now()),'earlier')
})

test('Home parses bounded visual blocks without interpreting code or malformed directives', () => {
  assert.deepEqual(homeBlocks('First\n::note[Hello]\n::steps[A|B|C]\n::status\nEnd'),[
    {type:'markdown',text:'First'}, {type:'note',text:'Hello'}, {type:'steps',steps:['A','B','C']}, {type:'status'}, {type:'markdown',text:'End'},
  ])
  const text = '```md\n::note[sample]\n```\n> ::status'
  assert.equal(homeBlocks('::steps[a||b]'), undefined)
  assert.equal(homeBlocks('::status[done]'), undefined)
  assert.deepEqual(homeBlocks(text),[{type:'markdown',text}])
})
