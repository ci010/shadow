import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, verify } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { BotSensitiveCache, type SensitiveSdkOptions } from './sensitive.ts'
import { executeBotTool, type ExecuteBotToolOptions } from './tool-runtime.ts'
import { botFiles } from './sdk-test-fixture.ts'
import { parseBot } from './sdk.ts'
import { CredentialStore } from '../credentials/store.ts'
import { CredentialRequests } from '../credentials/requests.ts'
import { isCredentialInput } from '../credentials/request-contract.ts'
import { CapabilityBroker, CapabilityError } from '../execution/grants.ts'
import type { CapabilityGrant } from '../execution/grant-contract.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { BotDeployments } from './deployments.ts'
import { DirectoryBots } from './runtime.ts'
import type { ExecutionContext } from '../tools/context.ts'

const source = (body: string) => `import {defineTool} from 'shadow/sdk'; export default defineTool({async execute(args, ctx) { ${body} }});`
function options(body: string, extra: Partial<ExecuteBotToolOptions> = {}): ExecuteBotToolOptions {
  return { files: botFiles(source(body), {  tools: [{ name: 'custom_tool', description: 'Auth', parameters: { type: 'object' }, module: 'tools/main.ts' }] }),
    tool: 'custom_tool', args: {}, allowedTools: ['custom_tool'], authorize() {}, signal: new AbortController().signal, ...extra }
}
function sdk(extra: Partial<SensitiveSdkOptions> = {}): SensitiveSdkOptions {
  return { projectId: 'p', botId: 'b', revision: 'v1', bindingKey: 'one',

    resolveSecret: async () => 'synthetic-private', credentialEpoch: async () => 'version-one', cache: new BotSensitiveCache(), ...extra }
}

test('synthetic PEM survives private-entry/store path, same-value replacement changes epoch, headers remain single-line', async () => {
  await withTempWorkspace(async dir => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    assert.equal(isCredentialInput(pem), true)
    const store = new CredentialStore(dir)
    const requests = new CredentialRequests({ projectId: 'p', credentials: store })
    const waiting = requests.request({ name: 'key', purpose: 'Synthetic test' }, new AbortController().signal, 'web:owner')
    requests.submit(requests.pending()!.id, pem)
    assert.equal((await waiting).status, 'saved')
    assert.equal(new CredentialStore(dir).resolve('key'), pem)
    const version = store.version('key'); store.put('key', pem); assert.notEqual(store.version('key'), version)
    for (const invalid of ['header\ninjection', 'bad\rvalue', 'a\0b', '-----BEGIN PRIVATE KEY-----\nnot-a-key\n-----END PRIVATE KEY-----']) assert.throws(() => store.put('bad', invalid))
    const broker = new CapabilityBroker({ projectId: 'p', directory: join(dir, 'receipts'), resolveSecret: async () => pem, canDeliver: () => false, deliver: async () => null, request: async () => assert.fail('must not send PEM header') })
    await assert.rejects(broker.execute({ id: 'legacy-signal', kind: 'http', origin: 'https://api.example.com', routes: [{ method: 'GET', path: '/x' }], credential: { secretRef: 'key', header: 'Authorization', prefix: '' } }, { method: 'GET', path: '/x' }, { sessionId: 's', inputId: 'i', toolCallId: 't', bindingKey: 'b', revision: 'v', signal: new AbortController().signal, assertCurrent() {} }))
  })
})

