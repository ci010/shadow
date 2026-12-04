import vm from 'node:vm'
import { posix } from 'node:path'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

async function htmlModuleSource(): Promise<string> {
  if (!import.meta.url.endsWith('.ts')) return readFile(new URL('./html-module.bundle.js', import.meta.url), 'utf8')
  const { build } = await import('esbuild')
  const result = await build({
    entryPoints: [fileURLToPath(new URL('./html-module.ts', import.meta.url))],
    inject: [fileURLToPath(new URL('./html-base64.ts', import.meta.url))],
    bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2024',
  })
  return result.outputFiles[0].text
}
import { stripTypeScriptTypes } from 'node:module'
import { pathToFileURL } from 'node:url'
import { types } from 'node:util'
import { registerTypeScriptLoader } from '../utils/typescript.ts'
import { isBotFetchBroker, isBotFetchContinuation } from './bot-fetch-frames.ts'
import { checkTextSize, decodeJson, encodeJson } from './json-boundary.ts'
import {
  callFailureMessage, ParentPacketSchema, validateImports,
  type CallFailure, type ChildPacket, type ParentPacket,
} from './protocol.ts'

let started = false
let failed = false
let completed = false
let host = false
let javascript = false
let testDiagnostics = false
let idleScript = false
let calls = 0
let sequence = 0
const pending = new Map<number, { resolve: (json: string) => void; reject: (error: Error) => void }>()
const callFailures = new WeakMap<object, CallFailure>()

function send(packet: ChildPacket): void {
  if (!process.connected) return
  process.send!(packet, error => { if (error) process.exit(1) })
}

function fail(code: Extract<ChildPacket, { type: 'error' }>['code'], error?: unknown): void {
  if (failed || completed) return
  failed = true
  const failure = error && typeof error === 'object' ? callFailures.get(error) : undefined
  send({
    type: 'error', code: failure ? 'capability_failed' : code,
    ...(failure ? { failure } : {}),
    ...((host || javascript) && types.isNativeError(error) ? { message: error.message.slice(0, 4096) } : {}),
    ...(testDiagnostics && code === 'guest_failed' && !failure && types.isNativeError(error)
      ? { diagnostic: `${error.name}: ${error.message}`.slice(0, 4096) } : {}),
  })
}

process.on('disconnect', () => process.exit(0))
process.on('uncaughtException', error => fail('guest_failed', error))
process.on('unhandledRejection', error => fail('guest_failed', error))

