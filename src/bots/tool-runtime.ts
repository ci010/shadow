import { posix } from 'node:path'
import { build } from 'esbuild'
import ts from 'typescript'
import { z } from 'zod'
import { CapabilityError, validateJsonSchema, redact } from '../execution/grants.ts'
import { credentialScope, sdkSign, type SensitiveSdkOptions } from './sensitive.ts'
import { executeScript, ScriptCallError } from '../script-runtime/runtime.ts'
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
  services?(name: string, input: Record<string, unknown>, signal: AbortSignal, sanitize: (value: unknown) => unknown): Promise<unknown>
  /** Trusted host-selected binding scope, never guest-provided. */
  sensitive?: SensitiveSdkOptions
  sensitiveService?(name: string): boolean
  channel?(operation: string, input: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
  storage?(operation: 'get' | 'set' | 'delete', input: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
  log?(level: 'info' | 'warn' | 'error', message: string, signal: AbortSignal): void | Promise<void>
  timeoutMs?: number
  maxCalls?: number
}

const sdkSource = 'export const defineTool = (tool) => tool;'
const entrySource = (module: string, exported: string, description:string, parameters:Record<string,unknown>) => `
import * as toolModule from ${JSON.stringify('./' + module)};
import bridge from '@shadow/bot-runtime';
const rpc = async (kind, name, input = {}) => {
  try { return await bridge({ kind, name, input }); }
  catch (cause) {
    const error = new Error('Bot capability failed');
    if (Number.isInteger(cause?.status) && cause.status >= 100 && cause.status <= 599) error.status = cause.status;
    throw error;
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
  services: Object.freeze({call: (name, input) => rpc('services', name, input)}),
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
async function bundle(files: Record<string, string>, tool: BotDefinition['tools'][number]): Promise<string> {
  const result = await build({
    entryPoints: ['bot-entry'],
    bundle: true, write: false, format: 'esm', platform: 'neutral', target: 'es2024', logLevel: 'silent',
    plugins: [{ name: 'bot-package-only', setup(builder) {
      builder.onResolve({ filter: /.*/ }, args => {
        if (args.kind === 'entry-point') return { path: 'entry', namespace: 'bot-entry' }
        if (args.path === '@shadow/bot-runtime' && args.namespace === 'bot-entry') return { path: args.path, external: true }
        if (args.path === '@shadow/bot-sdk') return { path: 'sdk', namespace: 'bot-sdk' }
        if (tool.imports.includes(args.path)) throw new Error(`Bot service imports are no longer supported: ${args.path}. Use ctx.services.call instead.`)
        if (!args.path.startsWith('./') && !args.path.startsWith('../')) throw new Error(`Bot import denied: ${args.path}`)
        const path = posix.normalize(posix.join(args.namespace === 'bot-files' ? posix.dirname(args.importer) : '', args.path))
        BotSourcePathSchema.parse(path)
        if (!Object.hasOwn(files, path) || !/\.(?:[cm]?js|[cm]?ts)$/.test(path)) throw new Error(`Bot source not found: ${path}`)
        return { path, namespace: 'bot-files' }
      })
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

const requestSchema = z.object({ kind: z.enum(['host', 'services', 'channel', 'storage', 'log', 'secrets', 'cache', 'crypto']), name: z.string().min(1).max(128), input: z.record(z.unknown()) }).strict()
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
  const code = await bundle(files, tool)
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
  try {
    const result = await executeScript({
      code, args, entry: 'run', signal: options.signal,
      policy: { kind: 'restricted', imports: ['@shadow/bot-runtime'] },
      timeoutMs, maxCalls,
      callModule: async (name, input, signal) => {
        await authorize(signal)
        if (name !== 'bot-runtime') throw new Error('Bot module capability denied')
        const request = requestSchema.parse(input)
        if (request.kind === 'secrets') {
          if (!tool.imports.includes('@shadow/secrets') || !options.sensitive || request.name !== 'get') throw new Error('SDK secret capability denied')
          const { secretRef } = z.object({ secretRef: keySchema }).strict().parse(request.input)
          if (!options.sensitive.capabilities.secrets.some(grant => grant.secretRef === secretRef && grant.modules.includes(tool.module))) throw new Error('SDK secret reference denied')
          const value = await options.sensitive.resolveSecret(secretRef)
          await authorize(signal)
          if (!value) throw new Error('SDK credential unavailable')
          remember(value)
          return value
        }
        if (request.kind === 'crypto') {
          if (!tool.imports.includes('@shadow/crypto')) throw new Error('SDK crypto capability denied')
          if (request.name === 'base64url') {
            const { text } = z.object({ text: z.string().max(65_536) }).strict().parse(request.input)
            return Buffer.from(text).toString('base64url')
          }
          if (request.name !== 'sign') throw new Error('SDK crypto operation denied')
          const value = sdkSign(request.input); remember(value); return value
        }
        if (request.kind === 'cache') {
          const sdk = options.sensitive
          if (!sdk || !tool.imports.includes('@shadow/sensitive-cache') || !sdk.capabilities.sensitiveCache.includes(tool.module)) throw new Error('SDK sensitive cache capability denied')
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
          if (!bot.hostCapabilities?.includes(operation)) throw new Error('BOT host operation is not approved.')
          return await options.host(operation, safe(request.input), signal)
        }
        if (request.kind === 'services' && options.services) {
          const sensitive = options.sensitiveService?.(request.name) ?? false
          try {
            const value = await options.services(request.name, request.input, signal, safe)
            await authorize(signal)
            if (sensitive) remember(value)
            return value
          } catch (error) {
            if (error instanceof CapabilityError && error.code === 'http_status') throw new ScriptCallError('http_status', undefined, error.status)
            throw new Error('BOT service capability failed')
          }
        }
        if (request.kind === 'channel' && options.channel) {
          if (request.name === 'discord_attachment_bytes' && !tool.imports.includes('@shadow/discord-attachments')) throw new Error('SDK attachment bytes capability denied')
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
    for (const reservation of reservations) options.sensitive?.cache.release(reservation.scope, reservation)
    sensitiveValues.clear()
  }
}