test('real child signs JWT, fixed mock exchange uses broker grants, concurrent cache hit and rotation; no token receipt or output', async () => {
  await withTempWorkspace(async dir => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const store = new CredentialStore(join(dir, 'credentials')); store.put('github-app-key', pem)
    let exchanges = 0, business = 0
    const cache = new BotSensitiveCache()
    const services: Record<string, CapabilityGrant> = {
      exchange: { id: 'exchange', kind: 'http', origin: 'https://api.github.com', allowedHeaders: ['authorization'], sensitiveResponse: true, routes: [{ method: 'POST', path: '/app/installations/67890/access_tokens', effect: 'read', bodySchema: { type: 'object', additionalProperties: false, required: ['repositories', 'permissions'], properties: { repositories: { const: ['example-repo'] }, permissions: { const: { issues: 'read' } } } } }] },
      issues: { id: 'issues', kind: 'http', origin: 'https://api.github.com', allowedHeaders: ['authorization'], routes: [{ method: 'GET', path: '/repos/example-owner/example-repo/issues' }] },
    }
    const broker = new CapabilityBroker({ projectId: 'p', directory: join(dir, 'receipts'), resolveSecret: async () => undefined, deliver: async () => null, canDeliver: () => false,
      request: async (target, init) => {
        const auth = (init!.headers as Record<string, string>).authorization
        if (String(target).endsWith('/access_tokens')) {
          exchanges++
          const jwt = auth.slice(7); const parts = jwt.split('.')
          assert.equal(parts.length, 3)
          assert.equal(verify('RSA-SHA256', Buffer.from(parts.slice(0, 2).join('.')), publicKey, Buffer.from(parts[2], 'base64url')), true)
          const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString())
          assert.equal(claims.iss, '12345'); assert.ok(claims.exp - claims.iat <= 600)
          assert.deepEqual(JSON.parse(init!.body as string), { repositories: ['example-repo'], permissions: { issues: 'read' } })
          return Response.json({ token: 'synthetic-installation-token', expires_at: new Date(Date.now() + 3_600_000).toISOString() })
        }
        business++; assert.equal(auth, 'Bearer synthetic-installation-token')
        return Response.json({ ok: true, accidentalEcho: 'synthetic-installation-token' })
      } })
    const example = await readFile(new URL('../skills/builtin/bot-sdk/resources/github-app/github-app.ts.txt', import.meta.url), 'utf8')
    const input = options('', {
      sensitive: sdk({ resolveSecret: async ref => store.resolve(ref), credentialEpoch: async () => JSON.stringify(store.names().map(ref => [ref,store.version(ref)])), cache }),
      sensitiveService: name => name === 'exchange',
      services: async (name, value, signal, sanitize) => broker.execute(services[name], value, { sessionId: 's', inputId: 'i', toolCallId: 't', bindingKey: 'one', revision: 'v1', signal, assertCurrent() {}, sanitizeResponse: sanitize }),
    })
    input.files['tools/main.ts'] = example
    const result = await Promise.all([executeBotTool(input), executeBotTool(input), executeBotTool(input)])
    assert.equal(exchanges, 1); assert.equal(business, 3)
    for (const item of result) assert.deepEqual(item, { status: 200, body: { ok: true, accidentalEcho: '[REDACTED]' } })
    assert.equal((await readdir(dir)).includes('receipts'), false, 'acquisition and unkeyed GET never persist token responses')
    store.put('github-app-key', pem)
    await executeBotTool(input); assert.equal(exchanges, 2, 'identical credential bytes re-saved still rotate cache namespace')
  })
})

test('any known Project secret ref is usable without module declarations; ordinary outputs redact leaks', async () => {
  let reads = 0
  const sensitive = sdk({ resolveSecret: async ref => { reads++; return ref === 'another-known-ref' ? 'synthetic-private' : undefined } })
  await assert.rejects(executeBotTool(options("return ctx.secrets.get('another-known-ref')")))
  assert.equal(await executeBotTool(options("return ctx.secrets.get('another-known-ref')", {sensitive})), '[REDACTED]')
  assert.equal(reads, 1)
  const observed: unknown[] = []
  const result = await executeBotTool(options(`const value = await ctx.secrets.get('another-known-ref'); await ctx.log.info(value); await ctx.storage.set('x',{value}); return {value};`, {
    sensitive, log: async (_level, message) => { observed.push(message) }, storage: async (_op, input) => { observed.push(input.value); return null },
  }))
  assert.deepEqual(result, { value: '[REDACTED]' }); assert.deepEqual(observed, ['[REDACTED]', { value: '[REDACTED]' }])
})

