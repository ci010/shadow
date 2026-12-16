import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { z } from 'zod'
import { fetchShim } from './fetch-shim.ts'
import { botFetchRequest, botFetchResponse, type BotFetchRequest, type BotFetchTransport } from './fetch.ts'
import { validateJsonSchema, redact } from '../execution/grants.ts'
import { credentialScope, sdkSign, type SensitiveSdkOptions } from './sensitive.ts'
import { executeScript } from '../script-runtime/runtime.ts'
import { encodeJson } from '../script-runtime/json-boundary.ts'
import { parseBot, type BotDefinition, BotSourcePathSchema, BotToolNameSchema } from './sdk.ts'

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
  /** Regular Project Agent tools exposed on ctx.tools (e.g. read, write, search, exec, invoke_tool). */
  agentTools?: {
    names: readonly string[]
    call(name: string, input: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
  }
  fetch?: BotFetchTransport
  /** Trusted host-selected binding scope, never guest-provided. */
  sensitive?: SensitiveSdkOptions
  channel?(operation: string, input: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
  storage?(operation: 'get' | 'set' | 'delete', input: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
  log?(level: 'info' | 'warn' | 'error', message: string, signal: AbortSignal): void | Promise<void>
  /** Optional explicit override. Omitted or null means no execution timeout. */
  timeoutMs?: number | null
  /** Optional explicit override. Omitted means no call-count cap. */
  maxCalls?: number
  /** Pre-resolved module/export target (e.g. discovered from entry module). */
  target?: { module: string; export?: string; toolsetExport?: string; toolKey?: string; description?: string; parameters?: Record<string, unknown> }
}

const BOT_TOOL_MARKER = '__shadowBotTool'
const BOT_TOOLSET_MARKER = '__shadowBotToolSet'

const sdkSource = `
export const defineTool = (tool) => {
  if (!tool || typeof tool !== 'object') throw new TypeError('defineTool requires an object');
  return Object.freeze({ ...tool, ${BOT_TOOL_MARKER}: true });
};
export const defineToolSet = (toolset) => {
  if (!toolset || typeof toolset !== 'object' || !toolset.tools || typeof toolset.tools !== 'object') {
    throw new TypeError('defineToolSet requires { tools }');
  }
  return Object.freeze({ ...toolset, ${BOT_TOOLSET_MARKER}: true });
};
`

const entrySource = (
  module: string,
  exported: string | undefined,
  toolName: string,
  toolsetExport: string | undefined,
  toolKey: string | undefined,
  description: string | undefined,
  parameters: Record<string, unknown> | undefined,
  agentToolNames: readonly string[],
) => `
import '@shadow/bot-fetch-shim';
import * as toolModule from ${JSON.stringify('./' + module)};
import bridge from '@shadow/bot-runtime';
const rpc = async (kind, name, input = {}) => {
  try { return await bridge({ kind, name, input }); }
  catch {
    throw new Error('Bot capability failed');
  }
};
const toolNames = ${JSON.stringify(agentToolNames)};
const toolsTarget = Object.create(null);
for (const name of toolNames) {
  toolsTarget[name] = (input = {}) => rpc('tool', name, input && typeof input === 'object' ? input : {});
}
const toolsProxy = new Proxy(Object.freeze(toolsTarget), {
  get(target, prop) {
    if (typeof prop !== 'string') return undefined;
    if (Object.prototype.hasOwnProperty.call(target, prop)) return target[prop];
    if (prop === 'then' || prop === 'toJSON') return undefined;
    return (input = {}) => rpc('tool', prop, input && typeof input === 'object' ? input : {});
  },
});
const ctx = Object.freeze({
  tools: toolsProxy,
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
function locateTool() {
  const tsExport = ${JSON.stringify(toolsetExport ?? null)};
  const key = ${JSON.stringify(toolKey ?? null)};
  if (tsExport && key) {
    const candidate = toolModule[tsExport];
    if (candidate && candidate.${BOT_TOOLSET_MARKER} && candidate.tools) {
      if (Array.isArray(candidate.tools)) {
        return candidate.tools.find(item => item && item.name === key);
      }
      return candidate.tools[key];
    }
  }
  const exp = ${JSON.stringify(exported ?? 'default')};
  const direct = toolModule[exp];
  if (direct && typeof direct.execute === 'function') return direct;
  const targetName = ${JSON.stringify(toolName)};
  for (const [exportKey, value] of Object.entries(toolModule)) {
    if (!value || typeof value !== 'object') continue;
    if (value.${BOT_TOOLSET_MARKER} && value.tools) {
      if (Array.isArray(value.tools)) {
        const hit = value.tools.find(item => item && item.name === targetName);
        if (hit) return hit;
      } else {
        for (const [k, item] of Object.entries(value.tools)) {
          if (item && typeof item.execute === 'function' && (item.name ?? k) === targetName) return item;
        }
      }
    } else if (typeof value.execute === 'function' && (value.name ?? (exportKey === 'default' ? targetName : exportKey)) === targetName) {
      return value;
    }
  }
  return undefined;
}
export async function run(args) {
  const tool = locateTool();
  if (!tool || typeof tool.execute !== 'function') throw new Error('Tool export must be defineTool({execute})');
  const canonical = value => Array.isArray(value) ? '['+value.map(canonical).join(',')+']' : value && typeof value === 'object' ? '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}' : JSON.stringify(value);
  const expectedDesc = ${JSON.stringify(description ?? null)};
  const expectedParams = ${JSON.stringify(parameters ?? null)};
  if (expectedDesc !== null && tool.description !== undefined && tool.description !== expectedDesc) throw new Error('Tool description differs from approved declaration');
  if (expectedParams !== null && tool.parameters !== undefined && canonical(tool.parameters) !== canonical(expectedParams)) throw new Error('Tool parameters differ from approved declaration');
  return await tool.execute(args, ctx);
}
`

const inspectEntrySource = (module: string) => `
import * as mod from ${JSON.stringify('./' + module)};
export async function run() {
  const tools = [];
  const toolsets = [];
  const pushTool = (item, fallbackName, exportName, toolsetExport, toolKey) => {
    if (!item || typeof item !== 'object' || typeof item.execute !== 'function') return;
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : fallbackName;
    if (!name || name === 'default') throw new Error('BOT tool requires an explicit name or named export');
    tools.push({
      name,
      description: typeof item.description === 'string' && item.description.trim() ? item.description.trim() : name,
      ...(typeof item.guidance === 'string' && item.guidance.trim() ? { guidance: item.guidance.trim() } : {}),
      parameters: item.parameters && typeof item.parameters === 'object' && !Array.isArray(item.parameters)
        ? item.parameters : { type: 'object', properties: {}, additionalProperties: false },
      module: ${JSON.stringify(module)},
      ...(exportName !== undefined ? { export: exportName } : {}),
      ...(toolsetExport ? { toolsetExport, toolKey } : {}),
    });
  };
  for (const [exportKey, value] of Object.entries(mod)) {
    if (!value || typeof value !== 'object') continue;
    if (value.${BOT_TOOLSET_MARKER} && value.tools) {
      const setTools = [];
      if (Array.isArray(value.tools)) {
        for (const item of value.tools) {
          if (!item || typeof item !== 'object' || typeof item.execute !== 'function') continue;
          const name = typeof item.name === 'string' ? item.name.trim() : '';
          pushTool(item, name, undefined, exportKey, name);
          setTools.push({ name, ...(typeof item.guidance === 'string' && item.guidance.trim() ? { guidance: item.guidance.trim() } : {}) });
        }
      } else {
        for (const [k, item] of Object.entries(value.tools)) {
          if (!item || typeof item !== 'object' || typeof item.execute !== 'function') continue;
          const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : k;
          pushTool(item, name, undefined, exportKey, k);
          setTools.push({ name, ...(typeof item.guidance === 'string' && item.guidance.trim() ? { guidance: item.guidance.trim() } : {}) });
        }
      }
      toolsets.push({
        id: typeof value.name === 'string' && value.name.trim() ? value.name.trim() : exportKey,
        ...(typeof value.description === 'string' && value.description.trim() ? { description: value.description.trim() } : {}),
        ...(typeof value.instruction === 'string' && value.instruction.trim() ? { instruction: value.instruction.trim() } : {}),
        tools: setTools,
      });
    } else if (typeof value.execute === 'function') {
      pushTool(value, exportKey, exportKey);
    }
  }
  const instruction = typeof mod.instruction === 'string' && mod.instruction.trim() ? mod.instruction.trim() : undefined;
  return { tools, toolsets, ...(instruction ? { instruction } : {}) };
}
`

/** Build the in-memory virtual module map for the worker VM (no esbuild, no host filesystem access). */
function buildVirtualModules(files: Record<string, string>, fetchEnabled: boolean): Record<string, string> {
  const modules: Record<string, string> = Object.create(null)
  modules['shadow/sdk'] = sdkSource
  modules['@shadow/bot-fetch-shim'] = fetchEnabled
    ? fetchShim
    : `Object.defineProperty(globalThis, 'fetch', {value: async () => { throw new TypeError('BOT fetch is unavailable in this execution mode'); }});`
  for (const [path, contents] of Object.entries(files)) {
    if (!/\.(?:[cm]?js|[cm]?ts)$/.test(path)) continue
    BotSourcePathSchema.parse(path)
    // Preserve migration diagnostic for retired @shadow/<capability> imports.
    const legacy = /(?:from|import)\s+['"](@shadow\/[^'"]+)['"]/.exec(contents)
    if (legacy && legacy[1] !== '@shadow/bot-runtime') {
      throw new Error(`Legacy BOT package removed: ${legacy[1]}. Import shadow/sdk; use fetch directly for HTTPS.`)
    }
    modules[path] = contents
  }
  return modules
}

export interface DiscoveredBotTool {
  name: string
  description: string
  guidance?: string
  parameters: Record<string, unknown>
  module: string
  export?: string
  toolsetExport?: string
  toolKey?: string
}

export interface DiscoveredBotToolSet {
  id: string
  description?: string
  instruction?: string
  tools: Array<{ name: string; guidance?: string }>
}

export interface DiscoveredBotEntry {
  tools: DiscoveredBotTool[]
  toolsets: DiscoveredBotToolSet[]
  instruction?: string
}

const discoveredToolSchema = z.object({
  name: BotToolNameSchema,
  description: z.string().min(1).max(2000),
  guidance: z.string().max(16_000).optional(),
  parameters: z.record(z.unknown()),
  module: BotSourcePathSchema,
  export: z.string().optional(),
  toolsetExport: z.string().optional(),
  toolKey: z.string().optional(),
}).strict()

const discoveredEntrySchema = z.object({
  tools: z.array(discoveredToolSchema).max(64),
  toolsets: z.array(z.object({
    id: z.string().min(1).max(128),
    description: z.string().max(2000).optional(),
    instruction: z.string().max(32_000).optional(),
    tools: z.array(z.object({ name: BotToolNameSchema, guidance: z.string().max(16_000).optional() }).strict()).max(64),
  }).strict()).max(32),
  instruction: z.string().max(32_000).optional(),
}).strict()

/** Inspect a BOT entry JS/TS file inside an isolated VM subprocess to discover defineTool/defineToolSet exports. */
export async function inspectBotEntry(
  files: Record<string, string>,
  entry: string,
  signal: AbortSignal = new AbortController().signal,
): Promise<DiscoveredBotEntry> {
  BotSourcePathSchema.parse(entry)
  if (!Object.hasOwn(files, entry)) throw new Error(`BOT entry source not found: ${entry}`)
  const virtualModules = buildVirtualModules(files, false)
  const result = await executeScript({
    code: inspectEntrySource(entry),
    args: {},
    entry: 'run',
    signal,
    policy: { kind: 'restricted', imports: [] },
    virtualModules,
    timeoutMs: 15_000,
    maxCalls: 0,
  })
  return discoveredEntrySchema.parse(result.value)
}

const requestSchema = z.object({
  kind: z.enum(['host', 'fetch', 'channel', 'storage', 'log', 'secrets', 'cache', 'crypto', 'tool']),
  name: z.string().min(1).max(256),
  input: z.record(z.unknown()),
}).strict()
const keySchema = z.string().min(1).max(256)

/** Host callbacks implement capability-scoped operations, not raw clients or arbitrary paths/URLs.
 * Explicit secret capabilities deliberately expose raw credentials to approved SDK code.
 * A fresh restricted child owns each call (Node VM + native stripTypeScriptTypes, no esbuild).
 * No native modules allowed. The existing VM runtime is not an OS sandbox.
 */
export async function executeBotTool(options: ExecuteBotToolOptions): Promise<unknown> {
  const files = { ...options.files }
  const bot = parseBot(files)
  const declaredTool = bot.tools.find(t => t.name === options.tool)
  const target = options.target ?? declaredTool
  if (!target || !options.allowedTools?.includes(options.tool)) throw new Error('Bot tool is not allowed by this binding')
  const toolRecord: BotDefinition['tools'][number] = declaredTool ?? {
    name: options.tool,
    description: target.description ?? options.tool,
    parameters: target.parameters ?? { type: 'object', properties: {}, additionalProperties: false },
    module: target.module,
    ...(target.export ? { export: target.export } : {}),
  }
  const args = JSON.parse(encodeJson(options.args, 'bot arguments', true)) as Record<string, unknown>
  validateJsonSchema(toolRecord.parameters, args)
  const timeoutMs = options.timeoutMs === undefined ? null : options.timeoutMs === null ? null : z.number().int().min(1).parse(options.timeoutMs)
  const maxCalls = options.maxCalls === undefined ? Number.MAX_SAFE_INTEGER : z.number().int().min(0).parse(options.maxCalls)
  if (typeof options.authorize !== 'function') throw new Error('Bot host authorization is required')
  const authorize = async (signal: AbortSignal) => {
    signal.throwIfAborted()
    await options.authorize(structuredClone({ bot, tool: toolRecord, args }), signal)
    signal.throwIfAborted()
  }
  await authorize(options.signal)
  const virtualModules = buildVirtualModules(files, !!options.fetch)
  if (!Object.hasOwn(virtualModules, target.module)) throw new Error(`Bot source not found: ${target.module}`)
  const code = entrySource(
    target.module,
    target.export,
    options.tool,
    options.target?.toolsetExport,
    options.target?.toolKey,
    declaredTool ? declaredTool.description : options.target?.description,
    declaredTool ? declaredTool.parameters : options.target?.parameters,
    options.agentTools?.names ?? [],
  )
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
  const receipts = new Map<string, { text: string; offset: number }>()
  let ended = false
  try {
    const result = await executeScript({
      code, args, entry: 'run', signal: options.signal,
      policy: { kind: 'restricted', imports: ['@shadow/bot-runtime'] },
      virtualModules,
      unbounded: true,
      timeoutMs, maxCalls, botFetchFrames: !!options.fetch,
      callModule: async (name, input, signal) => {
        await authorize(signal)
        if (name !== 'bot-runtime') throw new Error('Bot module capability denied')
        const request = requestSchema.parse(input)
        if (request.kind === 'tool') {
          if (!options.agentTools) throw new Error('Agent tool bridge unavailable')
          const value = await options.agentTools.call(request.name, safe(request.input), signal)
          await authorize(signal)
          return value
        }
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
          const scope = await credentialScope(sdk, toolRecord.module)
          await authorize(signal)
          const value = await sdk.cache.call(scope, request.name, request.input, signal)
          if (request.name === 'acquire' && value && typeof value === 'object' && 'owner' in value) reservations.push({ scope, key: keySchema.parse(request.input.key), owner: String(value.owner) })
          await authorize(signal)
          if (scope !== await credentialScope(sdk, toolRecord.module)) throw new Error('SDK credential rotated')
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
            const { body, stream, close, ...metadata } = response
            const source = stream ?? Readable.from([Buffer.from(body)])
            const dispose = () => { source.destroy(); close?.() }
            // Register the iterator immediately, including when the guest does
            // not consume the body, so errors and teardown still have an owner.
            const iterator = source[Symbol.asyncIterator]()
            try {
              await authorize(signal)
              if (ended) throw new Error('BOT execution ended')
            } catch (error) { dispose(); throw error }
            const hasBody = stream !== null && input.method !== 'HEAD' && ![204, 205, 304].includes(metadata.status)
            if (hasBody) streams.set(id, { iterator, close: dispose })
            else dispose()
            const text = JSON.stringify(metadata)
            receipts.set(id, { text, offset: 0 })
            return { hasBody, metadataLength: text.length }
          }
          if (request.name === 'request') {
            const { format } = z.object({ format: z.enum(['text', 'binary']).nullable() }).strict().parse(request.input)
            const id = randomUUID()
            uploads.set(id, { format, metadata: [], chunks: [] })
            return { id }
          }
          if (request.name === 'upload') {
            const { id, part, chunk } = z.object({ id: z.string().uuid(), part: z.enum(['metadata', 'body']), chunk: z.string().min(1).max(8192) }).strict().parse(request.input)
            const upload = uploads.get(id)
            if (!upload) throw new Error('BOT fetch upload unavailable')
            if (part === 'metadata') { upload.metadata.push(chunk); return null }
            if (upload.format === null) throw new Error('Unexpected BOT fetch body frame')
            if (upload.format === 'binary') {
              if (upload.padded || Buffer.from(chunk, 'base64').toString('base64') !== chunk) throw new Error('Invalid BOT fetch binary frame')
              upload.padded = chunk.endsWith('=')
            }
            upload.chunks.push(chunk)
            return null
          }
          const { id } = z.object({ id: z.string().uuid() }).strict().parse(request.input)
          if (request.name === 'dispatch') {
            const upload = uploads.get(id)
            if (!upload) throw new Error('BOT fetch upload unavailable')
            uploads.delete(id)
            const body = upload.chunks.join('')
            const input = botFetchRequest.parse({ ...JSON.parse(upload.metadata.join('')), body: upload.format === 'binary' ? { base64: body } : upload.format === 'text' ? body : null })
            return dispatch(input, id)
          }
          if (request.name === 'metadata') {
            const receipt = receipts.get(id)
            if (!receipt) throw new Error('BOT fetch response metadata unavailable')
            const chunk = receipt.text.slice(receipt.offset, receipt.offset + 8192)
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
            const chunk = data.subarray(0, 8192)
            state.remainder = data.length > chunk.length ? data.subarray(chunk.length) : undefined
            return Array.from(chunk)
          } catch (error) {
            if (!streams.has(id)) return null
            close(); throw error
          } finally { state.pulling = false }
        }
        if (request.kind === 'channel' && options.channel) {
          try {
            const value = await options.channel(request.name, safe(request.input), signal)
            await authorize(signal)
            return value
          } catch (error) {
            const cause = error instanceof Error && error.cause ? ` (cause: ${safe(error.cause instanceof Error ? error.cause.message : String(error.cause))})` : ''
            const message = safe(error instanceof Error ? error.message : String(error))
            console.warn(`[bot-tool:${options.tool}] channel capability "${request.name}" failed: ${message}${cause}`)
            throw error
          }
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
