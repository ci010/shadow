import { equal, rejects } from 'node:assert/strict'
import { test } from 'node:test'
import { QQPassiveReplies } from './qq-replies.ts'

const start = Date.UTC(2026, 11, 19, 4, 41, 39)
const at = (offset: number) => new Date(start + offset).toISOString()

for (const chat of ['c2c:user', 'group:room']) {
  test(`QQ ${chat} tolerates gateway clock lead without extending passive delivery`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: start })
    const replies = new QQPassiveReplies()
    const send = () => replies.send(chat, 'id', 1, post => post(async seq => String(seq), false))
    await replies.admit(chat, 'id', at(4200), async () => true)
    equal(await send(), '1')
    t.mock.timers.tick(3_599_999)
    equal(await send(), '2')
    t.mock.timers.tick(1)
    await rejects(send(), { kind: 'expired' })
  })
}

test('QQ rejects excessive lead, missing, invalid and pre-start sources but still admits input', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const replies = new QQPassiveReplies()
  for (const [i, timestamp] of [at(10_001), undefined, 'bad', at(-1)].entries()) {
    const id = String(i)
    equal(await replies.admit('c2c:user', id, timestamp, async () => true), true)
    await rejects(replies.send('c2c:user', id, 1, post => post(async seq => String(seq), false)), { kind: 'invalid_source' })
  }
})

test('QQ delayed messages retain the original deadline', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const replies = new QQPassiveReplies()
  t.mock.timers.tick(3_599_999)
  await replies.admit('c2c:user', 'id', at(0), async () => true)
  t.mock.timers.tick(1)
  await rejects(replies.send('c2c:user', 'id', 1, post => post(async seq => String(seq), false)), { kind: 'expired' })
})

test('QQ busy group: silent and settled traffic cannot starve private replies or renew a consumed ID', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const replies = new QQPassiveReplies()
  const group = 'group:busy'
  for (let i = 0; i < 510; i++) {
    await replies.admit(group, `silent-${i}`, at(0), async () => true, true)
    await replies.admit(group, `answer-${i}`, at(0), async () => true)
    await replies.send(group, `answer-${i}`, 1, post => post(async () => 'ok', false), () => {})
  }
  for (const id of ['answer-0', 'silent-0']) {
    equal(await replies.admit(group, id, at(0), async () => true), undefined)
    await rejects(replies.send(group, id, 1, async () => 'unexpected', () => {}), { kind: 'invalid_source' })
  }
  await replies.admit('c2c:user', 'new', at(0), async () => true)
  equal(await replies.send('c2c:user', 'new', 1, post => post(async seq => String(seq), false)), '1')
})