test('cache TTL/early refresh, partition, invalidation, credential deletion and revoked hits are enforced', async () => {
  let now = 0, version: string | undefined = 'v1', loads = 0
  const cache = new BotSensitiveCache(() => now)
  const sensitive = sdk({ cache, credentialEpoch: async () => { if (!version) throw new Error("credential deleted"); return version } })
  const run = (scope = sensitive) => executeBotTool(options(`return ctx.sensitiveCache.getOrCreate('x',{ttlMs:100,refreshBeforeMs:20},async()=>{await ctx.services.call('exchange',{}); return {token:'secret-token'};});`, { sensitive: scope, services: async () => { loads++; return null } }))
  await run(); await run(); assert.equal(loads, 1)
  now = 80; await run(); assert.equal(loads, 2)
  for (const variation of [{ projectId: 'other' }, { botId: 'other' }, { bindingKey: 'other' }, { revision: 'other' }]) await run({ ...sensitive, ...variation })
  assert.equal(loads, 6)
  version = 'v2'; await run(); assert.equal(loads, 7)
  version = undefined; await assert.rejects(run()); assert.equal(loads, 7)
  version = 'v2'
  await executeBotTool(options("await ctx.sensitiveCache.invalidate('x'); return true", { sensitive }))
  await run(); assert.equal(loads, 8)
  let authorized = true
  await assert.rejects(executeBotTool(options("await ctx.services.call('revoke',{}); return ctx.sensitiveCache.get('x')", { sensitive,
    authorize: () => { if (!authorized) throw new Error('revoked') }, services: async () => { authorized = false; return null } })))
})

test('singleflight owner abort releases waiters, failed factory does not cache, caller timeout cancels child', async () => {
  const sensitive = sdk(), controller = new AbortController()
  let started!: () => void
  const active = new Promise<void>(resolve => { started = resolve })
  const body = "return ctx.sensitiveCache.getOrCreate('x',{ttlMs:1000},async()=>ctx.services.call('exchange',{}));"
  const owner = executeBotTool(options(body, { sensitive, signal: controller.signal, services: async (_name, _input, signal) => {
    started(); return await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }))
  } }))
  const rejected = assert.rejects(owner, /abort/i)
  await active
  const waiter = executeBotTool(options(body, { sensitive, services: async () => 'second-owner-value' }))
  controller.abort(); await rejected
  assert.equal(await waiter, '[REDACTED]')
  await assert.rejects(executeBotTool(options("return ctx.sensitiveCache.getOrCreate('failed',{ttlMs:1000},async()=>{throw new Error('private')})", { sensitive })))
  assert.equal(await executeBotTool(options("return ctx.sensitiveCache.get('failed')", { sensitive })), null)
  await assert.rejects(executeBotTool(options("return ctx.sensitiveCache.getOrCreate('timeout',{ttlMs:1000},async()=>{while(true){}})", { sensitive, timeoutMs: 200 })), /timed out/)
  assert.equal(await executeBotTool(options("return ctx.sensitiveCache.getOrCreate('timeout',{ttlMs:1000},async()=>1)", { sensitive })), 1)
})

test('BOT rejects legacy credential with migration instructions; Directory binding controls raw secret authority', async () => {
  const binding = { platform: 'qq', botInstanceId: 'c', conversationId: 'g', tools: ['custom_tool'] }
  assert.throws(() => parseBot(botFiles('', { bindings: [{ ...binding, grants: [{ id: 'api', kind: 'http', origin: 'https://api.example.com', routes: [{ method: 'GET', path: '/x' }], credential: { secretRef: 'key', header: 'Authorization', prefix: '' } }] }] })), /Legacy BOT SDK authorization was removed/)
  await withTempWorkspace(async dir => {
    const deployments = new BotDeployments({ projectId: 'p', directory: join(dir, 'bots'), runGit: async () => { throw new Error('bounded') } })
    const bots = new DirectoryBots(deployments)
    let reads = 0
    bots.setSecretResolver(async () => { reads++; return 'private' }, async () => 'v1')
    const files = options("const secret=await ctx.secrets.get('key'); return {ok:secret.length>0}").files
    const config = JSON.parse(files['bot.json']); config.bindings = [{ ...binding }, { ...binding, conversationId: 'other' }]; files['bot.json'] = JSON.stringify(config)
    await deployments.deploy({ id: 'demo', source: { folderId: '00000000-0000-4000-8000-000000000001', directory: '' }, ...deployments.freeze(files) })
    const revision = deployments.read('demo')!.deployment.revision
    const context = (conversationId: string, projectId = 'p') => ({ projectId, sessionId: 'channel-session', channelAddress: { projectId, platform: 'qq', botInstanceId: 'c', conversationId }, messageId: 'input', signal: new AbortController().signal }) as ExecutionContext
    assert.deepEqual(await bots.execute('demo', revision, ['custom_tool'], 'custom_tool', {}, context('g')), { ok: true })
    assert.deepEqual(await bots.execute('demo', revision, ['custom_tool'], 'custom_tool', {}, context('other')), {ok:true})
    for (const ctx of [context('missing'), context('g', 'foreign')]) await assert.rejects(bots.execute('demo', revision, ['custom_tool'], 'custom_tool', {}, ctx))
    assert.equal(reads, 2)
    bots.setExecutionPolicy(() => ({ enabled: false, generation: '' }))
    await assert.rejects(bots.execute('demo', revision, ['custom_tool'], 'custom_tool', {}, context('g')))
  })
})

