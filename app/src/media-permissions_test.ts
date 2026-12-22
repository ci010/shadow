import assert from 'node:assert/strict'
import test from 'node:test'

// One synthetic browser client. No physical capture, user profile or native grants.
const data = new Map<string, string>()
let writable = true
const host = Object.assign(new EventTarget(), { localStorage: {
  getItem: (key: string) => data.get(key) ?? null,
  setItem(key: string, value: string) {
    if (!writable) throw new Error('Storage unavailable')
    data.set(key, value)
  },
} })
Object.defineProperty(globalThis, 'window', { configurable: true, value: host })
const { mediaChoice, setMediaChoice, mediaUnsaved, lastMediaUse } = await import('./media-permissions.ts')
const { acquireIoSources, captureStartLabel, listAudioInputs, sourceCaptureLabel } = await import('./io/adapters.ts')
const { prepareMicrophone, recordMicrophone } = await import('./audio-input.ts')
const { installMobileCaptureRestriction } = await import('./io/mobile-policy.ts')
let acquisitions = 0, stopped = 0, closed = 0
const stream = { getTracks: () => [{ stop() { stopped++ } }] }
const request = async () => { acquisitions++; return stream }
const devices = { getUserMedia: request, getDisplayMedia: request }
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: devices } })
const context = class {
  sampleRate = 48000
  async resume() {}
  async close() { closed++ }
  createMediaStreamSource() { return { connect() {}, disconnect() {} } }
  createScriptProcessor() { return { connect() {}, disconnect() {} } }
  createGain() { return { gain: {}, connect() {}, disconnect() {} } }
}
Object.assign(host, { AudioContext: context })
Object.assign(globalThis, { AudioContext: context })
const camera = { id: 'cam', kind: 'camera', mode: 'recording' } as const
const screen = { id: 'screen', kind: 'screen', mode: 'recording' } as const

test.beforeEach(() => {
  data.clear(); acquisitions = stopped = closed = 0
  devices.getUserMedia = devices.getDisplayMedia = request
})

test('mixed requests disclose microphone use and avoid single-device Start labels', () => {
  const mic = { id: 'mic', kind: 'microphone' } as const
  const combined = { ...camera, audio: true }
  assert.equal(sourceCaptureLabel(combined), 'camera + microphone')
  for (const sources of [[mic, camera], [screen, mic], [combined], [camera, screen]]) {
    assert.equal(captureStartLabel(sources), 'Start capture')
  }
  assert.equal(captureStartLabel([mic]), 'Record audio')
  assert.equal(captureStartLabel([screen]), 'Share screen')
  assert.equal(captureStartLabel([camera]), 'Start camera')
})

test('default gesture does not persist a grant; last use is local and separate from access', async () => {
  assert.equal(mediaChoice('camera'), 'allow')
  assert.equal(acquisitions, 0)
  const capture = acquireIoSources([camera])
  assert.equal(acquisitions, 1)
  await capture.ready
  assert.equal(mediaChoice('camera'), 'allow')
  assert.ok(lastMediaUse('camera'))
  capture.close()
  setMediaChoice('screen', 'allow')
  assert.equal(data.get('shadow.media.screen'), 'allow')
  assert.equal(acquisitions, 1)
  data.set('shadow.media.screen', 'unknown')
  assert.equal(mediaChoice('screen'), 'allow')
})

test('block preflights the entire request including camera audio before opening any source', async () => {
  setMediaChoice('microphone', 'block')
  assert.throws(() => prepareMicrophone(), /blocked/)
  await assert.rejects(listAudioInputs(), /blocked/)
  assert.throws(() => acquireIoSources([screen, { ...camera, audio: true }]), /blocked/)
  assert.equal(acquisitions, 0)
  const capture = acquireIoSources([screen])
  await capture.ready
  setMediaChoice('screen', 'block')
  assert.equal(stopped, 1)
  assert.throws(() => acquireIoSources([screen]), /blocked/)
})

test('cross-tab block stops active tracks, including late picker results after re-allow', async () => {
  const pending = Promise.withResolvers<typeof stream>()
  devices.getDisplayMedia = () => pending.promise
  const capture = acquireIoSources([camera, screen])
  await Promise.resolve()
  const key = 'shadow.media.camera'
  data.set(key, 'block')
  host.dispatchEvent(Object.assign(new Event('storage'), { key, newValue: 'block' }))
  assert.equal(stopped, 1)
  setMediaChoice('camera', 'allow')
  pending.resolve(stream)
  await assert.rejects(capture.ready, /cancelled/)
  assert.equal(stopped, 2)
})

test('composer block cancels an active recording and reports why, without restarting', async () => {
  let reason = ''
  const recording = await recordMicrophone(undefined, { onBlocked: message => { reason = message } })
  setMediaChoice('microphone', 'block')
  assert.match(reason, /blocked/)
  assert.equal(stopped, 1)
  assert.equal(closed, 1)
  await assert.rejects(recording.stop(), /cancelled/)
  setMediaChoice('microphone', 'allow')
  assert.equal(acquisitions, 1)
})

test('allow never overrides native mobile restrictions', t => {
  t.after(installMobileCaptureRestriction())
  setMediaChoice('microphone', 'allow')
  assert.throws(() => prepareMicrophone(), /not supported by this mobile client/)
  assert.equal(acquisitions, 0)
})

test('storage failure keeps a disclosed in-tab block', t => {
  writable = false
  t.after(() => { writable = true; setMediaChoice('camera', 'allow') })
  setMediaChoice('camera', 'block')
  assert.equal(mediaUnsaved('camera'), true)
  assert.throws(() => acquireIoSources([camera]), /blocked/)
})

test('I/O block during desktop arming revokes both pending and acknowledged grants', async t => {
  const { IoExecution } = await import('./io/execution.ts')
  const { parseIoDefinition } = await import('../../src/io/contracts.ts')
  const grant = Promise.withResolvers<{ expiresAt: number }>()
  let revoked = 0
  const execution = new IoExecution({
    base: 'https://main.example', grant: { clientId: 'test', clientToken: 'test', leaseToken: 'test' }, change() {},
    run: {
      version: 1, id: 'test', projectId: 'default', sessionId: 'web:test', revision: 'revision',
      definition: parseIoDefinition({
        version: 1, title: 'Camera request', purpose: 'Synthetic permission check',
        endpoint: 'ws://127.0.0.1:8765/io', sources: [camera], limits: { durationMs: 60_000, maxBytes: 1024 * 1024 }, ui: [],
      }),
      status: 'awaiting_consent', backendStatus: 'ready', createdAt: new Date().toISOString(), bytes: 0, artifacts: [],
    },
    desktop: { arm: () => grant.promise, revoke: async () => { revoked++ } }, hasUserActivation: () => true,
    request: async <T>() => ({ run: { status: 'denied' } }) as T,
  })
  t.after(() => execution.dispose())
  const starting = execution.start()
  setMediaChoice('camera', 'block')
  assert.equal(revoked, 1)
  grant.resolve({ expiresAt: Date.now() + 5000 })
  await starting
  assert.equal(revoked, 2)
  assert.match(execution.error, /blocked/)
  assert.equal(acquisitions, 0)
})