async function execute(packet: Extract<ParentPacket, { type: 'start' }>): Promise<void> {
  javascript = packet.policy.kind === 'javascript'
  host = packet.policy.kind === 'host'
  testDiagnostics = packet.policy.kind === 'restricted' && packet.policy.mode === 'test'
  // Windows/libuv may insert profile/PATH variables despite an explicit env.
  const environmentKeys = new Set(packet.envKeys.map(key => key.toUpperCase()))
  for (const key of Object.keys(process.env)) {
    if (!environmentKeys.has(key.toUpperCase())) delete process.env[key]
  }
  checkTextSize(packet.code, 'source')
  decodeJson(packet.args, 'input')
  const allowed = new Set(packet.policy.kind === 'restricted'
    ? validateImports(packet.policy.imports, packet.policy.mode)
    : packet.toolNames.map(name => `@shadow/${name}`))
  const sandbox = Object.create(null) as Record<string, unknown>
  if (host) {
    registerTypeScriptLoader()
    // Preserve Node's web APIs and normal host globals without replacing the VM
    // realm's intrinsic prototypes (JSON inputs/outputs remain plain data).
    const intrinsics = new Set(vm.runInNewContext('Object.getOwnPropertyNames(globalThis)') as string[])
    for (const key of Object.getOwnPropertyNames(globalThis)) {
      if (!intrinsics.has(key) || key === 'console') {
        Object.defineProperty(sandbox, key, Object.getOwnPropertyDescriptor(globalThis, key)!)
      }
    }
    sandbox.global = sandbox
  } else {
    sandbox.console = undefined
  }
  const context = vm.createContext(sandbox, {
    name: 'script', codeGeneration: { strings: host, wasm: host },
  })
  if (javascript) {
    let logBytes = 0
    sandbox.console = vm.runInContext(`(emit) => {
      const stringify = JSON.stringify, text = String;
      const send = (error, values) => {
        const line = values.map(value => typeof value === 'string' ? value : stringify(value) ?? text(value)).join(' ');
        emit(error, line.slice(0, 16384));
      };
      return Object.freeze({ log: (...values) => send(false, values), error: (...values) => send(true, values) });
    }`, context)((error: boolean, text: string) => {
      if (failed || completed) return
      logBytes += Buffer.byteLength(text) + 1
      if (logBytes > 64 * 1024) { fail('output_limit'); return }
      send({ type: 'log', stream: error ? 'stderr' : 'stdout', text })
    })
  }
  const realm = vm.runInContext('({ object: Object.prototype, array: Array.prototype })', context) as {
    object: object; array: object
  }
  const parse = vm.runInContext('JSON.parse', context) as (text: string) => unknown
  // Await entry values inside the guest realm: host await would give hostile
  // thenables (including a replaced Promise.prototype.then) host resolvers.
  // The private finish bridge returns void and is never exported to guest code.
  const entryAdapter = vm.runInContext(`(finish) => (run, args) => {
    void (async () => {
      try { finish(await run(args), false); }
      catch (error) { finish(error, true); }
    })();
  }`, context) as (finish: (value: unknown, failure: boolean) => void) =>
    (run: unknown, args: unknown) => void
  const modules = new Map<string, Promise<vm.SyntheticModule | vm.SourceTextModule>>()
  const loads = new Map<vm.Module, Promise<void>>()
  const call = async (name: string, input: unknown = {}, inference = false, raw = false): Promise<unknown> => {
    if (failed || completed) throw new Error('Execution ended.')
    const bot = packet.botFetchFrames === true && !inference && isBotFetchBroker(packet.policy, name)
    if (!bot && ++calls > packet.maxCalls) {
      fail('capability_limit')
      throw new Error('Module call limit exceeded.')
    }
    let json: string
    try {
      json = encodeJson(input, 'module input', true, realm)
    } catch {
      fail('invalid_json')
      throw new Error('Invalid module input.')
    }
    if (bot && !isBotFetchContinuation(JSON.parse(json)) && ++calls > packet.maxCalls) {
      fail('capability_limit')
      throw new Error('Module call limit exceeded.')
    }
    const id = ++sequence
    process.channel?.ref()
    const result = new Promise<string>((resolve, reject) => pending.set(id, { resolve, reject }))
    send(inference ? { type: 'infer', id, json } : { type: 'call', id, name, json })
    const jsonResult = await result
    return raw ? jsonResult : parse(jsonResult)
  }
  if (host) {
    const globals: Record<string, unknown> = {
      ...(packet.inferEnabled ? { infer: (input: unknown) => call('infer', input, true) } : {}),
      pipe: async (value: unknown, ...fns: Array<(value: unknown) => unknown>) => {
        let result = await value
        for (const fn of fns) result = await fn(result)
        return result
      },
      json: (value: unknown) => typeof value === 'string' ? JSON.parse(value) : value,
      lines: (value: string) => value.split('\n').filter(Boolean),
      map: (array: unknown[], fn: (value: unknown, index: number) => unknown) => Promise.all(array.map(fn)),
      pick: (value: Record<string, unknown>, key: string) => value[key],
      flat: (value: unknown[]) => value.flat(),
      filter: (array: unknown[], fn: (value: unknown) => boolean) => array.filter(fn),
      join: (value: unknown[], separator = '\n') => value.join(separator),
      count: (value: unknown[] | string) => value.length,
    }
    for (const name of packet.toolNames) {
      if (name in globals || name in globalThis || name === 'arguments') continue
      globals[name] = (input: unknown = {}) => call(name, input)
    }
    Object.assign(sandbox, globals)
    Object.assign(globalThis, globals)
  }
  const virtualFiles = packet.virtualModules
  const resolveVirtualKey = (specifier: string, referrer?: vm.Module): string | undefined => {
    if (!virtualFiles) return undefined
    if (Object.hasOwn(virtualFiles, specifier)) return specifier
    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      const refId = referrer?.identifier ?? ''
      const baseDir = refId.startsWith('bot-file:') ? posix.dirname(refId.slice('bot-file:'.length)) : ''
      const normalized = posix.normalize(baseDir && baseDir !== '.' ? posix.join(baseDir, specifier) : specifier)
      if (!normalized.startsWith('..') && !normalized.startsWith('/') && Object.hasOwn(virtualFiles, normalized)) {
        return normalized
      }
    }
    return undefined
  }
  const identifier = javascript ? 'shadow:exec' : pathToFileURL(packet.filename).href
  const resolveModule = async (specifier: string, referrer?: vm.Module): Promise<vm.SyntheticModule | vm.SourceTextModule> => {
    const virtualKey = resolveVirtualKey(specifier, referrer)
    if (virtualKey !== undefined) {
      const cacheKey = `virtual:${virtualKey}`
      let existing = modules.get(cacheKey)
      if (!existing) {
        existing = (async () => {
          const raw = virtualFiles![virtualKey]!
          const isBotEntry = virtualKey.startsWith('@shadow/')
          const id = isBotEntry ? virtualKey : `bot-file:${virtualKey}`
          const transpiled = /\.(?:ts|mts|cts)$/i.test(virtualKey)
            ? stripTypeScriptTypes(raw, { mode: 'transform', sourceUrl: id })
            : raw
          return new vm.SourceTextModule(transpiled, {
            context,
            identifier: id,
            importModuleDynamically: async (dynSpec, dynRef) => dynamicImport(dynSpec, dynRef),
          })
        })()
        modules.set(cacheKey, existing)
      }
      return existing
    }
    if (virtualFiles && specifier === '@shadow/bot-runtime' && referrer && (referrer.identifier === identifier || referrer.identifier === '@shadow/bot-fetch-shim')) {
      // Only the host-generated entry/fetch shim may bind @shadow/bot-runtime.
    } else if (virtualFiles && specifier === '@shadow/bot-runtime') {
      fail('import_denied')
      throw new Error('Import denied.')
    }
    if (((!host || specifier.startsWith('@shadow/')) && !allowed.has(specifier)) &&
      !(javascript && packet.inferEnabled && specifier === '@shadow/infer')) {
      fail('import_denied')
      throw new Error('Import denied.')
    }
    let existing = modules.get(specifier)
    if (!existing) {
      existing = (async () => {
        if (specifier === '@shadow/html') {
          return new vm.SourceTextModule(await htmlModuleSource(), { context, identifier: specifier })
        }
        if (specifier.startsWith('@shadow/')) {
          // Public adapters, promises, errors and JSON results must all belong
          // to the guest realm. A guest arrow returning a host Promise is not
          // sufficient: its constructor would still expose the host Function.
          const adapter = vm.runInContext(`(bridge) => {
            const parse = JSON.parse, PromiseCtor = Promise, ErrorCtor = Error;
            return (input = {}) => new PromiseCtor((resolve, reject) => {
              bridge(input, (text, failure) => {
                if (!failure) { resolve(parse(text)); return; }
                const info = parse(text);
                const error = new ErrorCtor(info.message);
                if (info.code !== undefined) error.code = info.code;
                if (info.status !== undefined) error.status = info.status;
                reject(error);
                return error;
              });
            });
          }`, context) as (bridge: (input: unknown, settle: (text: string, failure: boolean) => unknown) => void) =>
            (input?: unknown) => Promise<unknown>
          const invoke = adapter((input, settle) => {
            // Return void; never hand the host Promise or exception to guests.
            void (async () => {
              try {
                const result = await call(specifier.slice('@shadow/'.length), input, javascript && specifier === '@shadow/infer', true)
                settle(result as string, false)
              } catch (error) {
                const failure = error && typeof error === 'object' ? callFailures.get(error) : undefined
                const guestError = settle(JSON.stringify({
                  message: failure ? ((host || javascript) && failure.message ? failure.message : callFailureMessage(failure)) : 'Script module call failed.',
                  ...(failure ? { code: failure.code, status: failure.status } : {}),
                }), true)
                if (failure && guestError && typeof guestError === 'object') callFailures.set(guestError, failure)
              }
            })().catch(error => fail('guest_failed', error))
          })
          const fetchFactory = vm.runInContext(
            '(invoke) => (path, options = {}) => { if (typeof path !== "string" || !options || typeof options !== "object" || Array.isArray(options)) throw new TypeError("fetch requires a path and options object"); return invoke({ ...options, path, method: options.method ?? "GET" }) }',
            context,
          ) as (sendRequest: (input: unknown) => Promise<unknown>) =>
            (path: string, options?: Record<string, unknown>) => Promise<unknown>
          const fetch = fetchFactory(invoke)
          const exports = specifier === '@shadow/fetch' ? ['default', 'call', 'fetch'] : ['default', 'call']
          return new vm.SyntheticModule(exports, function () {
            this.setExport('default', invoke)
            this.setExport('call', invoke)
            if (specifier === '@shadow/fetch') this.setExport('fetch', fetch)
          }, { context, identifier: specifier })
        }
        // Native imports intentionally retain Node APIs and their host realm.
        // Even a PURE_NODE_MODULES grant is host-realm trust, not a sandbox
        // guarantee: native function constructors can reach Node globals.
        // Callers requiring isolation must grant only @shadow JSON bridges.
        const resolved = host ? import.meta.resolve(specifier, identifier) : specifier
        const native = await import(resolved) as Record<string, unknown>
        return new vm.SyntheticModule(Object.keys(native), function () {
          for (const key of Object.keys(native)) this.setExport(key, native[key])
        }, { context, identifier: resolved })
      })()
      modules.set(specifier, existing)
    }
    return existing
  }
  const dynamicImport = async (specifier: string, referrer?: vm.Module): Promise<vm.Module> => {
    const module = await resolveModule(specifier, referrer)
    let load = loads.get(module)
    if (!load) {
      load = (async () => {
        if (module.status === 'unlinked') await module.link((s, ref) => resolveModule(s, ref))
        if (module.status === 'linked') await module.evaluate()
      })()
      loads.set(module, load)
    }
    await load
    return module
  }
  if (javascript) {
    // Bind only the capabilities admitted by the parent, using the same
    // guest-realm functions and call path as the compatible static imports.
    const names = packet.inferEnabled ? [...packet.toolNames, 'infer'] : packet.toolNames
    for (const name of names) {
      const module = await dynamicImport(`@shadow/${name}`)
      Object.defineProperty(sandbox, name, { value: Reflect.get(module.namespace, 'default') })
    }
  }
  const code = /\.(?:ts|mts)$/i.test(packet.filename)
    ? stripTypeScriptTypes(packet.code, { mode: host ? 'transform' : 'strip', sourceUrl: identifier })
    : packet.code
  const source = new vm.SourceTextModule(code, {
    context, identifier, ...(javascript ? {} : { importModuleDynamically: (spec, ref) => dynamicImport(spec, ref) }),
    initializeImportMeta: meta => {
      meta.url = identifier
      if (host) {
        meta.filename = packet.filename
        meta.resolve = (specifier: string) => import.meta.resolve(specifier, identifier)
      }
    },
  })
  await source.link((s, ref) => resolveModule(s, ref))
  await source.evaluate()
  if (failed) return
  const namespace = source.namespace as { run?: unknown; default?: unknown; main?: unknown }
  const run = namespace.run ?? namespace.default ?? (packet.entry === 'script' ? namespace.main : undefined)
  if (typeof run !== 'function' && packet.entry === 'run') {
    fail('invalid_entry')
    return
  }
  const json = await new Promise<string | undefined>(resolve => {
    const finish = (result: unknown, failure: boolean): void => {
      if (failure) { fail('guest_failed', result); resolve(undefined); return; }
      try {
        resolve(encodeJson(result === undefined && packet.entry === 'script' ? null : result, 'output', false, realm))
      } catch {
        fail('invalid_json')
        resolve(undefined)
      }
    }
    if (typeof run === 'function') entryAdapter(finish)(run, parse(packet.args))
    else finish(null, false)
  })
  if (failed || json === undefined) return
  const complete = () => {
    if (failed || completed) return
    completed = true
    send({ type: 'result', json })
  }
  if (host && packet.entry === 'script' && typeof run !== 'function') {
    // IPC itself must not keep a top-level daemon alive, but pending tool calls
    // must. Real timers/sockets keep it running until they finish or cancellation.
    idleScript = true
    process.once('beforeExit', complete)
    if (!pending.size) process.channel?.unref()
  } else {
    complete()
  }
}

process.on('message', raw => {
  if (failed || completed) return
  try {
    const packet = ParentPacketSchema.parse(raw)
    if (packet.type === 'start') {
      if (started) {
        fail('protocol_error')
        return
      }
      started = true
      void execute(packet).catch(error => fail('guest_failed', error))
    } else {
      const callback = pending.get(packet.id)
      if (!started || !callback) {
        fail('protocol_error')
        return
      }
      pending.delete(packet.id)
      if (packet.type === 'response') {
        decodeJson(packet.json, 'module response')
        callback.resolve(packet.json)
      } else {
        const error = new Error(host && packet.failure.message ? packet.failure.message : callFailureMessage(packet.failure))
        Object.assign(error, {
          code: packet.failure.code,
          ...(packet.failure.status !== undefined ? { status: packet.failure.status } : {}),
        })
        callFailures.set(error, packet.failure)
        callback.reject(error)
      }
      if (idleScript && !pending.size) process.channel?.unref()
    }
  } catch {
    fail('protocol_error')
  }
})