test('401 status reaches SDK without diagnostics so script invalidates cache without replaying request', async () => {
  const sensitive = sdk(); let calls = 0
  const result = await executeBotTool(options(`await ctx.sensitiveCache.set('token','sensitive',{ttlMs:1000}); try { await ctx.services.call('issues',{}); } catch(error) { if(error.status===401) await ctx.sensitiveCache.invalidate('token'); return {status:error.status,cached:await ctx.sensitiveCache.get('token')}; }`, {
    sensitive, services: async () => { calls++; throw new CapabilityError('http_status', 'PRIVATE_DIAGNOSTIC', 401, { source: 'untrusted-http-response', message: 'SECRET_RESPONSE', headers: {}, truncated: false }) },
  }))
  assert.deepEqual(result, { status: 401, cached: null }); assert.equal(calls, 1)
})

test('static API-key, unprefixed Authorization and Bearer configurations use the same SDK secret/header path', async () => {
  await withTempWorkspace(async dir => {
    for (const [header, prefix] of [['x-api-key', ''], ['authorization', ''], ['authorization', 'Bearer ']]) {
      let calls = 0
      const grant: CapabilityGrant = { id: 'api', kind: 'http', origin: 'https://api.example.com', allowedHeaders: [header], routes: [{ method: 'GET', path: '/items' }] }
      const broker = new CapabilityBroker({ projectId: 'p', directory: dir, resolveSecret: async () => assert.fail('BOT path must never use static injection'), canDeliver: () => false, deliver: async () => null,
        request: async (_url, init) => { calls++; assert.equal((init!.headers as Record<string, string>)[header], prefix + 'synthetic-private'); return Response.json({ ok: true }) } })
      const result = await executeBotTool(options(`const key = await ctx.secrets.get('key'); return ctx.services.call('api',{method:'GET',path:'/items',headers:{${JSON.stringify(header)}:${JSON.stringify(prefix)}+key}})`, {
        sensitive: sdk(), services: async (_name, input, signal, sanitize) => broker.execute(grant, input, { sessionId: 's', inputId: 'i', toolCallId: 't', bindingKey: 'b', revision: 'v', signal, assertCurrent() {}, sanitizeResponse: sanitize }),
      }))
      assert.deepEqual(result, { status: 200, body: { ok: true } }); assert.equal(calls, 1)
    }
  })
})

test('cache entry module isolation and rotation during a singleflight acquisition fail closed', async () => {
  const sensitive = sdk({ })
  await executeBotTool(options("await ctx.sensitiveCache.set('x','first-module-value',{ttlMs:1000}); return true", { sensitive }))
  const alternate = options("return ctx.sensitiveCache.get('x')", { sensitive })
  const config = JSON.parse(alternate.files['bot.json']); config.tools[0].module = 'tools/other.ts'; alternate.files['bot.json'] = JSON.stringify(config)
  alternate.files['tools/other.ts'] = alternate.files['tools/main.ts']
  assert.equal(await executeBotTool(alternate), null)
  let version = 'one', started!: () => void, finish!: () => void
  const active = new Promise<void>(resolve => { started = resolve }); const pending = new Promise<void>(resolve => { finish = resolve })
  const changing = { ...sensitive, credentialEpoch: async () => { if (!version) throw new Error("credential deleted"); return version } }
  const running = executeBotTool(options("return ctx.sensitiveCache.getOrCreate('rotating',{ttlMs:1000},async()=>ctx.services.call('exchange',{}))", {
    sensitive: changing, services: async () => { started(); await pending; return 'old-token' },
  }))
  const rejected = assert.rejects(running)
  await active; version = 'two'; finish(); await rejected
  assert.equal(await executeBotTool(options("return ctx.sensitiveCache.get('rotating')", { sensitive: changing })), null)
})

