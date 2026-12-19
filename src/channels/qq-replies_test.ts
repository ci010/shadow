import { equal, rejects } from 'node:assert/strict'
import { test } from 'node:test'
import { QQPassiveReplies } from './qq-replies.ts'

const start = Date.UTC(2026, 11, 19, 4, 41, 39)
const at = (offset: number) => new Date(start + offset).toISOString()

for (const chat of ['c2c:user', 'group:room']) {
  test(`QQ ${chat} tolerates gateway clock lead without extending passive delivery`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: start })
    const replies = new QQPassiveReplies()
    const send = () => replies.send(chat, 'id', 1, async next => next())
    await replies.admit(chat, 'id', at(4200), async () => true)
    equal(await send(), 1)
    t.mock.timers.tick(300_000)
    await rejects(send(), { kind: 'expired' })
  })
}

test('QQ rejects excessive lead, missing, invalid and pre-start sources but still admits input', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const replies = new QQPassiveReplies()
  for (const [i, timestamp] of [at(10_001), undefined, 'bad', at(-1)].entries()) {
    const id = String(i)
    equal(await replies.admit('c2c:user', id, timestamp, async () => true), true)
    await rejects(replies.send('c2c:user', id, 1, async next => next()), { kind: 'invalid_source' })
  }
})

test('QQ delayed messages retain the original deadline', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const replies = new QQPassiveReplies()
  t.mock.timers.tick(299_999)
  await replies.admit('c2c:user', 'id', at(0), async () => true)
  t.mock.timers.tick(1)
  await rejects(replies.send('c2c:user', 'id', 1, async next => next()), { kind: 'expired' })
})
