import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { ConfigSchema } from '../config/schema.ts'
import { startMainRuntime } from '../runtime/main/start.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { openIdentityStore } from './store.ts'
import { TeamStore } from './team-store.ts'

async function freePort() {
  const reservation = createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const address = reservation.address()
  assert(address && typeof address !== 'string')
  await new Promise<void>(resolve => reservation.close(() => resolve()))
  return address.port
}

test('a paired owner phone survives restart without gaining write access to other members’ chats', { timeout: 45_000 }, async t => {
  await withTempWorkspace(async root => {
    const home = join(root, 'main')
    const env = { ...process.env, GITHUB_COPILOT_TOKEN_DIR: join(root, 'empty-auth') } as NodeJS.ProcessEnv
    for (const key of Object.keys(env)) if (/^SHADOW_(IDENTITY|MOBILE)_/.test(key)) delete env[key]
    const port = await freePort(), mobilePort = await freePort()
    env.SHADOW_MOBILE_ORIGIN = 'https://mobile.example.test'
    env.SHADOW_MOBILE_PORT = String(mobilePort)
    t.mock.property(process, 'env', env)
    const config = ConfigSchema.parse({ agent: { workspace: home, model: 'fixture@openai' }, channels: {}, mcp: {},
      providers: { openai: { apiKey: 'synthetic-unused', baseUrl: 'http://127.0.0.1:1/v1' } } })
    const gateway = { port, host: '127.0.0.1', launchCredential: crypto.randomUUID() }
    const start = () => startMainRuntime(config, { gateway })
    const main = `http://127.0.0.1:${port}`, phone = `http://127.0.0.1:${mobilePort}`, project = '/projects/default/api'
    let phoneToken = ''
    async function request(base: string, path: string, body?: object, status = 200, method = body ? 'POST' : 'GET') {
      const token = base === main ? gateway.launchCredential : phoneToken
      const response = await fetch(base + path, { method, signal: AbortSignal.timeout(5000),
        headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(base === phone && { Origin: 'capacitor://localhost' }),
          'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
      assert.equal(response.status, status, `${method} ${path}: ${response.status}`)
      return status === 204 ? undefined : response.json()
    }
    let runtime = await start()
    try {
      const { code } = await request(main, '/local/v1/mobile-pairing', {})
      phoneToken = (await request(phone, '/mobile/v1/pair', { code })).accessToken
      assert.ok(phoneToken)
      const { sessionId: legacy } = await request(phone, project + '/sessions', { topic: 'Legacy phone chat' })
      assert.equal((await request(main, '/api/team')).user, 'admin')
      const { sessionId: other } = await request(main, project + '/sessions', { topic: 'Assigned to another member' })
      await runtime.shutdown()

      // Recreate a pre-upgrade device-only instance with persisted history and phone pairing.
      const db = openIdentityStore(home)
      try {
        db.exec('DELETE FROM team_owners; DELETE FROM default_owner; DELETE FROM team_settings; DELETE FROM users')
        db.exec("INSERT INTO users(user) VALUES ('alice'),('bob')")
        const team = new TeamStore(db)
        team.enable('alice')
        team.claim('default', other, 'bob')
      } finally { db.close() }
      runtime = await start()
      await request(phone, '/api/projects')
      const { sessionId: current } = await request(phone, project + '/sessions', { topic: 'After team opt-in' })
      const { user, owners } = await request(main, project + '/team/state')
      assert.equal(user, 'alice')
      assert.equal(owners[legacy], 'alice')
      assert.equal(owners[current], 'alice')
      assert.equal(owners[other], 'bob')
      await request(phone, project + '/chat/session?chatId=' + encodeURIComponent(other.slice(4)))
      const denied = await request(phone, project + '/chat/send', { chatId: other.slice(4), content: '/help' }, 403)
      assert.equal(denied.error, 'conversation_read_only')
      await request(phone, project + '/chat/send', { chatId: legacy.slice(4), content: '/help' })
      await request(phone, '/mobile/v1/session', undefined, 204, 'DELETE')
      await request(phone, '/api/projects', undefined, 401)
    } finally { await runtime.shutdown() }
  })
})
