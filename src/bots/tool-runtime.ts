import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { fetchShim } from './fetch-shim.ts'
import { botFetchRequest, botFetchResponse, type BotFetchRequest, type BotFetchTransport } from './fetch.ts'
import { posix } from 'node:path'
import { build } from 'esbuild'
import ts from 'typescript'
import { z } from 'zod'
import { validateJsonSchema, redact } from '../execution/grants.ts'
import { credentialScope, sdkSign, type SensitiveSdkOptions } from './sensitive.ts'
import { executeScript } from '../script-runtime/runtime.ts'
import { encodeJson, MAX_JSON_BYTES } from '../script-runtime/json-boundary.ts'
import { parseBot, type BotDefinition, BotSourcePathSchema } from './sdk.ts'

export interface ExecuteBotToolOptions {
  files: Record<string, string>
  tool: string
  args: Record<string, unknown>
  signal: AbortSignal
  /** Effective binding-specific names, not the bot-wide tool list. */
  allowedTools: readonly string[]
  /** Recheck current binding/identity/revision before execution AND every callback. */
  authorize(request: { bot: BotDefinition; tool: BotDefinition['tools'][number]; args: Record<string, unknown> }, signal: AbortSignal): void | Promise<void>
  host?(operation: 'wake' | 'watermark' | 'messages' | 'work' | 'send', input: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
  fetch?: BotFetchTransport
  /** Trusted host-selected binding scope, never guest-provided. */
  sensitive?: SensitiveSdkOptions
  channel?(operation: string, input: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
  storage?(operation: 'get' | 'set' | 'delete', input: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
  log?(level: 'info' | 'warn' | 'error', message: string, signal: AbortSignal): void | Promise<void>
  timeoutMs?: number
  maxCalls?: number
}

const sdkSource = 'export const defineTool = (tool) => tool;'
const entrySource = (module: string, exported: string, description:string, parameters:Record<string,unknown>) => `
import '@shadow/bot-fetch-shim';
import * as toolModule from ${JSON.stringify('./' + module)};
import bridge from '@shadow/bot-runtime';
const rpc = async (kind, name, input = {}) => {
  try { return await bridge({ kind, name, input }); }
  catch {
    throw new Error('Bot capability failed');
  }
};
const ctx = Object.freeze({
  ...Object.fromEntries(['wake', 'watermark', 'messages', 'work', 'send'].map(name => [name, Object.freeze({call: input => rpc('host', name, input)})])),
  secrets: Object.freeze({get: secretRef => rpc('secrets', 'get', {secretRef})}),
  crypto: Object.freeze({sign: input => rpc('crypto', 'sign', input), base64url: text => rpc('crypto', 'base64url', {text})}),
  sensitiveCache: Object.freeze({
    get: key => rpc('cache', 'get', {key}).then(result => result.hit ? result.value : null),
    set: (key, value, options) => rpc('cache', 'set', {key, value, ...options}),
    invalidate: key => rpc('cache', 'invalidate', {key}),
    async getOrCreate(key, options, create) {
      const result = await rpc('cache', 'acquire', {key});
      if (result.hit) return result.value;
      try {
        const value = await create();
        await rpc('cache', 'set', {key, owner: result.owner, value, ...options});
        return value;
      } finally { await rpc('cache', 'release', {key, owner: result.owner}); }
    },
  }),
  channel: Object.freeze({
    call: (name, input) => rpc('channel', name, input),
    async attachmentBytes(input) {
      const value = await rpc('channel', 'discord_attachment_bytes', input);
      const data = typeof value === 'string' ? JSON.parse(value) : value;
      if (!data || !Number.isInteger(data.size) || data.size < 0 || data.size > 131072 || typeof data.base64 !== 'string' || data.base64.length > 174764) throw new Error('Invalid attachment byte receipt');
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data.base64)) throw new Error('Invalid attachment encoding');
      const bytes = new Uint8Array(data.size);
      let bits = 0, count = 0, offset = 0;
      for (const char of data.base64) {
        if (char === '=') break;
        bits = (bits << 6) | alphabet.indexOf(char); count += 6;
        if (count >= 8) { count -= 8; if (offset >= bytes.length) throw new Error('Attachment size mismatch'); bytes[offset++] = (bits >> count) & 255; }
      }
      if (offset !== bytes.length) throw new Error('Attachment size mismatch');
      return Object.freeze({bytes, filename:data.filename, mime:data.mime, size:data.size});
    },
  }),
  storage: Object.freeze({get: key => rpc('storage', 'get', {key}), set: (key, value) => rpc('storage', 'set', {key, value}), delete: key => rpc('storage', 'delete', {key})}),
  log: Object.freeze(Object.fromEntries(['info','warn','error'].map(level => [level, message => rpc('log', level, {message}).then(() => undefined)]))),
  signal: Object.freeze({aborted: false, throwIfAborted() {}}),
});
export async function run(args) {
  const tool = toolModule[${JSON.stringify(exported)}];
  if (!tool || typeof tool.execute !== 'function') throw new Error('Tool export must be defineTool({execute})');
  const canonical = value => Array.isArray(value) ? '['+value.map(canonical).join(',')+']' : value && typeof value === 'object' ? '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}' : JSON.stringify(value);
  if (tool.description !== undefined && tool.description !== ${JSON.stringify(description)}) throw new Error('Tool description differs from approved declaration');
  if (tool.parameters !== undefined && canonical(tool.parameters) !== canonical(${JSON.stringify(parameters)})) throw new Error('Tool parameters differ from approved declaration');
  return await tool.execute(args, ctx);
}
`

/** Bundle virtual package sources only. No plugin resolves or loads host files. */
async function bundle(files: Record<string, string>, tool: BotDefinition['tools'][number], fetchEnabled: boolean): Promise<string> {
  const result = await build({
    entryPoints: ['bot-entry'],
    bundle: true, write: false, format: 'esm', platform: 'neutral', target: 'es2024', logLevel: 'silent',
    plugins: [{ name: 'bot-package-only', setup(builder) {
      builder.onResolve({ filter: /.*/ }, args => {
        if (args.kind === 'entry-point') return { path: 'entry', namespace: 'bot-entry' }
        if (args.path === '@shadow/bot-fetch-shim' && args.namespace === 'bot-entry') return { path: 'fetch', namespace: 'bot-fetch' }
        if (args.path === '@shadow/bot-runtime' && ['bot-entry', 'bot-fetch'].includes(args.namespace)) return { path: args.path, external: true }
        if (args.path === 'shadow/sdk') return { path: 'sdk', namespace: 'bot-sdk' }
        if (args.path.startsWith('@shadow/')) throw new Error(`Legacy BOT package removed: ${args.path}. Import shadow/sdk; use fetch directly for HTTPS.`)
        if (!args.path.startsWith('./') && !args.path.startsWith('../')) throw new Error(`Bot import denied: ${args.path}`)
        const path = posix.normalize(posix.join(args.namespace === 'bot-files' ? posix.dirname(args.importer) : '', args.path))
        BotSourcePathSchema.parse(path)
        if (!Object.hasOwn(files, path) || !/\.(?:[cm]?js|[cm]?ts)$/.test(path)) throw new Error(`Bot source not found: ${path}`)
        return { path, namespace: 'bot-files' }
      })
      builder.onLoad({ filter: /.*/, namespace: 'bot-fetch' }, () => ({contents: fetchEnabled ? fetchShim : `Object.defineProperty(globalThis, 'fetch', {value: async () => { throw new TypeError('BOT fetch is unavailable in this execution mode'); }});`, loader: 'js'}))
      builder.onLoad({ filter: /.*/, namespace: 'bot-entry' }, () => ({contents: entrySource(tool.module, tool.export ?? 'default',tool.description,tool.parameters), loader: 'js'}))
      builder.onLoad({ filter: /.*/, namespace: 'bot-sdk' }, () => ({ contents: sdkSource, loader: 'js' }))
      builder.onLoad({ filter: /.*/, namespace: 'bot-files' }, args => {
        const contents = files[args.path]!
        const ast = ts.createSourceFile(args.path, contents, ts.ScriptTarget.Latest, true)
        const check = (node: ts.Node): void => {
          if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) throw new Error('Dynamic module loading denied')
          ts.forEachChild(node, check)
        }
        check(ast)
        return { contents, loader: /\.[cm]?ts$/.test(args.path) ? 'ts' : 'js' }
      })
    } }],
  })
  // Nonliteral loading cannot bypass the child allowlist; reject esbuild's
  // unsupported-loading warnings too so dependencies remain reviewable.
  if (result.warnings.length) throw new Error('Bot tool contains unsupported non-static module loading')
  const code = result.outputFiles[0]!.text
  if (Buffer.byteLength(code) > MAX_JSON_BYTES) throw new Error('Bundled bot tool exceeds size limit')
  return code
}

const requestSchema = z.object({ kind: z.enum(['host', 'fetch', 'channel', 'storage', 'log', 'secrets', 'cache', 'crypto']), name: z.string().min(1).max(128), input: z.record(z.unknown()) }).strict()
const keySchema = z.string().min(1).max(256)

/** Host callbacks implement capability-scoped operations, not raw clients or arbitrary paths/URLs.
 * Explicit secret capabilities deliberately expose raw credentials to approved SDK code.
 * A fresh restricted child owns each call.
 * No native modules allowed. The existing VM runtime is not an OS sandbox.
 */
export async function executeBotTool(options: ExecuteBotToolOptions): Promise<unknown> {
  const files = { ...options.files }
  const bot = parseBot(files)
  const tool = bot.tools.find(t => t.name === options.tool)
  if (!tool || !options.allowedTools?.includes(tool.name)) throw new Error('Bot tool is not allowed by this binding')
  const args = JSON.parse(encodeJson(options.args, 'bot arguments', true)) as Record<string, unknown>
  validateJsonSchema(tool.parameters, args)
  const timeoutMs = z.number().int().min(1).max(60_000).parse(options.timeoutMs ?? 15_000)
  const maxCalls = z.number().int().min(0).max(128).parse(options.maxCalls ?? 32)
  if (typeof options.authorize !== 'function') throw new Error('Bot host authorization is required')
  const authorize = async (signal: AbortSignal) => {
    signal.throwIfAborted()
    await options.authorize(structuredClone({ bot, tool, args }), signal)
    signal.throwIfAborted()
  }
  await authorize(options.signal)
  const code = await bundle(files, tool, !!options.fetch)
  await authorize(options.signal)
  const sensitiveValues = new Set<string>()
  const remember = (value: unknown): void => {
    if (typeof value === 'string' && value) sensitiveValues.add(value)
    else if (Array.isArray(value)) value.forEach(remember)
    else if (value && typeof value === 'object') Object.values(value).forEach(remember)
  }
  const safe = <T>(value: T): T => {
    let result: unknown = value
    for (const secret of sensitiveValues) result = redact(result, secret)
    return result as T
  }
  const reservations: Array<{ scope: string; key: string; owner: string }> = []
  const streams = new Map<string, { iterator: AsyncIterator<Buffer>; close(): void; remainder?: Buffer; pulling?: boolean }>()
  const uploads = new Map<string, { format: 'text' | 'binary' | null; metadata: string[]; chunks: string[]; padded?: boolean }>()
  const receipts = new Map<string,{text: string; offset: number}>()
  let ended = false
  try {
    const result = await executeScript({
      code, args, entry: 'run', signal: options.signal,
      policy: { kind: 'restricted', imports: ['@shadow/bot-runtime'] },
      timeoutMs, maxCalls, botFetchFrames: !!options.fetch,
      callModule: async (name, input, signal) => {
        await authorize(signal)
        if (name !== 'bot-runtime') throw new Error('Bot module capability denied')
        const request = requestSchema.parse(input)
        if (request.kind === 'secrets') {
          if (!options.sensitive || request.name !== 'get') throw new Error('SDK secret capability denied')
          const { secretRef } = z.object({ secretRef: keySchema }).strict().parse(request.input)
          const value = await options.sensitive.resolveSecret(secretRef)
          await authorize(signal)
          if (!value) throw new Error('SDK credential unavailable')
          remember(value)
          return value
        }
        if (request.kind === 'crypto') {
          if (request.name === 'base64url') {
            const { text } = z.object({ text: z.string().max(65_536) }).strict().parse(request.input)
            return Buffer.from(text).toString('base64url')
          }
          if (request.name !== 'sign') throw new Error('SDK crypto operation denied')
          const value = sdkSign(request.input); remember(value); return value
        }
        if (request.kind === 'cache') {
          const sdk = options.sensitive
          if (!sdk) throw new Error('SDK sensitive cache capability denied')
          const scope = await credentialScope(sdk, tool.module)
          await authorize(signal)
          const value = await sdk.cache.call(scope, request.name, request.input, signal)
          if (request.name === 'acquire' && value && typeof value === 'object' && 'owner' in value) reservations.push({ scope, key: keySchema.parse(request.input.key), owner: String(value.owner) })
          await authorize(signal)
          if (scope !== await credentialScope(sdk, tool.module)) throw new Error('SDK credential rotated')
          if (request.name === 'get' || request.name === 'acquire') {
            if (value && typeof value === 'object' && 'value' in value) remember(value.value)
          } else if (request.name === 'set') remember(request.input.value)
          return value
        }
        if (request.kind === 'host' && options.host) {
          const operation = z.enum(['wake', 'watermark', 'messages', 'work', 'send']).parse(request.name)
          return await options.host(operation, safe(request.input), signal)
        }
        if (request.kind === 'fetch' && options.fetch) {
          const transport = options.fetch
          const dispatch = async (input: BotFetchRequest, id: string) => {
            const response = botFetchResponse.parse(await transport(input, signal))
            const {body,stream,close,...metadata} = response
            const source = stream ?? Readable.from([Buffer.from(body)])
            const dispose = () => { source.destroy(); close?.() }
            // Register the iterator immediately, including when the guest does
            // not consume the body, so errors and teardown still have an owner.
            const iterator = source[Symbol.asyncIterator]()
            try {
              await authorize(signal)
              if (ended) throw new Error('BOT execution ended')
            } catch (error) { dispose(); throw error }
            const hasBody = stream !== null && input.method !== 'HEAD' && ![204,205,304].includes(metadata.status)
            if (hasBody) streams.set(id, {iterator,close:dispose})
            else dispose()
            const text = JSON.stringify(metadata)
            receipts.set(id,{text,offset:0})
            return {hasBody,metadataLength:text.length}
          }
          if (request.name === 'request') {
            const {format} = z.object({format:z.enum(['text','binary']).nullable()}).strict().parse(request.input)
            const id = randomUUID()
            uploads.set(id, {format,metadata:[],chunks:[]})
            return {id}
          }
          if (request.name === 'upload') {
            const {id,part,chunk} = z.object({id:z.string().uuid(),part:z.enum(['metadata','body']),chunk:z.string().min(1).max(8192)}).strict().parse(request.input)
            const upload = uploads.get(id)
            if (!upload) throw new Error('BOT fetch upload unavailable')
            if (part === 'metadata') { upload.metadata.push(chunk); return null }
            if (upload.format === null) throw new Error('Unexpected BOT fetch body frame')
            if (upload.format === 'binary') {
              if (upload.padded || Buffer.from(chunk,'base64').toString('base64') !== chunk) throw new Error('Invalid BOT fetch binary frame')
              upload.padded = chunk.endsWith('=')
            }
            upload.chunks.push(chunk)
            return null
          }
          const { id } = z.object({id:z.string().uuid()}).strict().parse(request.input)
          if (request.name === 'dispatch') {
            const upload = uploads.get(id)
            if (!upload) throw new Error('BOT fetch upload unavailable')
            uploads.delete(id)
            const body = upload.chunks.join('')
            const input = botFetchRequest.parse({...JSON.parse(upload.metadata.join('')),body:upload.format === 'binary' ? {base64:body} : upload.format === 'text' ? body : null})
            return dispatch(input,id)
          }
          if (request.name === 'metadata') {
            const receipt = receipts.get(id)
            if (!receipt) throw new Error('BOT fetch response metadata unavailable')
            const chunk = receipt.text.slice(receipt.offset,receipt.offset+8192)
            receipt.offset += chunk.length
            if (receipt.offset === receipt.text.length) receipts.delete(id)
            return chunk
          }
          const state = streams.get(id)
          const close = () => { if (state && streams.delete(id)) state.close() }
          if (request.name === 'cancel') { uploads.delete(id); receipts.delete(id); close(); return null }
          if (request.name !== 'pull' || !state) throw new Error('BOT fetch stream unavailable')
          if (state.pulling) throw new Error('Concurrent BOT fetch pull')
          state.pulling = true
          try {
            let data = state.remainder
            if (!data) {
              const next = await state.iterator.next()
              if (next.done) { close(); return null }
              data = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value)
            }
            await authorize(signal)
            if (!streams.has(id)) return null
            const chunk = data.subarray(0,8192)
            state.remainder = data.length > chunk.length ? data.subarray(chunk.length) : undefined
            return Array.from(chunk)
          } catch (error) {
            if (!streams.has(id)) return null
            close(); throw error
          } finally { state.pulling = false }
        }
        if (request.kind === 'channel' && options.channel) {
          const value = await options.channel(request.name, safe(request.input), signal)
          await authorize(signal)
          return value
        }
        if (request.kind === 'storage' && options.storage) {
          const operation = z.enum(['get', 'set', 'delete']).parse(request.name)
          const value = operation === 'set'
            ? z.object({ key: keySchema, value: z.unknown().refine(v => v !== undefined) }).strict().parse(request.input)
            : z.object({ key: keySchema }).strict().parse(request.input)
          return await options.storage(operation, safe(value), signal)
        }
        if (request.kind === 'log' && options.log) {
          const level = z.enum(['info', 'warn', 'error']).parse(request.name)
          const { message } = z.object({ message: z.string().max(4096) }).strict().parse(request.input)
          await options.log(level, safe(message), signal)
          return null
        }
        throw new Error('Bot context capability denied')
      },
    })
    await authorize(options.signal)
    return safe(result.value)
  } finally {
    ended = true
    for (const state of streams.values()) state.close()
    streams.clear()
    uploads.clear()
    receipts.clear()
    for (const reservation of reservations) options.sensitive?.cache.release(reservation.scope, reservation)
    sensitiveValues.clear()
  }
}