test('the shipped disabled GitHub App package is parseable and contains exact acquisition/body limits', async () => {
  const files = Object.fromEntries(await Promise.all(['BOT.md', 'bot.json', 'github-app.ts'].map(async name => [name, await readFile(new URL(`../skills/builtin/bot-sdk/resources/github-app/${name === 'github-app.ts' ? name + '.txt' : name}`, import.meta.url), 'utf8')])) )
  const bot = parseBot(files)
  assert.equal(bot.bindings[0].enabled, false); assert.deepEqual(bot.subscriptions, [])
  assert.equal(bot.bindings[0].services[0].kind, 'http')
  assert.match(files['github-app.ts'], /ctx.crypto.sign/)
})

test('cache bounds and Project disposal clear values, reject pending waiters and prevent refill', async () => {
  const cache = new BotSensitiveCache(Date.now, 1), signal = new AbortController().signal
  const first = await cache.call('scope', 'acquire', { key: 'one' }, signal) as { owner: string }
  await assert.rejects(cache.call('scope', 'acquire', { key: 'two' }, signal), /busy/)
  const waiting = cache.call('scope', 'acquire', { key: 'one' }, signal)
  const rejected = assert.rejects(waiting, /closed/)
  cache.close(); await rejected
  await assert.rejects(cache.call('scope', 'set', { key: 'one', owner: first.owner, value: 'private', ttlMs: 1000 }, signal), /closed/)
  const open = new BotSensitiveCache()
  for (const input of [{ key: 'a', value: 'x', ttlMs: 0 }, { key: 'a', value: 'x', ttlMs: 3_600_001 }, { key: 'a', value: 'x', ttlMs: 1000, refreshBeforeMs: 1000 }, { key: 'a', value: 'x'.repeat(65_537), ttlMs: 1000 }])
    await assert.rejects(open.call('scope', 'set', input, signal))
})

test('same-token reacquisition stays raw inside the authorized SDK while all ordinary sinks remain filtered', async t => {
  for (const mode of ['repeat-exchange', 'cache-hit-invalidate'] as const) await t.test(mode, async () => {
    await withTempWorkspace(async dir => {
      const token = 'synthetic-repeated-token'
      let exchanges = 0, business = 0
      const observed: unknown[] = []
      const services: Record<string, CapabilityGrant> = {
        exchange: { id: 'exchange', kind: 'http', origin: 'https://api.example.com', sensitiveResponse: true, allowedHeaders: ['authorization'], routes: [{ method: 'POST', path: '/token', effect: 'read' }] },
        issues: { id: 'issues', kind: 'http', origin: 'https://api.example.com', routes: [{ method: 'POST', path: '/business' }] },
      }
      const broker = new CapabilityBroker({ projectId: 'p', directory: join(dir, 'receipts'), resolveSecret: async () => undefined, deliver: async () => null, canDeliver: () => false,
        request: async target => {
          if (String(target).endsWith('/token')) { exchanges++; return Response.json({ token }) }
          business++; return Response.json({ accidentalEcho: token })
        },
      })
      const sensitive = sdk()
      const extra: Partial<ExecuteBotToolOptions> = {
        sensitive, sensitiveService: name => name === 'exchange',
        services: async (name, value, signal, sanitize) => broker.execute(services[name], value, { sessionId: 's', inputId: 'i', toolCallId: 't', bindingKey: 'one', revision: 'v1', signal, assertCurrent() {}, sanitizeResponse: sanitize }),
        log: async (_level, message) => { observed.push(message) },
        storage: async (_operation, input) => { observed.push(input.value); return null },
      }
      // Echoing an input header is also valid raw acquisition data; it must not be
      // redacted by transport-level filtering before the SDK receives it.
      const acquire = `const acquire = async () => (await ctx.services.call('exchange', {method:'POST',path:'/token',headers:{authorization:'Bearer ${token}'}})).body.token;`
      const cached = `ctx.sensitiveCache.getOrCreate('repeated',{ttlMs:60000},acquire)`
      if (mode === 'cache-hit-invalidate') {
        assert.deepEqual(await executeBotTool(options(`${acquire} await ${cached}; return {primed:true};`, extra)), { primed: true })
        assert.equal(exchanges, 1)
        assert.equal((await readdir(dir)).includes('receipts'), false, 'acquisition alone never creates a receipt directory')
      }
      const calls = mode === 'repeat-exchange'
        ? 'const first = await acquire(); const second = await acquire();'
        : `const first = await ${cached}; await ctx.sensitiveCache.invalidate('repeated'); const second = await ${cached};`
      const result = await executeBotTool(options(`${acquire} ${calls}
        await ctx.log.info(second); await ctx.storage.set('ordinary',second);
        const business = await ctx.services.call('issues',{method:'POST',path:'/business',body:{},idempotencyKey:'stable'});
        return {same:first===second,secondWasRedacted:second==='[REDACTED]',first,second,business};`, extra))
      assert.deepEqual(result, { same: true, secondWasRedacted: false, first: '[REDACTED]', second: '[REDACTED]', business: { status: 200, body: { accidentalEcho: '[REDACTED]' } } })
      assert.equal(exchanges, 2, 'cache-hit mode must hit the warmed cache before invalidating and reacquiring')
      assert.equal(business, 1)
      assert.deepEqual(observed, ['[REDACTED]', '[REDACTED]'])
      const receipts = (await readdir(join(dir, 'receipts'))).filter(name => name.endsWith('.json'))
      assert.equal(receipts.length, 1, 'only the business mutation has a receipt')
      assert.doesNotMatch(await readFile(join(dir, 'receipts', receipts[0]), 'utf8'), /synthetic-repeated-token/)
    })
  })
})


