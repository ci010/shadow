/** Disposable first Main for --crash. Only the test coordinator survives.
 * Replicate the synthetic memory store over inherited IPC, never files or argv. */
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { MainRuntimeHandle, MainRuntimeOptions } from '../../src/runtime/main/contracts.ts'

const host = '127.0.0.1'
function checkHome() {
  assert.equal(process.env.HOME, process.cwd())
  assert.match(process.cwd(), /shadow-iroh-acceptance-[a-z0-9]{6}$/i)
}

export async function crashableMain(options: MainRuntimeOptions): Promise<MainRuntimeHandle> {
  checkHome()
  const store = options.iroh?.keyStore
  assert(store?.providerId === 'acceptance-memory' && options.iroh?.host === host && options.gateway?.host === host)
  const worker = fork(new URL(import.meta.url), [], { execArgv: ['--import', import.meta.resolve('tsx')],
    serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const ready = Promise.withResolvers<void>()
  const exited = once(worker, 'exit')
  const fail = () => ready.reject(new Error('Fixture Main failed to start'))
  void exited.then(fail, fail)
  const writes: Promise<void>[] = []
  worker.on('message', message => {
    if (message === 'ready') ready.resolve()
    else {
      const { key, value } = message as { key: string; value: Uint8Array }
      writes.push(store.save(key, value, AbortSignal.timeout(5000)))
    }
  })
  worker.send(options.gateway)
  let stopping: Promise<void> | undefined
  return {
    ready: ready.promise,
    finished: exited.then(() => {}, () => {}),
    shutdown() {
      return stopping ??= (async () => {
        assert(worker.kill('SIGKILL'))
        const [, signal] = await exited
        assert.equal(signal, 'SIGKILL')
        await Promise.all(writes)
      })()
    },
  }
}

if (import.meta.main) {
  checkHome()
  assert(process.send)
  process.once('disconnect', () => process.exit(1))
  const [gateway] = await once(process, 'message')
  assert.equal(gateway.host, host)
  const fetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    assert(url.hostname === host && url.protocol === 'http:')
    return fetch(input, { ...init, redirect: 'error' })
  }
  const { startMainRuntime } = await import('../../src/runtime/main/start.ts')
  const { ConfigSchema } = await import('../../src/config/schema.ts')
  const configPath = join(process.cwd(), 'fixture.json')
  const config = ConfigSchema.parse(JSON.parse(await readFile(configPath, 'utf8')))
  assert.equal(config.agent.workspace, join(process.cwd(), 'home'))
  const keys = new Map<string, Uint8Array>()
  const runtime = await startMainRuntime(config, { configPath, localNodeId: 'acceptance-main', gateway,
    clusterSnapshotPath: join(process.cwd(), 'devices', 'registry.v1.json'),
    iroh: { host, keyStore: { providerId: 'acceptance-memory', load: async key => keys.get(key)?.slice() ?? null,
      async save(key, value) { keys.set(key, value.slice()); process.send!({ key, value }) } } },
  })
  await runtime.ready
  process.send('ready')
}
