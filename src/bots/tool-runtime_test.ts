import { test } from 'node:test'
import assert from 'node:assert/strict'
import { executeBotTool, type ExecuteBotToolOptions } from './tool-runtime.ts'
import { botFiles } from './sdk-test-fixture.ts'

function options(source: string, extra: Partial<ExecuteBotToolOptions> = {}): ExecuteBotToolOptions {
  return { files: botFiles(source), tool: 'custom_tool', args: { text: 'hello' }, signal: new AbortController().signal, allowedTools: ['custom_tool'], authorize: () => {}, ...extra }
}
const tool = (body: string) => `import {defineTool} from 'shadow/sdk'; export default defineTool({async execute(args: {text:string}, ctx) { ${body} }});`

test('executes typed SDK tool and packaged helper; named export supported', async () => {
  const input = options(`import {defineTool} from 'shadow/sdk'; import {upper} from './helper.ts'; export const custom = defineTool({ execute(args) { return upper(args.text) } });`)
  input.files['tools/helper.ts'] = 'export const upper = (text: string) => text.toUpperCase();'
  const config = JSON.parse(input.files['bot.json']!)
  config.tools[0].export = 'custom'
  input.files['bot.json'] = JSON.stringify(config)
  assert.equal(await executeBotTool(input), 'HELLO')
})

test('binding isolation, parameter validation and mandatory authorization precede execution', async () => {
  await assert.rejects(executeBotTool(options(tool('return 1'), { allowedTools: [] })), /not allowed/)
  await assert.rejects(executeBotTool(options(tool('return 1'), { args: { text: 1 } })))
  await assert.rejects(executeBotTool(options(tool('return 1'), { authorize: () => { throw new Error('revoked') } })), /revoked/)
  await assert.rejects(executeBotTool(options(tool('return 1'), { authorize: undefined as never })), /authorization/)
})

test('capability backed context works and rechecks authorization for each host call', async () => {
  let checks = 0
  const seen: unknown[] = []
  const result = await executeBotTool(options(tool(`
    const result = await (await fetch('https://example.com/lookup', {method:'POST', headers:{'X-Probe':'yes'}, body:JSON.stringify(args)})).text();
    await ctx.channel.call('reply', {text: result});
    await ctx.storage.set('key', result);
    const stored = await ctx.storage.get('key');
    await ctx.storage.delete('key');
    await ctx.log.info('done');
    ctx.signal.throwIfAborted();
    return {stored, aborted:ctx.signal.aborted};
  `), {
    authorize: () => { checks++ },
    fetch: async input => { assert.equal(input.method,'POST'); assert.equal(input.body, JSON.stringify({text:'hello'})); assert.deepEqual(input.headers[0],['x-probe','yes']); seen.push(input); return {status:200,body:'found'} },
    channel: async (name, input) => { seen.push([name, input]); return null },
    storage: async (name, input) => { seen.push([name, input]); return name === 'get' ? 'found' : null },
    log: async (level, message) => { seen.push([level, message]) },
  }))
  assert.deepEqual(result, {stored: 'found', aborted: false})
  assert.equal(checks, 18) // Upload frames and returned body chunks are reauthorized.
  assert.equal(seen.length, 6)
})

test('global fetch works during module evaluation; responses keep status, headers and body consumption semantics', async () => {
  const result = await executeBotTool(options(`
    const pending = fetch('https://public.example/resource', {headers:[['X-Debug','fixture']],redirect:'manual'});
    export default {async execute(_args,ctx) {
      const res = await pending;
      const cloned = res.clone();
      const initialBodyUsed = res.bodyUsed;
      const data = await res.json();
      let consumed = false;
      try { await res.text() } catch(error) { consumed = error instanceof TypeError }
      return {ok:res.ok,status:res.status,url:res.url,header:res.headers.get('X-Example'),initialBodyUsed,bodyUsed:res.bodyUsed,consumed,data,clone:await cloned.text(),legacy:'services' in ctx};
    }}`,
  {fetch:async req=>{assert.equal(req.redirect,'manual');assert.deepEqual(req.headers,[['x-debug','fixture']]);return {status:404,url:req.url,headers:[['x-example','fixture']],body:'{"found":false}'}}}))
  assert.deepEqual(result, {ok:false,status:404,url:'https://public.example/resource',header:'fixture',initialBodyUsed:false,bodyUsed:true,consumed:true,data:{found:false},clone:'{"found":false}',legacy:false})
})

