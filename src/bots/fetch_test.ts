import { test } from 'node:test'
import assert from 'node:assert/strict'
import { botFetch, botFetchRequest } from './fetch.ts'

const input = (url: string) => botFetchRequest.parse({url,method:'GET',headers:[],body:null,redirect:'follow'})

test('BOT transport rejects non-HTTPS, URL credentials and non-public literals before networking', async () => {
  for (const url of [
    'http://example.com/', 'file:///etc/passwd', 'https://test:password@example.com/',
    'https://127.0.0.1/api', 'https://0x7f000001/api', 'https://[::1]/api',
    'https://[::ffff:127.0.0.1]/api', 'https://169.254.169.254/', 'https://10.1.1.1/',
  ]) await assert.rejects(botFetch(input(url), new AbortController().signal), /public HTTPS/, url)
  await assert.rejects(botFetch(input('https://example.com/'), AbortSignal.abort()), /abort/i)
})

test('BOT transport validates the RPC wire method and payload without per-BOT policy', () => {
  assert.equal(botFetchRequest.parse({...input('https://example.com/new/path'),method:'PROPFIND',headers:[['X-Custom','fixture']]}).method,'PROPFIND')
  for (const method of ['CONNECT','TRACE','tRaCk','POST\r\n']) assert.throws(() => botFetchRequest.parse({...input('https://example.com'),method}))
  const body = 'x'.repeat(300_000)
  assert.equal(botFetchRequest.parse({...input('https://example.com'),method:'POST',body}).body,body)
  assert.throws(() => botFetchRequest.parse({...input('https://example.com'),body:'invalid on GET'}))
})

test('host transport owns routing, uses caller POST/headers, and checks redirect destinations', async t => {
  const {default:https} = await import('node:https')
  const {EventEmitter} = await import('node:events')
  const {Readable} = await import('node:stream')
  let requests = 0
  let status = 400
  let location: string | undefined
  const signal = new AbortController().signal
  const request = (url: URL, options: import('node:https').RequestOptions, onResponse: (response: unknown) => void) => {
    requests++
    assert.equal(url.href,'https://8.8.8.8/v1/item')
    assert.equal(options.signal,signal)
    assert.equal(options.agent,false)
    assert.equal(options.rejectUnauthorized,true)
    assert.equal(options.maxHeaderSize,undefined)
    assert.equal(options.method,'POST')
    assert.deepEqual(options.headers,{'x-custom':'fixture','accept-encoding':'gzip, deflate, br','content-length':'7'})
    return Object.assign(new EventEmitter(), {end(body: string) {
      assert.equal(body,'fixture')
      const response = Object.assign(Readable.from([Buffer.from('{}')]), {
        statusCode:status,statusMessage:'fixture',rawHeaders:location ? ['Location',location] : ['X-Result','example'],headers:{location},
      })
      onResponse(response)
    }})
  }
  t.mock.method(https,'request',request as unknown as typeof https.request)
  const outgoing = botFetchRequest.parse({...input('https://8.8.8.8/v1/item'),method:'POST',headers:[['Host','internal.example'],['X-Custom','fixture']],body:'fixture'})
  const {stream,close,...metadata} = await botFetch(outgoing,signal) as {stream: NodeJS.ReadableStream;close:()=>void}
  const chunks = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  close()
  assert.equal(Buffer.concat(chunks).toString(),'{}')
  assert.deepEqual(metadata,{status:400,statusText:'fixture',headers:[['x-result','example']],url:outgoing.url,redirected:false})
  status = 302; location = 'https://127.0.0.1/internal'
  await assert.rejects(botFetch(outgoing,signal),/public HTTPS/)
  assert.equal(requests,2,'redirect must fail before a second socket is attempted')
})


test('Fetch uses the standard twenty followed redirects and forwards unknown encoded bytes', async t => {
  const {default:https} = await import('node:https')
  const {EventEmitter} = await import('node:events')
  const {Readable} = await import('node:stream')
  let requests = 0
  let terminal = 21
  const bytes = Buffer.from([255,0,85])
  const request = (_url: URL, _options: import('node:https').RequestOptions, respond: (response: unknown) => void) => {
    requests++
    const redirect = requests < terminal
    return Object.assign(new EventEmitter(), {end() {
      respond(Object.assign(Readable.from([bytes]), {
        statusCode:redirect ? 302 : 200, statusMessage:'fixture',rawHeaders:[],
        headers:redirect ? {location:'/hop/'+requests} : {'content-encoding':'fixture-codec'},
      }))
    }})
  }
  t.mock.method(https,'request',request as unknown as typeof https.request)
  const signal = new AbortController().signal
  const {stream} = await botFetch(input('https://8.8.8.8/'),signal) as {stream: NodeJS.ReadableStream}
  const parts: Buffer[] = []
  for await (const part of stream) parts.push(Buffer.from(part))
  assert.deepEqual(Buffer.concat(parts),bytes)
  assert.equal(requests,21)
  requests=0; terminal=Infinity
  await assert.rejects(botFetch(input('https://8.8.8.8/'),signal),/redirect limit/)
  assert.equal(requests,21)
})