test('owner read runner has no channel actor and filters actual broker authority before callbacks', async () => {
  await withTempWorkspace(async dir => {
    let requests = 0
    const broker = new CapabilityBroker({projectId:'p',directory:join(dir,'receipts'),resolveSecret:async()=>undefined,canDeliver:()=>false,deliver:async()=>null,request:async()=>{requests++;return Response.json({ok:true})}})
    const deployments = new BotDeployments({directory:join(dir,'deployments'),projectId:'p',runGit:async()=>{throw new Error('No git')}})
    const runtime = new DirectoryBots(deployments,broker)
    const files = botFiles(source(`return await ctx.services.call('api',args)`),{tools:[{name:'custom_tool',description:'Read',parameters:{type:'object'},module:'tools/main.ts'}],bindings:[{platform:'qq',botInstanceId:'bot',conversationId:'group:one',enabled:false,tools:['custom_tool'],services:[{id:'api',kind:'http',origin:'https://example.com',routes:[{method:'GET',path:'/read'},{method:'POST',path:'/token',effect:'read'},{method:'POST',path:'/write'}]}]}]})
    const frozen = deployments.freeze(files)
    const {conversationBindingKey} = await import('./contracts.ts')
    const selected = parseBot(files).bindings[0]!
    assert.notEqual(selected.platform,'discord')
    if (selected.platform === 'discord') throw new Error('Expected QQ fixture')
    const key = conversationBindingKey(selected)
    const context = {projectId:'p',sessionId:'web:owner',channel:'web',signal:new AbortController().signal} as ExecutionContext
    const sourceScope = frozen.files
    const run = (args:Record<string,unknown>) => runtime.runOwnerReadTool('demo',frozen.revision,key,'custom_tool',args,context,sourceScope)
    await assert.rejects(run({}), 'configured service still requires method/path input')
    const unknown = deployments.freeze({...files,'tools/main.ts':source(`return ctx.services.call('not-configured',{method:'GET',path:'/read'})`)})
    await assert.rejects(runtime.runOwnerReadTool('demo',unknown.revision,key,'custom_tool',{},context,unknown.files))
    assert.equal(requests,0)
    assert.deepEqual(await run({method:'GET',path:'/read'}),{status:200,body:{ok:true}})
    assert.deepEqual(await run({method:'POST',path:'/token'}),{status:200,body:{ok:true}})
    await assert.rejects(run({method:'POST',path:'/write'}))
    await assert.rejects(run({method:'GET',path:'/read',idempotencyKey:'forbidden'}))
    assert.equal(requests,2)
    await assert.rejects(runtime.runOwnerReadTool('demo','stale',key,'custom_tool',{},context,sourceScope),/source revision changed/)
    await assert.rejects(runtime.runOwnerReadTool('demo',frozen.revision,'foreign','custom_tool',{},context,sourceScope),/frozen binding/)
    await assert.rejects(runtime.runOwnerReadTool('demo',frozen.revision,key,'custom_tool',{}, {...context,projectId:'foreign'},sourceScope),/Project/)
    for (const body of [
      `return await ctx.send.call({text:'no'})`,
      `return await ctx.work.call({})`,
      `return await ctx.storage.get('no')`,
      `return await ctx.storage.set('no',{})`,
    ]) {
      const next = deployments.freeze({...files,'tools/main.ts':source(body)})
      await assert.rejects(runtime.runOwnerReadTool('demo',next.revision,key,'custom_tool',{},context,next.files))
    }
    await assert.rejects(runtime.runOwnerReadTool('demo',frozen.revision,key,'custom_tool',{}, {...context,signal:AbortSignal.abort()},sourceScope), /abort/i)
    assert.equal(requests,2)
    assert.equal(deployments.list().length,0)
    runtime.disposeSensitiveCache()
  })
})

