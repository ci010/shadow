import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { Hono } from 'hono'
import WebSocket from 'ws'
import { ConfigSchema } from '../../config/schema.ts'
import { FolderRegistry } from '../../folders/registry.ts'
import { withTempWorkspace } from '../../testing/workspace.ts'
import { startProjectHost } from './host.ts'
import type { MainRuntimeHandle } from './contracts.ts'

async function freePort(): Promise<number> {
  const reservation = createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const address = reservation.address()
  assert(address && typeof address !== 'string')
  await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()))
  return address.port
}

test('Main composes isolated mobile access, scoped authorization and revocable real live streams', { timeout: 20_000 }, async () => {
  await withTempWorkspace(async root => {
    const previous = new Map(['SHADOW_MOBILE_ORIGIN', 'SHADOW_MOBILE_PORT', 'GITHUB_COPILOT_TOKEN_DIR'].map(key => [key, process.env[key]]))
    const credential = 's'.repeat(43)
    const mainPort = await freePort()
    const mobilePort = await freePort()
    process.env.SHADOW_MOBILE_ORIGIN = 'https://mobile.example.test'
    process.env.SHADOW_MOBILE_PORT = String(mobilePort)
    process.env.GITHUB_COPILOT_TOKEN_DIR = join(root, 'empty-auth')
    let runtime: MainRuntimeHandle | undefined
    try {
      runtime = await startProjectHost(ConfigSchema.parse({
        agent: { workspace: join(root, 'home'), model: 'fixture@openai' },
        providers: { openai: { apiKey: 'synthetic', baseUrl: 'http://127.0.0.1:1' } },
        channels: {}, mcp: {},
      }), { gateway: { host: '127.0.0.1', port: mainPort, launchCredential: credential } }, async (_config, dependencies) => {
        const app = new Hono()
        app.post('/api/fixture', async c => dependencies.authorize && await dependencies.authorize(c.req.raw)
          ? c.json({ project: dependencies.project.id, data: await c.req.json() })
          : c.json({ error: 'unauthorized' }, 401))
        const publisher = dependencies.realtimeHub!.registerProject(dependencies.project.id, undefined,
          async sessionId => ({ data: { chat: { chatId: sessionId, history: [] }, inputDelivery: [] } }),
          undefined, () => ({ sessions: [] }))
        app.post('/api/fixture/update', c => { publisher.chat('web:mobile', { event: 'session_message' }); return c.json({ ok: true }) })
        return {
          app, folders: new FolderRegistry(dependencies.home), ready: Promise.resolve(), updateConfig() {},
          async shutdown() { publisher.close() },
        }
      })
      await runtime.ready
      const mainBase = `http://127.0.0.1:${mainPort}`
      const mobileBase = `http://127.0.0.1:${mobilePort}`
      const ownerHeaders = { Authorization: `Bearer ${credential}` }
      const offer = await fetch(`${mainBase}/local/v1/mobile-pairing`, { method: 'POST', headers: ownerHeaders })
      assert.equal(offer.status, 200)
      const paired = await fetch(`${mobileBase}/mobile/v1/pair`, {
        method: 'POST', headers: { Origin: 'capacitor://localhost', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: (await offer.json()).code }),
      })
      assert.equal(paired.status, 200)
      const { accessToken } = await paired.json()
      const headers = { Authorization: `Bearer ${accessToken}`, Origin: 'capacitor://localhost', 'Content-Type': 'application/json' }
      assert.equal((await fetch(`${mobileBase}/api/projects`)).status, 401)
      assert.equal((await fetch(`${mainBase}/api/projects`, { headers: { Authorization: `Bearer ${accessToken}` } })).status, 401)
      const projects = await fetch(`${mobileBase}/api/projects`, { headers })
      assert.equal(projects.status, 200)
      assert.equal(projects.headers.get('Access-Control-Allow-Origin'), 'capacitor://localhost')
      const scoped = await fetch(`${mobileBase}/projects/default/api/fixture`, { method: 'POST', headers, body: '{"value":1}' })
      assert.equal(scoped.status, 200)
      assert.deepEqual(await scoped.json(), { project: 'default', data: { value: 1 } })
      for (const path of ['/local/v1/readiness', '/nodes/v1/network', '/pair/v1/offers']) {
        assert.equal((await fetch(mobileBase + path, { headers })).status, 403)
      }
      const ownerLive = new WebSocket(`${mainBase.replace('http:', 'ws:')}/api/live/ws`, {
        headers: { ...ownerHeaders, Origin: mainBase }, handshakeTimeout: 3000,
      })
      try {
        await once(ownerLive, 'open')
        const reply = once(ownerLive, 'message', { signal: AbortSignal.timeout(3000) })
        ownerLive.send(JSON.stringify({ type: 'subscribe', id: 1, subscriptions: [
          { topic: { kind: 'sessions', projectId: 'default' } },
          { topic: { kind: 'sessions', projectId: 'missing' } },
        ] }))
        const [message] = await reply
        const ack = JSON.parse(message.toString())
        assert.equal(ack.type, 'subscribed')
        assert.deepEqual(ack.added, [{ topic: { kind: 'sessions', projectId: 'default' }, reason: 'initial' }])
        assert.deepEqual(ack.rejected, [{ kind: 'sessions', projectId: 'missing' }])
      } finally { ownerLive.terminate() }
      const path = '/api/live/ws'
      const mobileUrl = mobileBase.replace('http:', 'ws:') + path
      const deadline = () => ({ signal: AbortSignal.timeout(3000) })
      const ticket = async (origin = headers.Origin) => {
        const res = await fetch(mobileBase + path, { method: 'POST', headers: { ...headers, Origin: origin }, ...deadline() })
        assert.equal(res.status, 200)
        assert.equal(res.headers.get('Access-Control-Allow-Origin'), origin)
        assert.equal(res.headers.get('Cache-Control'), 'no-store')
        const { protocol, proof } = await res.json()
        assert.equal(protocol, 'shadow.live.v1')
        assert.match(proof, /^ticket\.[0-9a-f-]{36}$/)
        return [protocol, proof] as string[]
      }
      const open = (protocols: string[], origin = headers.Origin) => new WebSocket(mobileUrl, protocols, { origin, handshakeTimeout: 3000 })
      const rejected = async (socket: WebSocket) => {
        try {
          const [, response] = await once(socket, 'unexpected-response', deadline())
          response.resume()
          assert([400, 401, 403].includes(response.statusCode))
        } finally { socket.on('error', () => {}); socket.terminate() }
      }
      assert.equal((await fetch(mobileBase + path, { method: 'POST', headers: { Origin: headers.Origin } })).status, 401)
      assert.equal((await fetch(mobileBase + path, { method: 'POST', headers: { Authorization: headers.Authorization } })).status, 403)
      assert.equal((await fetch(mobileBase + '/api/live?topics=[]', { headers })).status, 403)
      assert.equal((await fetch(mainBase + '/api/live', { headers: ownerHeaders })).status, 404)
      await rejected(new WebSocket(mobileUrl, { headers, handshakeTimeout: 3000 }))
      const first = await ticket()
      await rejected(open(first, 'https://localhost')) // valid Android origin, wrong ticket origin
      await rejected(new WebSocket(mainBase.replace('http:', 'ws:') + path, first, { origin: headers.Origin }))
      const live = open(first)
      try {
        await once(live, 'open', deadline())
        assert.equal(live.protocol, 'shadow.live.v1')
        await rejected(open(first))
        const chat = { kind: 'chat', projectId: 'default', sessionId: 'web:mobile' }
        const summary = { kind: 'session-summary', projectId: 'default', scope: 'navigation' }
        const missing = { kind: 'sessions', projectId: 'missing' }
        const subscribe = once(live, 'message', deadline())
        live.send(JSON.stringify({ type: 'openConversation', id: 1, conversations: [chat],
          subscriptions: [chat, summary, missing].map(topic => ({ topic })) }))
        const ack = JSON.parse(String((await subscribe)[0]))
        assert.equal(ack.type, 'subscribed')
        assert.deepEqual(ack.rejected, [missing])
        assert.equal(ack.conversations[0].data.chat.chatId, chat.sessionId)
        assert.deepEqual(ack.projections[0].snapshot.data, { sessions: [] })
        const message = once(live, 'message', deadline())
        const update = await fetch(mobileBase + '/projects/default/api/fixture/update', { method: 'POST', headers })
        assert.equal(update.status, 200)
        assert.deepEqual(JSON.parse(String((await message)[0])).topic, chat)
      } finally { live.terminate() }
      const androidOrigin = 'https://localhost'
      const resumed = open(await ticket(androidOrigin), androidOrigin)
      try {
        await once(resumed, 'open', deadline())
        const unused = await ticket()
        const closed = once(resumed, 'close', deadline())
        assert.equal((await fetch(`${mobileBase}/mobile/v1/session`, { method: 'DELETE', headers })).status, 204)
        assert.equal((await closed)[0], 1008)
        await rejected(open(unused))
        assert.equal((await fetch(mobileBase + path, { method: 'POST', headers })).status, 401)
        assert.equal((await fetch(`${mobileBase}/api/projects`, { headers })).status, 401)
      } finally { resumed.terminate() }
    } finally {
      await runtime?.shutdown()
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})
