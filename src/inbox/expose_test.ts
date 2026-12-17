import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { Hono } from 'hono'
import { Bus } from '../bus/bus.ts'
import { createProjectScope } from '../projects/scope.ts'
import { SessionManager, type SessionManagerDeps } from '../sessions/session-manager.ts'
import { JsonlSessionStore } from '../sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../sessions/session-store-sqlite.ts'
import type { SessionStore } from '../sessions/session-store.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { ImportTool } from '../tools/load-tool.ts'
import { InvokeTool } from '../tools/invoke-tool.ts'
import { SessionTools, Tools } from '../tools/registry.ts'
import { requireToolText } from '../tools/tool.ts'
import { configureExposures, exposureStatus, listShadows, readExposed, serveExposure, type ExposureSource } from './expose.ts'
import { registerSessionExposure } from './session-expose.ts'
import { createSessionSource } from './session-source.ts'
import { InboxStore } from './store.ts'
import { startInboxTransport } from './transport.ts'

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: current-session tool, Child and Main controls share durable visibility; no inherited access`, async () => {
    await withTempWorkspace(async workspace => {
      const dir = join(workspace, 'sessions')
      const sessionId = 'web:demo'
      const projectId = 'test'
      let previous: string | undefined
      for (let run = 0; run < 3; run++) {
        const store: SessionStore = new Store(dir)
        await store.init()
        if (!run) await store.saveState(sessionId, { sessionId, projectId, segmentIndex: 0, topic: 'Example' })
        const scope = createProjectScope(projectId)
        const bus = new Bus()
        const sessions = new SessionManager({ workspace, store, bus, projectId, agentTypes: { resolve: () => ({ name: 'general' }) } } as unknown as SessionManagerDeps)
        try {
          await sessions.start()
          const app = new Hono()
          const { tool, exposureSource } = registerSessionExposure(app, sessions, createSessionSource(sessions), scope,
            req => ['main', 'child'].includes(req.headers.get('authorization') ?? ''))
          configureExposures(() => [exposureSource])
          const url = '/api/session-expose'
          const get = async (authorization: string) => app.request(`${url}?sessionId=${sessionId}`, { headers: { authorization } })
          assert.equal((await get('anonymous')).status, 403)
          const status = await (await get('child')).json()
          assert.equal(status.exposed, run === 1)
          if (run === 2) continue
          const base = new Tools(workspace)
          const importer = new ImportTool(new Map(), workspace)
          importer.registerBuiltin(tool.name, tool)
          base.register(new InvokeTool(importer))
          const tools = new SessionTools(base, workspace)
          const context = { sessionId, projectId, tools, channel: 'web', signal: AbortSignal.timeout(5000), remoteWorkdir: { nodeId: 'child' } } as ExecutionContext
          const invoke = async (args: object) => requireToolText(await tools.execute('invoke_tool', { name: 'session_expose', args }, context))
          assert.equal(importer.canInvokeFromRemote(tool.name), true)
          await assert.rejects(tool.execute({ exposed: true, sessionId: 'web:other' }, context))
          if (!run) {
            assert.deepEqual(await readExposed('self', { op: 'list' }), { op: 'list', sessions: [] })
            const published = JSON.parse(await invoke({ exposed: true }))
            assert.equal(published.exposed, true)
            assert.equal(published.path, `v:shadows/self/sessions/${published.id}`)
            assert.deepEqual(await (await get('main')).json(), published)
            assert.deepEqual(await readExposed('self', { op: 'list' }), { op: 'list', sessions: [{ id: published.id, title: 'Example' }] })
            previous = published.id
          } else {
            assert.equal(status.id, previous)
            const put = (authorization: string, exposed: boolean) => app.request(url, { method: 'PUT', headers: { authorization }, body: JSON.stringify({ sessionId, exposed }) })
            assert.deepEqual(await (await put('child', false)).json(), { exposed: false })
            assert.deepEqual(await (await get('main')).json(), { exposed: false })
            assert.notEqual((await (await put('main', true)).json()).id, previous)
            assert.deepEqual(JSON.parse(await invoke({ exposed: false })), { exposed: false })
          }
        } finally {
          configureExposures(() => [])
          await sessions.stop(); bus.stopAll(); store.close?.(); scope.close()
        }
      }
    })
  })
}

test('paired peer can enumerate, re-read current data and fetch listed bytes; no Inbox receipt, no access after revoke', async () => {
  await withTempWorkspace(async root => {
    const server = createServer().listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    assert(addr && typeof addr !== 'string')
    await new Promise<void>(resolve => server.close(() => resolve()))
    const address = `127.0.0.1:${addr.port}`
    const path = join(root, 'test.json')
    const key = randomBytes(32).toString('hex')
    const id = randomUUID()
    const file = { key: 'a'.repeat(64), name: 'note.txt', mime: 'text/plain' }
    let text = 'one', exposed = true
    const source: ExposureSource = {
      published: () => exposed ? [{ id, sessionId: 'internal' }] : [], title: () => 'Public',
      async read() { return { messages: [{ role: 'user', text }], attachments: [file] } },
      async attachment() { return Buffer.from('bytes') },
    }
    configureExposures(() => [source])
    const store = new InboxStore(':memory:')
    // Sender and receiver are deliberately separate registries of endpoints on loopback.
    await writeFile(path, JSON.stringify({ listen: address, peers: [{ address: '127.0.0.1:1', key }] }))
    const stop = await startInboxTransport(path, store, serveExposure)
    await writeFile(path, JSON.stringify({ peers: [{ address, key }] }))
    const stopSender = await startInboxTransport(path, store)
    try {
      assert(listShadows().includes(address))
      assert.equal(exposureStatus(id).address, `shadow:${address}/sessions/${id}`)
      const { requestExposure } = await import('./transport.ts')
      const remote = (op: string, detail = {}) => requestExposure(address, { op, ...detail })
      assert.deepEqual(await remote('list'), { op: 'list', sessions: [{ id, title: 'Public' }] })
      for (text of ['one', 'two']) assert.deepEqual(await remote('read', { id }), {
        op: 'read', title: 'Public', messages: [{ role: 'user', text }], attachments: [file],
      })
      assert.deepEqual(await remote('attachment', { id, key: file.key }), { op: 'attachment', name: file.name, mime: file.mime, data: Buffer.from('bytes').toString('base64') })
      await assert.rejects(remote('read', { id: 'internal' }))
      await assert.rejects(remote('read', { id, projectId: 'other' }))
      await assert.rejects(remote('attachment', { id, key: 'b'.repeat(64) }))
      const pending = serveExposure({ op: 'read', id })
      exposed = false
      await assert.rejects(pending, /unavailable/)
      await assert.rejects(remote('read', { id }))
      assert.deepEqual(await remote('list'), { op: 'list', sessions: [] })
      assert.deepEqual(store.list(), [])
    } finally { await stopSender(); await stop(); store.close(); configureExposures(() => []) }
  })
})