test('missing callbacks, invalid context inputs and revoked capability fail closed', async () => {
  await assert.rejects(executeBotTool(options(tool("return fetch('https://example.com/lookup')"))))
  let touched = false
  await assert.rejects(executeBotTool(options(tool("return ctx.storage.get('')"), { storage: async () => { touched = true; return null } })))
  assert.equal(touched, false)
  let checks = 0
  await assert.rejects(executeBotTool(options(tool("return fetch('https://example.com/lookup')"), { authorize: () => { if (++checks > 2) throw new Error('revoked') }, fetch: async () => { touched = true; return null } })))
  assert.equal(touched, false)
})

test('undeclared imports and native APIs are denied', async () => {
  for (const source of [
    `import fs from 'node:fs'; export default {execute:()=>fs.readFileSync('/etc/passwd','utf8')}`,
    `import secret from '/etc/passwd'; export default {execute:()=>secret}`,
    `import secret from '../../outside.ts'; export default {execute:()=>secret}`,
    `import secret from '@shadow/unapproved'; export default {execute:()=>secret}`,
    `import bridge from '@shadow/bot-runtime'; export default {execute:()=>bridge({})}`,
    tool('return process.env'), tool('return fetch("https://example.com")'),
    tool('return Function("return process")()'),
    tool('return import("node:fs")'),
    tool('const name = args.text; return import(name)'),
  ]) await assert.rejects(executeBotTool(options(source)), source)
})

test('cancellation kills CPU loops and aborts in-flight host callbacks', async () => {
  const controller = new AbortController()
  const execution = executeBotTool(options(tool('while(true) {}'), { signal: controller.signal }))
  setTimeout(() => controller.abort(), 200)
  await assert.rejects(execution, /abort/i)
  const next = new AbortController()
  let callbackSignal: AbortSignal | undefined
  const running = executeBotTool(options(tool("return fetch('https://example.com/wait')"), {
    signal: next.signal,
    fetch: async (_input, signal) => {
      callbackSignal = signal
      next.abort()
      return await new Promise(() => {})
    },
  }))
  await assert.rejects(running, /abort/i)
  assert.equal(callbackSignal?.aborted, true)
})

test('timeout and callback budgets are enforced', async () => {
  await assert.rejects(executeBotTool(options(tool('while(true) {}'), { timeoutMs: 200 })), /timed out/)
  await assert.rejects(executeBotTool(options(tool("await fetch('https://example.com/x'); return fetch('https://example.com/x')"), { maxCalls: 1, fetch: async () => ({status:200}) })))
})


test('adversarial constructor chains cannot recover host process from any exposed capability', async () => {
  const attempts = [
    'fetch',
    '(await fetch("https://example.com/lookup"))',
    '(await fetch("https://example.com/lookup")).nested',
    'fetch("https://example.com/lookup")',
    'fetch("https://example.com/lookup").then',
    'ctx.log.info', 'ctx.log.info("test").then',
    'ctx.signal', 'ctx.signal.throwIfAborted',
  ]
  for (const expression of attempts) {
    const source = tool(`try { const exposed = ${expression}; const ctor = typeof exposed === 'function' ? exposed.constructor : exposed.constructor.constructor; const value = await ctor('return process.version')(); return {escaped:value}; } catch { return {blocked:true}; }`)
    assert.deepEqual(await executeBotTool(options(source, { fetch: async () => ({status:200,body:"{}"}), log: async () => {} })), {blocked:true}, expression)
  }
  // Rejected host errors are replaced with a fresh guest Error, never passed through.
  assert.deepEqual(await executeBotTool(options(tool(`try { await fetch('https://example.com/fail'); } catch (error) { try { return {escaped:error.constructor.constructor('return process.version')()}; } catch { return {blocked:true}; } }`), { fetch: async () => { throw new Error('host private diagnostic') } })), {blocked:true})
})


test('all native module loading routes fail, even pure builtins and re-exports', async () => {
  for (const source of [
    `import {join} from 'node:path'; export default {execute:()=>join('a','b')}`,
    `import {join} from 'path'; export default {execute:()=>join('a','b')}`,
    `export {default} from 'node:path'`,
    `export * from 'node:fs'`,
    `import fs = require('node:fs'); export default {execute:()=>fs}`, 
    `const fs = require('node:fs'); export default {execute:()=>fs}`,
    tool(`return import('node:path')`),
    tool(`return import('@shadow/bot-runtime')`),
    `import x from 'data:text/javascript,export default 1'; export default {execute:()=>x}`,
    `import x from 'file:///etc/passwd'; export default {execute:()=>x}`,
  ]) await assert.rejects(executeBotTool(options(source)), source)
  const files = botFiles(tool('return 1'), {allowedModules:['node:path']})
  await assert.rejects(executeBotTool(options('', {files})))
})

