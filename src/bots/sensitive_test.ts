import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, verify } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BotSensitiveCache, type SensitiveSdkOptions } from './sensitive.ts'
import { executeBotTool, type ExecuteBotToolOptions } from './tool-runtime.ts'
import { botFiles } from './sdk-test-fixture.ts'
import { parseBot } from './sdk.ts'
import { CredentialStore } from '../credentials/store.ts'
import { CredentialRequests } from '../credentials/requests.ts'
import { isCredentialInput } from '../credentials/request-contract.ts'
import { CapabilityBroker } from '../execution/grants.ts'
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
  const run = (scope = sensitive) => executeBotTool(options(`return ctx.sensitiveCache.getOrCreate('x',{ttlMs:100,refreshBeforeMs:20},async()=>{await (await fetch('https://example.com/exchange')).text(); return {token:'secret-token'};});`, { sensitive: scope, fetch: async () => { loads++; return {status:200} } }))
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
  await assert.rejects(executeBotTool(options("await fetch('https://example.com/revoke'); return ctx.sensitiveCache.get('x')", { sensitive,
    authorize: () => { if (!authorized) throw new Error('revoked') }, fetch: async () => { authorized = false; return {status:200} } })))
})

test('singleflight owner abort releases waiters, failed factory does not cache, caller timeout cancels child', async () => {
  const sensitive = sdk(), controller = new AbortController()
  let started!: () => void
  const active = new Promise<void>(resolve => { started = resolve })
  const body = "return ctx.sensitiveCache.getOrCreate('x',{ttlMs:1000},async()=>(await fetch('https://example.com/exchange')).text());"
  const owner = executeBotTool(options(body, { sensitive, signal: controller.signal, fetch: async (_input, signal) => {
    started(); return await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }))
  } }))
  const rejected = assert.rejects(owner, /abort/i)
  await active
  const waiter = executeBotTool(options(body, { sensitive, fetch: async () => ({status:200,body:'second-owner-value'}) }))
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
    let reads = 0, requests = 0
    const bots = new DirectoryBots(deployments, async input => {
      requests++; assert.equal(input.method, 'POST'); assert.deepEqual(input.headers, [['authorization', 'Bearer private']]); return {status:200,body:'private'}
    })
    bots.setSecretResolver(async () => { reads++; return 'private' }, async () => 'v1')
    const files = options("const secret=await ctx.secrets.get('key'); const res=await fetch('https://api.example.com/arbitrary-path',{method:'POST',headers:{authorization:'Bearer '+secret}}); return {ok:res.ok,echo:await res.text()}").files
    const config = JSON.parse(files['bot.json']); config.bindings = [{ ...binding }, { ...binding, conversationId: 'other' }]; files['bot.json'] = JSON.stringify(config)
    await deployments.deploy({ id: 'demo', source: { folderId: '00000000-0000-4000-8000-000000000001', directory: '' }, ...deployments.freeze(files) })
    const revision = deployments.read('demo')!.deployment.revision
    const context = (conversationId: string, projectId = 'p') => ({ projectId, sessionId: 'channel-session', channelAddress: { projectId, platform: 'qq', botInstanceId: 'c', conversationId }, messageId: 'input', signal: new AbortController().signal }) as ExecutionContext
    assert.deepEqual(await bots.execute('demo', revision, ['custom_tool'], 'custom_tool', {}, context('g')), { ok: true, echo: '[REDACTED]' })
    assert.deepEqual(await bots.execute('demo', revision, ['custom_tool'], 'custom_tool', {}, context('other')), {ok:true,echo:'[REDACTED]'})
    for (const ctx of [context('missing'), context('g', 'foreign')]) await assert.rejects(bots.execute('demo', revision, ['custom_tool'], 'custom_tool', {}, ctx))
    assert.equal(reads, 2); assert.equal(requests, 2)
    bots.setExecutionPolicy(() => ({ enabled: false, generation: '' }))
    await assert.rejects(bots.execute('demo', revision, ['custom_tool'], 'custom_tool', {}, context('g')))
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
  const running = executeBotTool(options("return ctx.sensitiveCache.getOrCreate('rotating',{ttlMs:1000},async()=>(await fetch('https://example.com/exchange')).text())", {
    sensitive: changing, fetch: async () => { started(); await pending; return {status:200,body:'old-token'} },
  }))
  const rejected = assert.rejects(running)
  await active; version = 'two'; finish(); await rejected
  assert.equal(await executeBotTool(options("return ctx.sensitiveCache.get('rotating')", { sensitive: changing })), null)
})

