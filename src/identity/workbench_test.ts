import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { request } from 'node:https'
import { randomUUID } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { testDevice } from './test-device.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { startMainRuntime } from '../runtime/main/start.ts'
import { ConfigSchema } from '../config/schema.ts'
import { Accounts } from './accounts.ts'
import { openIdentityStore, invite } from './store.ts'

async function listen(server = createServer()) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address === 'object')
  return address.port
}
async function freePort() {
  const server = createServer()
  const port = await listen(server)
  await new Promise<void>(resolve => server.close(() => resolve()))
  return port
}

test('two HTTPS users use real Main, Project runtime, WebChannel, shared histories and independent inference', { timeout: 60_000 }, async t => {
  if (spawnSync('openssl', ['version']).status !== 0) return t.skip('requires openssl for disposable TLS fixture')
  await withTempWorkspace(async root => {
    const home = join(root, 'home')
    const env = { ...process.env, GITHUB_COPILOT_TOKEN_DIR: join(root, 'empty-auth') } as NodeJS.ProcessEnv
    for (const key of Object.keys(env)) if (/^SHADOW_(IDENTITY|MOBILE)_/.test(key)) delete env[key]
    t.mock.property(process, 'env', env)
    const prompts: string[] = []
    const model = createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      if (!body) { res.end('{"data":[{"id":"fixture"}]}'); return }
      prompts.push(body)
      const payload = JSON.parse(body)
      const settle = payload.tools?.some((tool: any) => tool.function?.name === 'write') &&
        !payload.messages.some((message: any) => message.role === 'tool')
      const message = settle ? { role: 'assistant', content: null, tool_calls: [{ id: 'settle', index: 0, type: 'function',
        function: {name:'write', arguments: JSON.stringify({path:'v:sessions/self.json',content:'{"completed":true}'})} }] }
        : { role: 'assistant', content: 'test-reply' }
      const finish_reason = settle ? 'tool_calls' : 'stop'
      const answer = { id: 'synthetic', model: 'fixture', choices: [{ index: 0, message, finish_reason }] }
      if (payload.stream) {
        res.setHeader('Content-Type', 'text/event-stream')
        res.end(`data: ${JSON.stringify({ ...answer, choices: [{index:0,delta:message,finish_reason}] })}\n\ndata: [DONE]\n\n`)
      } else { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(answer)) }
    })
    const modelPort = await listen(model)
    t.after(() => { model.close(); model.closeAllConnections() })
    const config = ConfigSchema.parse({ agent: { workspace: home, model: 'fixture@openai' }, network: {proxyEnabled:false},
      providers: { openai: { apiKey: 'synthetic-unused-key', baseUrl: `http://127.0.0.1:${modelPort}/v1` } }, channels: {}, mcp: {} })
    const gateway = { host: '127.0.0.1', port: await freePort(), launchCredential: randomUUID() }
    const prefix = '/projects/default/api'
    const legacy = await startMainRuntime(config, { gateway })
    let oldId: string
    try {
      const created = await fetch(`http://127.0.0.1:${gateway.port}${prefix}/sessions`, { method: 'POST',
        headers: { authorization: `Bearer ${gateway.launchCredential}`, 'content-type': 'application/json' }, body: JSON.stringify({topic:'legacy topic'}) })
      assert.equal(created.status, 200)
      oldId = (await created.json()).sessionId
    } finally { await legacy.shutdown() }
    const origin = `https://127.0.0.1:${await freePort()}`
    const cert = join(root, 'cert.pem'), key = join(root, 'tls.pem'), conf = join(root, 'cert.cnf')
    writeFileSync(conf, '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\n')
    execFileSync('openssl', ['req','-new','-x509','-nodes','-newkey','rsa:2048','-days','1','-config',conf,'-out',cert,'-keyout',key], { stdio: 'ignore' })
    Object.assign(env, { SHADOW_IDENTITY_ORIGIN: origin, SHADOW_IDENTITY_CERT: cert, SHADOW_IDENTITY_TLS_KEY: key })
    const db = openIdentityStore(home)
    const accounts = new Accounts(db, origin, () => [])
    async function enroll(user: string) {
      let cookie = ''
      const device = testDevice(origin, async (action, data = {}) => {
        const result = await accounts.handle(action, data, cookie)
        if (result.cookies) cookie = result.cookies[0].split(';')[0]
        return result.body
      })
      await device.signed('enroll', {ticket: invite(db, user), label: 'test'})
      return cookie
    }
    const alice = await enroll('alice'), bob = await enroll('bob')
    db.close()
    const host = await startMainRuntime(config, { gateway })
    try {
      const send = async (cookie: string, path: string, data?: object, expected = 200) => {
        const req = request(origin + path, { ca: readFileSync(cert), method: data ? 'POST' : 'GET', signal: AbortSignal.timeout(15000),
          headers: { origin, cookie, 'content-type': 'application/json' } })
        const response = once(req, 'response')
        req.end(data ? JSON.stringify(data) : undefined)
        const [res] = await response
        let body = ''
        for await (const chunk of res) body += chunk.toString()
        if (expected === 0) { assert.ok([200,403].includes(res.statusCode)); return res.statusCode }
        assert.equal(res.statusCode, expected, `${path}: ${res.statusCode}`)
        return path === '/' ? body : JSON.parse(body)
      }
      await send('', '/api/team', undefined, 401)
      const account = await send(alice, '/api/team')
      assert.equal(account.user, 'alice')
      assert.equal(account.initialUser, 'admin')
      assert.equal(account.legacyOwner, false)
      assert.equal(account.portalUsers, undefined)
      assert.deepEqual(account.profile, { displayName: 'alice', completed: true })
      assert.deepEqual(account.displayNames, { admin: 'admin', alice: 'alice', bob: 'bob' })
      if (existsSync('app/dist/index.html')) assert.match(await send(bob, '/'), /name="shadow-team"/)
      await send(bob, '/api/live/ws', {}, 403)
      await send(bob, '/api/credentials/key', {}, 403)
      await send(bob, '/api/projects')
      await send(bob, `${prefix}/knowledge`)
      const directory = join(root, 'shared')
      mkdirSync(directory)
      const { folder } = await send(alice, `${prefix}/folders/register`, {path:directory})
      const list = await send(bob, `${prefix}/folders`)
      assert.ok(list.folders.some((f: {id:string}) => f.id === folder.id))
      const created = await send(bob, `${prefix}/folders/${folder.id}/sessions`, {})
      const state = `${prefix}/team/state`
      assert.equal((await send(alice, state)).owners[created.sessionId], 'bob')
      await send(alice, `${prefix}/chat/send`, {chatId:created.chatId,content:'not mine'}, 403)
      assert.equal((await send(bob, state)).owners[oldId], 'admin')
      const chat = `${prefix}/chat/send`
      await send(bob, chat, {chatId:oldId.slice(4),content:'no'}, 403)
      const fresh = `chat-${randomUUID()}`
      const race = await Promise.all([alice, bob].map(cookie => send(cookie, chat, {chatId:fresh,content:'/help'}, 0)))
      assert.deepEqual([...race].sort(), [200, 403])
      const winner = race[0] === 200 ? 'alice' : 'bob'
      assert.equal((await send(alice, state)).owners[`web:${fresh}`], winner)
      await send(winner === 'alice' ? bob : alice, chat, {chatId:fresh,content:'/help'}, 403)
      const a = (await send(alice, `${prefix}/sessions`, {topic:'Alice team topic'})).sessionId
      const b = (await send(bob, `${prefix}/sessions`, {topic:'Bob team topic'})).sessionId
      const chatId = a.slice(4)
      const topics = [{ kind: 'chat', projectId: 'default', sessionId: a }]
      const feed = request(`${origin}/api/live?topics=${encodeURIComponent(JSON.stringify(topics))}`, {
        ca: readFileSync(cert), headers: { cookie: bob, origin }, signal: AbortSignal.timeout(10_000),
      })
      const opened = once(feed, 'response')
      feed.end()
      const [stream] = await opened
      assert.equal(stream.statusCode, 200)
      const result = await send(alice, `${prefix}/chat/message`, {chatId, content:'alice-only-marker selected-excerpt', timeoutMs:10000})
      assert.match(result.content, /test-reply/)
      let frames = ''
      for await (const chunk of stream) {
        frames += chunk.toString()
        if (frames.includes('test-reply')) break
      }
      assert.match(frames, /test-reply/)
      const shared = await send(bob, `${prefix}/sessions/${encodeURIComponent(a)}`)
      assert.match(JSON.stringify(shared), /alice-only-marker/)
      assert.match(JSON.stringify(await send(bob, `${prefix}/sessions/discover`)), /Alice team topic/)
      for (const extra of [{}, {delivery:'queue'}, {senderId:'alice'}, {retry:true}]) {
        await send(bob, chat, {chatId,content:'foreign input',...extra}, 403)
      }
      await send(bob, `${prefix}/chat/message`, {chatId,content:'foreign input'}, 403)
      const reply = await send(bob, `${prefix}/chat/message`, {chatId:b.slice(4),content:'> selected-excerpt\nBob-followup-marker', timeoutMs:10000})
      assert.match(reply.content, /test-reply/)
      const own = prompts.find(p => p.includes('Bob-followup-marker'))
      assert.ok(own && own.includes('selected-excerpt') && !own.includes('alice-only-marker'))
      const ownership = (await send(alice, state)).owners
      assert.equal(ownership[a], 'alice'); assert.equal(ownership[b], 'bob')
      await send(bob, state, {sessionId:a,readAt:100,following:true})
      assert.deepEqual((await send(bob, state)).personal[a], {readAt:100,following:true})
      assert.equal((await send(alice, state)).personal[a], undefined)
      await send(bob, '/identity/subscribe', {id:'default',subscribed:true})
      assert.equal((await send(bob, '/api/team')).projects[0].subscribed, true)
      assert.equal((await send(alice, '/api/team')).projects[0].subscribed, false)
      await send(bob, '/identity/logout', {})
      await send(bob, state, undefined, 401)
    } finally { await host.shutdown() }
  })
})
