import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import test from 'node:test'
import { superviseDesktopDevelopment, waitForRenderer } from './desktop-development.ts'

test('renderer retries slow startup, reports progress and stops logging after success', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] })
  const log = t.mock.method(console, 'log', () => {})
  const probe = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }))
  const ready = waitForRenderer('http://127.0.0.1:5273', new AbortController().signal)
  await Promise.resolve()
  t.mock.timers.tick(249)
  await Promise.resolve()
  assert.equal(probe.mock.callCount(), 1)
  probe.mock.mockImplementation(async () => new Response(null))
  t.mock.timers.tick(40_000)
  await ready
  assert.equal(probe.mock.callCount(), 2)
  assert.equal(log.mock.callCount(), 5)
  assert.match(log.mock.calls[4].arguments[0], /Vite ready in 40.2s/)
  t.mock.timers.tick(10_000)
  assert.equal(log.mock.callCount(), 5)
})

for (const failure of ['HTTP 503', 'ECONNREFUSED']) {
  test(`renderer timeout reports ${failure}`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] })
    t.mock.method(globalThis, 'fetch', async () => {
      if (failure === 'HTTP 503') return new Response(null, { status: 503 })
      throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') })
    })
    const ready = waitForRenderer('http://127.0.0.1:5273', new AbortController().signal)
    await Promise.resolve()
    t.mock.timers.tick(120_000)
    await assert.rejects(ready, new RegExp(`within 120s.*${failure}`))
  })
}

function child() {
  const messages: unknown[] = []
  const emitter = Object.assign(new EventEmitter(), {
    connected: true,
    send(message: unknown, callback: () => void) { messages.push(message); callback() },
    kill() { queueMicrotask(() => emitter.emit('exit', null, 'SIGTERM')); return true },
  })
  return { process: emitter as unknown as ChildProcess, emitter, messages }
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
function fixture() {
  const vite = child(); const electrons: ReturnType<typeof child>[] = []; const builds: ReturnType<typeof child>[] = []
  const buildArgs: string[][] = []
  const signals = new EventEmitter() as NodeJS.Process
  const supervisor = superviseDesktopDevelopment({ vite: vite.process, signals, ready: async () => {},
    spawnElectron() { const next = child(); electrons.push(next); return next.process },
    spawnBuild(args) { buildArgs.push([...args]); const next = child(); builds.push(next); return next.process },
  })
  return { vite, electrons, builds, buildArgs, signals, supervisor }
}

test('restart waits for exit, rebuilds sequentially, keeps Vite and reconnects endpoints', async () => {
  const f = fixture(); const running = f.supervisor.run(); await tick()
  const old = f.electrons[0]!
  old.emitter.emit('message', { type: 'shadow:dev-restart', extra: true })
  old.emitter.emit('message', { type: 'shadow:dev-restart' })
  old.emitter.emit('message', { type: 'shadow:dev-restart' })
  await tick(); assert.equal(f.builds.length, 0); assert.equal(f.electrons.length, 1)
  old.emitter.emit('exit', 0, null); await tick()
  assert.equal(f.builds.length, 1)
  f.builds[0]!.emitter.emit('exit', 0, null); await tick()
  assert.deepEqual(f.buildArgs, [['build', '--development'], ['--filter', '@shadow/desktop', 'build']])
  f.builds[1]!.emitter.emit('exit', 0, null); await tick()
  assert.equal(f.electrons.length, 2)
  f.electrons[1]!.emitter.emit('message', { type: 'shadow:runtime-ready', apiBase: 'http://127.0.0.1:1234' })
  assert.ok(f.vite.messages.some(value => (value as { type: string }).type === 'shadow:runtime-ready'))
  f.electrons[1]!.emitter.emit('exit', 0, null); await running
  assert.equal(old.emitter.listenerCount('message'), 0)
  assert.equal(f.signals.listenerCount('SIGINT'), 0)
})

test('failed rebuild shuts down without respawn', async () => {
  const f = fixture(); const running = f.supervisor.run(); const rejected = assert.rejects(running, /exited with code 7/)
  await tick(); f.electrons[0]!.emitter.emit('message', { type: 'shadow:dev-restart' })
  f.electrons[0]!.emitter.emit('exit', 0, null); await tick()
  f.builds[0]!.emitter.emit('exit', 7, null); await rejected
  assert.equal(f.electrons.length, 1)
})

test('signals during rebuild cancel ownership and prevent respawn', async () => {
  const f = fixture(); const running = f.supervisor.run(); await tick()
  f.electrons[0]!.emitter.emit('message', { type: 'shadow:dev-restart' })
  f.electrons[0]!.emitter.emit('exit', 0, null); await tick()
  f.signals.emit('SIGINT'); await running
  assert.equal(f.electrons.length, 1); assert.equal(f.builds.length, 1)
})

test('spawn errors and renderer readiness failures stop all children', async () => {
  const f = fixture(); const running = f.supervisor.run(); const rejected = assert.rejects(running, /spawn failed/)
  await tick(); f.electrons[0]!.emitter.emit('error', new Error('spawn failed')); await rejected
  const vite = child()
  await assert.rejects(superviseDesktopDevelopment({ vite: vite.process, ready: async () => { throw new Error('not ready') },
    spawnElectron() { throw new Error('unexpected') }, spawnBuild() { throw new Error('unexpected') },
  }).run(), /not ready/)
})
