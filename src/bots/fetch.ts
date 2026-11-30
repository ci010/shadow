import https from 'node:https'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { createBrotliDecompress, createGunzip, createInflate, createZstdDecompress } from 'node:zlib'
import { pipeline, PassThrough, type Readable, type Transform } from 'node:stream'
import { z } from 'zod'
import { isPublicCapabilityAddress, resolveCapabilityAddresses } from '../execution/grants.ts'

const decoders = new Map<string, () => Transform>([['gzip', createGunzip], ['x-gzip', createGunzip], ['deflate', createInflate], ['br', createBrotliDecompress], ['zstd', createZstdDecompress]])
const headers = z.array(z.tuple([z.string(), z.string()]))
export const botFetchRequest = z.object({
  url: z.string(),
  method: z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/).refine(method => !/^(CONNECT|TRACE|TRACK)$/i.test(method)),
  headers,
  body: z.union([z.string(),z.object({base64:z.string()}).strict()]).nullable(),
  redirect: z.enum(['follow', 'error', 'manual']),
}).strict().superRefine((input, ctx) => {
  if (input.body !== null && /^(GET|HEAD)$/i.test(input.method)) {
    ctx.addIssue({code:'custom', message:'GET and HEAD requests cannot have bodies', path:['body']})
  }
  try { new Headers(input.headers) } catch {
    ctx.addIssue({code:'custom', message:'Invalid BOT fetch headers', path:['headers']})
  }
})
export const botFetchResponse = z.object({
  status: z.number().int(),
  statusText: z.string().default(''),
  headers: headers.default([]),
  body: z.union([z.string(),z.instanceof(Uint8Array)]).default(''),
  stream: z.custom<Readable>(x => !!x && typeof (x as Readable)[Symbol.asyncIterator] === 'function').nullable().optional(),
  close: z.custom<() => void>(x => typeof x === 'function').optional(),
  url: z.string().default(''),
  redirected: z.boolean().default(false),
}).strict()
export type BotFetchRequest = z.infer<typeof botFetchRequest>
export type BotFetchTransport = (input: BotFetchRequest, signal: AbortSignal) => Promise<unknown>

function addressKey(address: string): string {
  return isIP(address) === 6 ? new URL(`https://[${address}]/`).hostname : address
}

function isHostAddress(address: string): boolean {
  const key = addressKey(address)
  return Object.values(networkInterfaces()).some(interfaces => interfaces?.some(value => addressKey(value.address.split('%')[0]!) === key))
}

/** No ambient agent, cookies, authorization, proxy or host callbacks. DNS checks
 * are applied to the socket lookup itself, including on every redirect. */
export const botFetch: BotFetchTransport = async (input, signal) => {
  let {url,method} = input
  let body = typeof input.body === 'object' && input.body ? Buffer.from(input.body.base64,'base64') : input.body
  const fields = new Headers(input.headers)
  // Fetch standard permits up to twenty followed redirects.
  for (let hop = 0; ; hop++) {
    signal.throwIfAborted()
    const target = new URL(url)
    target.hash = ''
    const hostname = target.hostname.replace(/^\[|\]$/g, '')
    if (target.protocol !== 'https:' || target.username || target.password || (isIP(hostname) && (!isPublicCapabilityAddress(hostname) || isHostAddress(hostname)))) throw new Error('BOT fetch requires a public HTTPS destination')
    const outgoing = Object.fromEntries(fields.entries())
    // Routing and wire framing are transport-owned, not caller authority.
    for (const name of ['host','connection','content-length','transfer-encoding','upgrade','expect','proxy-authorization']) delete outgoing[name]
    outgoing['accept-encoding'] ??= 'gzip, deflate, br'
    if (body !== null) outgoing['content-length'] = String(Buffer.byteLength(body))
    const res = await new Promise<import('node:http').IncomingMessage>((resolve,reject) => {
      const req = https.request(target,{method,headers:outgoing,signal,agent:false,rejectUnauthorized:true,
        lookup: (name,options,callback) => {
          resolveCapabilityAddresses(name).then(addresses => {
            if (addresses.some(value => isHostAddress(value.address))) throw new Error('BOT fetch cannot address host interfaces')
            return addresses
          }).then(addresses => {
            if (options.all) callback(null,addresses)
            else callback(null,addresses[0]!.address,addresses[0]!.family)
          }, error => callback(error,'',4))
        },
      }, resolve)
      req.on('error',reject)
      req.on('upgrade',(_response,socket) => {socket.destroy();reject(new Error('BOT fetch upgrade denied'))})
      req.end(body ?? undefined)
    })
    const fieldsOut: [string, string][] = []
    for (let i=0; i<res.rawHeaders.length; i+=2) fieldsOut.push([res.rawHeaders[i]!.toLowerCase(),res.rawHeaders[i+1]!])
    const status = res.statusCode!
    const location = res.headers.location
    if (!location || ![301,302,303,307,308].includes(status) || input.redirect === 'manual') {
      const metadata = {status,statusText:res.statusMessage ?? '',headers:fieldsOut,url:target.href,redirected:hop > 0}
      if (method === 'HEAD' || [204,205,304].includes(status)) { res.destroy(); return {...metadata,stream:null} }
      const codings = (res.headers['content-encoding'] ?? '').split(',').map(value => value.trim().toLowerCase()).reverse()
      // Like Fetch, leave the body untouched if any coding is unrecognized.
      const transforms = codings.every(coding => !coding || coding === 'identity' || decoders.has(coding))
        ? codings.flatMap(coding => decoders.has(coding) ? [decoders.get(coding)!()] : []) : []
      const stream = new PassThrough()
      pipeline([res,...transforms,stream], () => {})
      return {...metadata,stream, close: () => {stream.destroy(); res.destroy()} }
    }
    res.destroy()
    if (input.redirect === 'error') throw new Error('BOT fetch redirect denied')
    if (hop === 20) throw new Error('BOT fetch redirect limit exceeded')
    const next = new URL(location,target)
    if (next.origin !== target.origin) for (const key of ['authorization','cookie','cookie2']) fields.delete(key)
    if (([301,302].includes(status) && method === 'POST') || (status === 303 && !['GET','HEAD'].includes(method))) {
      method = 'GET'; body = null; fields.delete('content-type')
    }
    url = next.href
  }
}
