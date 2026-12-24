import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { testDevice } from './test-device.ts'
import { once } from 'node:events'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { request } from 'node:https'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { Hono } from 'hono'
import { ConfigSchema } from '../config/schema.ts'
import { FolderRegistry } from '../folders/registry.ts'
import { startProjectHost } from '../runtime/main/host.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { projectPaths } from '../projects/contracts.ts'
import { projectStoragePath } from '../utils/data-paths.ts'
import { JsonlSessionStore } from '../sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../sessions/session-store-sqlite.ts'
import { invite, openIdentityStore } from './store.ts'
import { startIdentity } from './server.ts'

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  server.close()
  await once(server, 'close')
  return address.port
}

test('identity cannot start on plaintext LAN or a wildcard bind', () => withTempWorkspace(async home => {
  for (const [origin, bind] of [['http://192.168.0.2:8123', '192.168.0.2'], ['https://localhost:8123', '0.0.0.0']]) {
    await assert.rejects(startIdentity(home, () => [], { SHADOW_IDENTITY_ORIGIN: origin, SHADOW_IDENTITY_BIND: bind }), /HTTPS/)
  }
  assert.equal(existsSync(join(home, 'identity')), false)
}))

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: enabling identity alongside legacy Main preserves history and isolates owner access`, async t => {
    if (spawnSync('openssl', ['version']).status !== 0) return t.skip('requires openssl to issue a disposable test certificate')
    await withTempWorkspace(async home => {
      const config = ConfigSchema.parse({ agent: { workspace: home }, channels: {}, mcp: {} })
      const port = await freePort()
      const gateway = { host: '127.0.0.1', port, launchCredential: 'synthetic-owner' }
      const start = () => startProjectHost(config, { gateway }, async (_, d) => ({
        app: new Hono(), folders: new FolderRegistry(d.home), ready: Promise.resolve(), async shutdown() {}, updateConfig() {},
      }))
      const env = { ...process.env }
      delete env.SHADOW_IDENTITY_ORIGIN
      t.mock.property(process, 'env', env)
      const db = openIdentityStore(home)
      const ticket = invite(db, 'alice')
      db.close()
      const legacy = await start()
      await legacy.shutdown()
      const migrated = openIdentityStore(home)
      try { assert.equal(migrated.prepare('SELECT initial_user FROM team_settings').get()?.initial_user, 'admin') }
      finally { migrated.close() }
      const path = projectStoragePath(projectPaths(home, 'default').home, '.sessions')
      const before = new Store(path)
      const history = [{ role: 'user', content: 'legacy-private-marker' }]
      try { await before.init(); await before.createSessionLog('original', history) } finally { before.close() }
      const tlsPort = await freePort()
      const origin = `https://127.0.0.1:${tlsPort}`
      const cert = join(home, 'test.pem'), key = join(home, 'test.key')
      const conf = join(home, 'test.cnf')
      writeFileSync(conf, '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\n')
      execFileSync('openssl', ['req', '-new', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1', '-config', conf, '-out', cert, '-keyout', key], { stdio: 'ignore' })
      Object.assign(env, { SHADOW_IDENTITY_ORIGIN: origin, SHADOW_IDENTITY_CERT: cert,
        SHADOW_IDENTITY_TLS_KEY: key, SHADOW_IDENTITY_BIND: '127.0.0.1' })
      const host = await start()
      try {
        let cookie = ''
        const send = async (action: string, data = {}, source = origin) => {
          const req = request(origin + (action ? '/identity/' + action : '/account'), { method: action ? 'POST' : 'GET',
            ca: readFileSync(cert), headers: { origin: source, cookie, 'content-type': 'application/json' } })
          const response = once(req, 'response')
          req.end(action ? JSON.stringify(data) : undefined)
          const [res] = await response
          let raw = ''
          for await (const chunk of res) raw += chunk.toString()
          assert.equal(res.headers['cache-control'], 'no-store')
          if (res.headers['set-cookie']) cookie = res.headers['set-cookie'].map((c:string) => c.split(';')[0]).join('; ')
          return { status: res.statusCode, body: action ? JSON.parse(raw) : raw }
        }
        const html = (await send('')).body
        assert.match(html, /Shadow/)
        assert.match(html, /indexedDB/)
        assert.equal((await send('challenge', {}, 'https://other.example')).status, 403)
        const device = testDevice(origin, async (action, data = {}) => {
          const result = await send(action, data)
          assert.equal(result.status, 200)
          return result.body
        })
        await device.signed('enroll', { ticket, label: 'desktop' })
        await send('logout')
        assert.equal((await send('status')).body.user, undefined)
        await device.signed('resume')
        const state = (await send('status')).body
        assert.equal(state.user, 'alice')
        assert.equal(state.portalOnly, true)
        assert.deepEqual(state.displayNames, { alice: 'alice' })
        for (const path of ['/api/team', '/projects/default/api/sessions']) {
          const req = request(origin + path, { ca: readFileSync(cert), headers: { origin, cookie } })
          const response = once(req, 'response')
          req.end()
          const [res] = await response
          res.resume()
          assert.equal(res.statusCode, 401)
        }
        assert.equal(state.projects[0].id, 'default')
        assert.ok(!JSON.stringify(state).includes('legacy-private-marker'))
        const owner = await fetch(`http://127.0.0.1:${port}/api/live/ws`, { method: 'POST', headers: { cookie } })
        assert.equal(owner.status, 401)
      } finally { await host.shutdown() }
      const after = new Store(path)
      try { await after.init(); assert.deepEqual(await Array.fromAsync(after.readSessionLog('original')), history) }
      finally { after.close() }
    })
  })
}
