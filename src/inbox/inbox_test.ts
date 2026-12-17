import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Hono } from 'hono'
import { withTempWorkspace } from '../testing/workspace.ts'
import { InboxStore } from './store.ts'
import { registerInbox } from './routes.ts'
import { assertInboxTarget, sendInbox, startInboxTransport } from './transport.ts'

test('passive threads are persistent, ordered, isolated by sender/session, and read acknowledgements are conditional', async () => {
  await withTempWorkspace(async root => {
    const path = join(root, 'inbox.sqlite')
    const store = new InboxStore(path)
    const parts = [{ type: 'text' as const, text: 'Subject\nmore' }]
    const first = store.append('a', '1', 'A', parts)
    assert(store.markRead(first.threadId, first.messageId))
    assert.equal(store.list()[0].unread, false)
    const next = store.append('a', '1', 'A moved', [{ type: 'text', text: 'Reply' }])
    assert.equal(first.threadId, next.threadId)
    assert.notEqual(first.threadId, store.append('b', '1', 'B', parts).threadId)
    assert.notEqual(first.threadId, store.append('a', '2', 'A', parts).threadId)
    assert.equal(store.markRead(first.threadId, first.messageId), false)
    assert.throws(() => store.append('a', '2', 'A', [{ type: 'file', name: '../test', data: new Uint8Array() }]))
    store.close()
    const reopened = new InboxStore(path)
    assert.equal(reopened.list().length, 3)
    const { thread, messages } = reopened.get(first.threadId)!
    assert.equal(thread.title, 'Subject')
    assert.equal(thread.source, 'A moved')
    assert.equal(thread.unread, true)
    assert.equal(thread.count, 2)
    assert.deepEqual(messages.map(m => m.id), [first.messageId, next.messageId])
    reopened.close()
  })
})

test('paired TLS delivery, owner routes, attachment fidelity and explicit read; no agent required', async () => {
  await withTempWorkspace(async root => {
    const server = createServer().listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    assert(addr && typeof addr !== 'string')
    await new Promise<void>(resolve => server.close(() => resolve()))
    const store = new InboxStore(':memory:')
    const address = `127.0.0.1:${addr.port}`
    const path = join(root, 'pair.json')
    const key = randomBytes(32).toString('hex')
    await writeFile(path, JSON.stringify({ listen: address, peers: [{ address, key, name: 'Local test' }] }))
    const stop = await startInboxTransport(path, store)
    const target = `shadow:${address}`
    try {
      assert.throws(() => assertInboxTarget('shadow:10.0.0.123:12345'))
      const data = randomBytes(300000)
      const { threadId, messageId } = await sendInbox(target, 'session', [
        { type: 'text', text: 'Here' }, { type: 'file', name: '测试.html', data }, { type: 'text', text: 'Done' },
      ])
      const app = new Hono()
      registerInbox(app, store, req => ['owner', 'approved-child'].includes(req.headers.get('authorization') ?? ''))
      const base = `/api/inbox/${threadId}`
      const headers = { authorization: 'owner' }
      assert.equal((await app.request('/api/inbox')).status, 403)
      assert.equal((await app.request('/api/inbox', { headers: { authorization: 'approved-child' } })).status, 200)
      const { messages, thread } = await (await app.request(base, { headers })).json()
      assert.equal(thread.source, 'Local test')
      const file = messages[0].parts[1]
      assert.equal(file.name, '测试.html')
      const download = `${base}/attachments/${file.key}`
      assert.equal((await app.request(download)).status, 403)
      const response = await app.request(download, { headers })
      assert.equal(response.headers.get('content-type'), 'application/octet-stream')
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), data)
      assert.equal(store.attachment('wrong', file.key), undefined)
      assert.equal(store.list()[0].unread, true)
      assert.equal((await app.request(`${base}/read`, { headers, method: 'POST', body: JSON.stringify({ lastId: messageId }) })).status, 200)
      assert.equal(store.list()[0].unread, false)
    } finally { await stop(); store.close() }
    assert.throws(() => assertInboxTarget(target))
  })
})

test('refuse non-LAN and malformed pairing entries, reject mismatched pair keys before storage', async () => {
  await withTempWorkspace(async root => {
    const path = join(root, 'inbox.json')
    const store = new InboxStore(':memory:')
    const key = randomBytes(32).toString('hex')
    for (const address of ['example.org:3136', '0.0.0.0:3124', '192.168.1.1:99999', '169.254.1.1:3124']) {
      await writeFile(path, JSON.stringify({ peers: [{ address, key }] }))
      await assert.rejects(startInboxTransport(path, store))
    }
    const server = createServer().listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    assert(addr && typeof addr !== 'string')
    await new Promise<void>(resolve => server.close(() => resolve()))
    const address = `127.0.0.1:${addr.port}`
    const other = `127.0.0.1:${addr.port === 3136 ? 3137 : 3136}`
    await writeFile(path, JSON.stringify({ listen: address, peers: [{ address: other, key }] }))
    const stopReceiver = await startInboxTransport(path, store)
    try {
      await writeFile(path, JSON.stringify({ peers: [{ address, key: randomBytes(32).toString('hex') }] }))
      const stopSender = await startInboxTransport(path, store)
      try {
        await assert.rejects(sendInbox(`shadow:${address}`, '1', [{ type: 'text', text: 'reject me' }]), /unconfirmed/)
        assert.deepEqual(store.list(), [])
      } finally { await stopSender() }
    } finally { await stopReceiver(); store.close() }
  })
})