test('host inputs are finite plain JSON, and unbounded execution limits are allowed by default', async () => {
  let accessed = false
  const args = {get text() { accessed = true; return 'hello' }}
  await assert.rejects(executeBotTool(options(tool('return 1'), {args})))
  assert.equal(accessed, false)
  // BOT tools have no artificial timeout or call-count ceiling by default, while explicit overrides remain respected.
  assert.equal(await executeBotTool(options(tool('return 1'), {timeoutMs:null})), 1)
  assert.equal(await executeBotTool(options(tool('for (let i = 0; i < 40; i++) await ctx.storage.get("k"); return 40'), {
    storage: async () => 'ok',
  })), 40)
})


test('completion thenables cannot expose host resolver constructors', async () => {
  const source = tool(`return { then(resolve) { try { resolve({escaped:resolve.constructor('return process.version')()}); } catch { resolve({blocked:true}); } } };`)
  assert.deepEqual(await executeBotTool(options(source)), {blocked:true})
})

test('poisoned guest Promise.then cannot capture host completion callbacks', async () => {
  const source = tool(`
    const result = {blocked:true};
    const original = Promise.prototype.then;
    Promise.prototype.then = function(resolve, reject) {
      try { result.escaped = resolve.constructor('return process.version')(); } catch {}
      return original.call(this, resolve, reject);
    };
    return result;
  `)
  assert.deepEqual(await executeBotTool(options(source)), {blocked:true})
})

test('defineTool supports description/schema metadata and rejects declarations different from approved config',async()=>{
  const input=options('')
  const declaration=JSON.parse(input.files['bot.json']!).tools[0]
  input.files['tools/main.ts']=`import {defineTool} from 'shadow/sdk'; export default defineTool({description:${JSON.stringify(declaration.description)},parameters:${JSON.stringify(declaration.parameters)},execute:args=>args.text});`
  assert.equal(await executeBotTool(input),'hello')
  input.files['tools/main.ts']=`import {defineTool} from 'shadow/sdk'; export default defineTool({description:'unapproved',execute:()=>true});`
  await assert.rejects(executeBotTool(input),/guest_failed/)
})


test('attachment bytes need no module ceiling and decode exact bounded RPC bytes', async () => {
  const input = options(tool(`const file=await ctx.channel.attachmentBytes({messageId:'800',attachmentId:'600'});return Array.from(file.bytes)`),{channel:async()=>({base64:'AP8NCg==',size:4,filename:'fixture',mime:'application/octet-stream'})})
  assert.deepEqual(await executeBotTool(input),[0,255,13,10])
  input.channel = async()=>({base64:'AP8NCg==',size:3})
  await assert.rejects(executeBotTool(input),/guest_failed/)
  input.channel = async()=>({base64:'',size:131073})
  await assert.rejects(executeBotTool(input),/guest_failed/)
})

test('old SDK entry and capability pseudo packages are migration errors, never aliases', async () => {
  for (const name of ['@shadow/bot-sdk','@shadow/secrets','@shadow/crypto','@shadow/sensitive-cache','@shadow/discord-attachments','@shadow/theme-auth-exchange'])
    await assert.rejects(executeBotTool(options(`import {defineTool} from '${name}'; export default defineTool({execute:()=>true});`)), /Legacy BOT package removed:.*Import shadow\/sdk/)
})


test('BOT fetch exceeds default and maximum frame counts while charging one logical request', async () => {
  const {Readable} = await import('node:stream')
  const sample = Buffer.alloc(8192*129+13)
  for (let i=0;i<sample.length;i++) sample[i]=i%251
  for (const maxCalls of [undefined,128,1]) {
    let calls = 0
    const result = await executeBotTool(options(tool(`
      const size=${sample.length};
      const body=new Uint8Array(size);
      for(let i=0;i<size;i++) body[i]=i%251;
      const response=await fetch('https://example.com/fixture',{method:'POST',body});
      let total=0,chunks=0,valid=true;
      for await (const bytes of response.body) {
        chunks++;
        for (const byte of bytes) { valid &&= byte === total%251; total++; }
      }
      return {total,chunks,valid,type:response.headers.get('content-type')};
    `), {maxCalls,fetch:async input=>{
      calls++
      assert.deepEqual(input.body,{base64:sample.toString('base64')})
      return {status:200,headers:[['content-type','image/png']],stream:Readable.from([sample])}
    }}))
    assert.deepEqual(result,{total:sample.length,chunks:130,valid:true,type:'image/png'})
    assert.equal(calls,1)
  }
})