test('unpublished owner source signs JWT and keeps its snapshot across mock HTTP RPCs despite draft mutation', async () => {
  await withTempWorkspace(async dir => {
    const {privateKey,publicKey} = generateKeyPairSync('rsa',{modulusLength:2048})
    const pem = privateKey.export({type:'pkcs8',format:'pem'}).toString()
    let calls = 0
    let mutateDraft = () => {}
    const broker = new CapabilityBroker({projectId:'p',directory:join(dir,'receipts'),resolveSecret:async()=>undefined,canDeliver:()=>false,deliver:async()=>null,request:async(_url,init)=>{
      calls++
      const jwt = (init!.headers as Record<string,string>).authorization.slice(7)
      const parts = jwt.split('.')
      assert.equal(verify('RSA-SHA256',Buffer.from(parts.slice(0,2).join('.')),publicKey,Buffer.from(parts[2],'base64url')),true)
      mutateDraft()
      return Response.json({ok:true})
    }})
    const deployments = new BotDeployments({directory:join(dir,'deployments'),projectId:'p'})
    const runtime = new DirectoryBots(deployments,broker)
    runtime.setSecretResolver(async()=>pem,async()=> 'v1')
    const files = botFiles(source(`const key = await ctx.secrets.get('key'); const unsigned = 'eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJmaXh0dXJlIn0'; const jwt = unsigned + '.' + await ctx.crypto.sign({algorithm:'RS256',privateKey:key,data:unsigned}); await ctx.services.call('api',{method:'GET',path:'/read',headers:{authorization:'Bearer '+jwt}}); return await ctx.services.call('api',{method:'GET',path:'/read',headers:{authorization:'Bearer '+jwt}})`),{
      tools:[{name:'custom_tool',description:'Read',parameters:{type:'object'},module:'tools/main.ts'}],bindings:[{platform:'qq',botInstanceId:'fixture',conversationId:'group:fixture',enabled:false,tools:['custom_tool'],services:[{id:'api',kind:'http',origin:'https://example.com',allowedHeaders:['authorization'],routes:[{method:'GET',path:'/read'}]}]}]})
    const frozen = deployments.freeze(files)
    const {conversationBindingKey} = await import('./contracts.ts')
    const binding = parseBot(files).bindings[0]!
    const key = binding.platform === 'discord' ? binding.id : conversationBindingKey(binding)
    const context = {projectId:'p',sessionId:'web:owner',channel:'web',signal:new AbortController().signal} as ExecutionContext
    // Mutate the caller's source record during the first mocked RPC. The
    // runner copied it at entry and must use that snapshot for the second RPC.
    const draft = {...frozen.files}
    mutateDraft = () => { draft['tools/main.ts'] = 'invalid changed draft' }
    const run = () => runtime.runOwnerReadTool('demo',frozen.revision,key,'custom_tool',{},context,draft)
    assert.deepEqual(await run(),{status:200,body:{ok:true}})
    assert.equal(calls,2)
    await assert.rejects(run(),/source revision changed/)
    assert.equal(deployments.list().length,0)
    runtime.disposeSensitiveCache()
  })
})