test('the shipped disabled GitHub App package is parseable and contains direct fetch and no service configuration', async () => {
  const files = Object.fromEntries(await Promise.all(['BOT.md', 'bot.json', 'github-app.ts'].map(async name => [name, await readFile(new URL(`../skills/builtin/bot-sdk/resources/github-app/${name === 'github-app.ts' ? name + '.txt' : name}`, import.meta.url), 'utf8')])) )
  const bot = parseBot(files)
  assert.equal(bot.bindings[0].enabled, false); assert.deepEqual(bot.subscriptions, [])
  assert.equal(Object.hasOwn(bot.bindings[0], 'services'), false)
  assert.match(files['github-app.ts'], /ctx.crypto.sign/)
})

test('shipped GitHub App tool signs and exchanges a synthetic JWT via restricted child fetch', async () => {
  const files = Object.fromEntries(await Promise.all(['BOT.md', 'bot.json', 'github-app.ts'].map(async name => [name, await readFile(new URL(`../skills/builtin/bot-sdk/resources/github-app/${name === 'github-app.ts' ? name + '.txt' : name}`, import.meta.url), 'utf8')])) )
  const {privateKey,publicKey} = generateKeyPairSync('rsa',{modulusLength:2048})
  const pem = privateKey.export({type:'pkcs8',format:'pem'}).toString()
  const { inspectBotEntry } = await import('./tool-runtime.ts')
  const parsed = parseBot(files)
  const entry = await inspectBotEntry(files, parsed.entry!)
  const target = entry.tools[0]!
  const requests: string[] = []
  const result = await executeBotTool({files,tool:target.name,target,args:{},allowedTools:[target.name],authorize(){},signal:new AbortController().signal,
    sensitive:sdk({resolveSecret:async ref=>{assert.equal(ref,'github-app-key');return pem}}),
    fetch:async input=>{
      requests.push(input.method)
      const auth=input.headers.find(([name])=>name==='authorization')?.[1]
      if (input.method==='POST') {
        assert.match(input.url,/\/app\/installations\/67890\/access_tokens$/)
        assert.equal(typeof input.body,'string'); assert.deepEqual(JSON.parse(input.body as string),{repositories:['example-repo'],permissions:{issues:'read'}})
        const [header,payload,signature]=auth!.slice(7).split('.')
        assert.equal(verify('RSA-SHA256',Buffer.from(header+'.'+payload),publicKey,Buffer.from(signature,'base64url')),true)
        return {status:201,body:JSON.stringify({token:'synthetic-installation',expires_at:new Date(Date.now()+60*60_000).toISOString()})}
      }
      assert.equal(auth,'Bearer synthetic-installation')
      return {status:200,body:JSON.stringify({echo:'synthetic-installation',items:[]})}
    },
  })
  assert.deepEqual(requests,['POST','GET'])
  assert.deepEqual(result,{echo:'[REDACTED]',items:[]})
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
  files['tools/main.ts']=source(`const res=await fetch('https://example.com/probe',{method:'POST',body:'fixture'});return {status:res.status,data:await res.json()}`)
  const scenario={action:'test' as const,folderId:'fixture',directory:'',revision:'source',binding:binding.id,tool:'custom_tool'}
  const mocked=await testBotTool(files,{...scenario,cases:[
    {name:'fixture',args:{},responses:{'fetch:https://example.com/probe':{status:403,body:'{"ok":false}'}},expected:{status:403,data:{ok:false}}},
    {name:'missing',args:{},responses:{},expected:null},
  ]},new AbortController().signal,()=>{})
  assert.equal(mocked.results[0].passed,true)
  assert.equal(mocked.results[1].passed,false)
})