test('BOT fetch metadata crosses IPC frames without URL or header size/count limits', async () => {
  const url = 'https://example.com/' + 'a'.repeat(270_000)
  const headers: [string,string][] = Array.from({length:80}, (_,i)=>['x-'+'n'.repeat(300)+i,'b'.repeat(9200)])
  const result = await executeBotTool(options(tool(`
    const url='https://example.com/'+'a'.repeat(270000);
    const headers=Array.from({length:80},(_,i)=>['x-'+'n'.repeat(300)+i,'b'.repeat(9200)]);
    const response=await fetch(url,{headers,method:'M'+'A'.repeat(80)});
    return {sameUrl:response.url===url,count:[...response.headers].length,last:response.headers.get(headers.at(-1)[0]).length,statusText:response.statusText.length};
  `), {maxCalls:1,fetch:async input=>{
    assert.equal(input.url,url)
    assert.equal(input.method,'M'+'A'.repeat(80))
    assert.deepEqual(input.headers,headers)
    return {status:204,url,headers,statusText:'S'.repeat(500)}
  }}))
  assert.deepEqual(result,{sameUrl:true,count:80,last:9200,statusText:500})
})

test('charges every fetch start', async () => {
  let requests = 0
  const transport = async () => { requests++; return {status:204} }
  await assert.rejects(executeBotTool(options(tool(`
    await fetch('https://example.com/first');
    await fetch('https://example.com/second');
  `), {maxCalls:1,fetch:transport})), /capability_limit|call limit/)
  assert.equal(requests,1)
})

test('a fetch consumes the same BOT budget as a non-fetch capability', async () => {
  let logged = false
  await assert.rejects(executeBotTool(options(tool(`
    const response=await fetch('https://example.com/fixture');
    await response.body.cancel();
    await ctx.log.info('past budget');
  `), {maxCalls:1,fetch:async()=>({status:200,body:'fixture'}),log:async()=>{logged=true}})), /capability_limit|call limit/)
  assert.equal(logged,false)
})

test('large text upload preserves Unicode and arbitrary response bytes can be buffered', async () => {
  // The split falls between UTF-16 surrogate halves on the first frame.
  const text = ' '.repeat(8191) + '😀'.repeat(160_000)
  const result = await executeBotTool(options(tool(`
    const response=await fetch('https://example.com/fixture',{method:'POST',body:' '.repeat(8191)+'😀'.repeat(160000)});
    const bytes=new Uint8Array(await response.arrayBuffer());
    return {length:bytes.length,last:bytes.at(-1)};
  `), {maxCalls:1,fetch:async input=>{
    assert.equal(input.body,text)
    return {status:200,body:Buffer.alloc(300_000,255)}
  }}))
  assert.deepEqual(result,{length:300_000,last:255})
})

test('breaking body iteration cancels upstream and never drains an ignored body', async () => {
  const {Readable} = await import('node:stream')
  let pulls=0, closed=0
  const result = await executeBotTool(options(tool(`
    const ignored = await fetch('https://example.com/ignored');
    const response = await fetch('https://example.com/read');
    for await (const bytes of response.body) { return bytes[0]; }
  `), {fetch:async () => ({status:200,stream:Readable.from((function*(){for (;;) {pulls++;yield Buffer.from([255]);}})()),close:()=>closed++})}))
  assert.equal(result,255)
  assert.equal(closed,2)
  assert.ok(pulls <= 2)
})


test('reader cancellation resolves a pending pull without stopping the BOT', async () => {
  const {Readable} = await import('node:stream')
  const stream = new Readable({read() { /* Keep the read pending until cancelled. */ }})
  let closed = 0
  const result = await executeBotTool(options(tool(`
    const response = await fetch('https://example.com/fixture');
    const reader = response.body.getReader();
    const pending = reader.read();
    await reader.cancel();
    return (await pending).done;
  `), {maxCalls:1,fetch:async()=>({status:200,stream,close:()=>closed++})}))
  assert.equal(result,true)
  assert.equal(closed,1)
  assert.equal(stream.destroyed,true)
})

test('aborting BOT execution closes an upstream body with a pull in flight', async () => {
  const {Readable} = await import('node:stream')
  const controller = new AbortController()
  let pulls = 0, closed = 0
  const stream = new Readable({read() { pulls++; controller.abort() }})
  await assert.rejects(executeBotTool(options(tool(`
    const response = await fetch('https://example.com/fixture');
    return await response.body.getReader().read();
  `), {signal:controller.signal,fetch:async()=>({status:200,stream,close:()=>closed++})})), /aborted/)
  assert.equal(pulls,1)
  assert.equal(closed,1)
  assert.equal(stream.destroyed,true)
})

test('fetch sends exact binary request bytes to transport', async () => {
  const result = await executeBotTool(options(tool(`
    const binary = new Uint8Array([0,255,1,128]);
    const response = await fetch('https://example.com/fixture',{method:'POST',body:binary.subarray(1)});
    return response.status;
  `), {fetch:async input=>{
    assert.deepEqual(input.body,{base64:Buffer.from([255,1,128]).toString('base64')})
    return {status:204}
  }}))
  assert.equal(result,204)
})