test('nested helpers import the same SDK and use entry context without capability lists', async () => {
  const input = options("return true", {sensitive:sdk()})
  input.files['tools/main.ts'] = `import {defineTool} from 'shadow/sdk'; import {probe} from './nested/probe.ts'; export default defineTool({execute:(_args,ctx)=>probe(ctx)});`
  input.files['tools/nested/probe.ts'] = `import {defineTool} from 'shadow/sdk'; import {read} from './read.ts'; export const probe=ctx=>defineTool({async execute(){const value=await read(ctx);await ctx.sensitiveCache.set('helper',value,{ttlMs:1000});return {encoded:await ctx.crypto.base64url(value),cached:await ctx.sensitiveCache.get('helper')};}}).execute();`
  input.files['tools/nested/read.ts'] = `export const read=ctx=>ctx.secrets.get('arbitrary-known-ref');`
  assert.deepEqual(await executeBotTool(input), {encoded:'[REDACTED]',cached:'[REDACTED]'})
})

test('mock runner shares shadow/sdk helper entry and exposes SDK methods independently of model tools', async () => {
  const {testBotTool} = await import('./tool-test.ts')
  const binding = {platform:'discord',enabled:true,trigger:'mention',id:'11111111-1111-4111-8111-111111111111',botInstanceId:'connection',botUserId:'300',target:{kind:'channel',guildId:'200',channelId:'100'},tools:['custom_tool'],readDomains:[],inheritThreads:false,participants:{everyone:true,userIds:[],roleIds:[]},manage:false}
  const files = options('return true').files
  const config = JSON.parse(files['bot.json']); config.bindings=[binding]; files['bot.json']=JSON.stringify(config)
  files['tools/main.ts'] = `import {defineTool} from 'shadow/sdk'; import {probe} from './helper.ts'; export default defineTool({execute:(_args,ctx)=>probe(ctx)});`
  files['tools/helper.ts'] = `export async function probe(ctx){const secret=await ctx.secrets.get('any-ref');await ctx.work.call({action:'query'}); const file=await ctx.channel.attachmentBytes({messageId:'800',attachmentId:'600'});return {secret,bytes:Array.from(file.bytes)}}`
  const report = await testBotTool(files,{action:'test',folderId:'fixture',directory:'',revision:'source',binding:binding.id,tool:'custom_tool',cases:[{name:'sdk',args:{},responses:{'secrets:any-ref':'mock-secret','host:work':{},'channel:discord_attachment_bytes':{base64:'AQI=',size:2,filename:'fixture',mime:'application/octet-stream'}},expected:{secret:'[REDACTED]',bytes:[1,2]}}]},new AbortController().signal,()=>{})
  assert.equal(report.passed,true)
  assert.deepEqual(report.results[0].calls.map(call=>call.name),['secrets:any-ref','host:work','channel:discord_attachment_bytes'])
  files['tools/main.ts']=source(`return ctx.services.call('not-configured',{})`)
  const denied=await testBotTool(files,{action:'test',folderId:'fixture',directory:'',revision:'source',binding:binding.id,tool:'custom_tool',cases:[{name:'missing',args:{},responses:{'services:not-configured':{}},expected:{}}]},new AbortController().signal,()=>{})
  assert.equal(denied.passed,false)
  assert.deepEqual(denied.results[0].calls,[])
  config.bindings[0].services=[{id:'api',kind:'http',origin:'https://example.com',routes:[{method:'GET',path:'/read'}]}]
  files['bot.json']=JSON.stringify(config)
  files['tools/main.ts']=source(`return ctx.services.call('api',args)`)
  const invalid=await testBotTool(files,{action:'test',folderId:'fixture',directory:'',revision:'source',binding:binding.id,tool:'custom_tool',cases:[
    {name:'missing-input',args:{},responses:{'services:api':{}},expected:{}},
    {name:'wrong-route',args:{method:'GET',path:'/unconfigured'},responses:{'services:api':{}},expected:{}},
  ]},new AbortController().signal,()=>{})
  assert.equal(invalid.passed,false)
  for(const result of invalid.results){assert.ok(result.error);assert.deepEqual(result.calls,[])}
})
