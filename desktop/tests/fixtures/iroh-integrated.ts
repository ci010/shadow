import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseIrohInvitation } from '../../../src/network/iroh/admission.ts'
import { runChildPairingCli } from '../../../src/runtime/child-pairing-cli.ts'
import { deriveRuntimePaths } from '../../../src/runtime/runtime-cli.ts'
import { startProductionChildRuntime } from '../../../src/runtime/production-child.ts'
import { ProcessManager } from '../../../src/execution/processes/manager.ts'
import type { ProtectedDeviceKeyStore } from '../../../src/cluster/device-credentials.ts'

// In-process desktop IPC adapter, as in scripts/iroh-acceptance.ts local. The
// production control service handles status and issues the actual UI grant.
class Desktop extends EventEmitter {
  connected = true
  private id = 0
  disconnect() { this.connected = false }
  send(message: object, done: (error: Error | null) => void) {
    const { id, result } = message as { id: number; result: unknown }
    this.emit(String(id), result)
    done(null)
  }
  async request<T>(operation: 'status' | 'grant'): Promise<T> {
    const id = ++this.id
    const reply = once(this, String(id), { signal: AbortSignal.timeout(10_000) })
    this.emit('message', { type: 'shadow-child-control-v1', id, operation })
    return (await reply)[0]
  }
}

export async function integrated(root: string, keyStore: ProtectedDeviceKeyStore, allowed: Set<string>,
  admin: (path: string, method: string, body?: unknown) => Promise<any>,
  electron: (endpoint: string, token: string, disconnect: () => Promise<void>) => Promise<void>) {
  const toggle = (enabled: boolean) => admin('/nodes/v1/iroh', 'PUT', { enabled })
  await toggle(true)
  const { invitation: irohInvitation } = await admin('/pair/v2/offers', 'POST')
  const { offerId, pin, transport } = parseIrohInvitation(irohInvitation)
  assert(!transport.relayUrl && transport.addresses?.length && transport.addresses.every(a => a.startsWith('127.0.0.1:')))
  const localNodeId = 'electron-child'
  const config = { version: 1 as const, mode: 'child' as const, localNodeId, dataDir: join(root, 'child'),
    mainEndpoint: `iroh://${transport.endpointId}`, allowDeviceHome: false, workdirs: [] }
  const bootstrap = join(root, 'bootstrap.json')
  await writeFile(bootstrap, JSON.stringify(config))
  const paths = deriveRuntimePaths(bootstrap, config.dataDir, { platform: process.platform === 'win32' ? 'windows' : 'posix' })
  async function* stdin() { yield JSON.stringify({ offerId, pin, displayName: 'Electron lab', irohInvitation }) }
  await runChildPairingCli(['--config', bootstrap], stdin(), text => assert.equal(JSON.parse(text).state, 'pending'), { keyStore })
  const { fingerprint } = JSON.parse(await readFile(join(dirname(paths.childCredentialPath), 'device-pairing-info.v1.json'), 'utf8'))
  const { pending } = await admin('/nodes/v1/pending', 'GET')
  assert.equal(pending.length, 1)
  assert.equal(pending[0].nodeId, localNodeId)
  assert(fingerprint && fingerprint === pending[0].deviceIdentityFingerprint)
  await admin(`/nodes/v1/pending/${encodeURIComponent(pending[0].pendingId)}/approve`, 'POST', {
    version: 1, expectedDeviceIdentityFingerprint: fingerprint,
  })

  const desktopChannel = new Desktop()
  const processManager = new ProcessManager()
  processManager.spawn = async () => { throw Error('No processes in Electron lab') }
  let endpoint = ''
  const child = await startProductionChildRuntime(config, paths, { keyStore, desktopChannel, processManager,
    fetchChallenge(input, init) {
      const { origin, pathname } = new URL(input instanceof Request ? input.url : input)
      if (!endpoint) {
        assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
        assert.equal(pathname, '/cluster/v1/challenges')
        assert(!allowed.has(origin))
        endpoint = origin
        allowed.add(endpoint)
      }
      assert.equal(origin, endpoint)
      return fetch(input, init)
    },
  })
  async function connection(online: boolean) {
    const signal = AbortSignal.timeout(20_000)
    while (true) {
      const status = await desktopChannel.request<{ connection: string; mainEndpoint: string }>('status')
      assert(status?.connection)
      if ((status.connection === 'connected') === online) {
        assert.equal(status.mainEndpoint, endpoint)
        return
      }
      await delay(100, undefined, { signal })
    }
  }
  try {
    await child.ready
    await connection(true)
    const initial = await desktopChannel.request<string>('grant')
    assert(initial)
    await electron(endpoint, initial, async () => { await toggle(false) })
    await connection(false)
    await toggle(true)
    await connection(true)
    const renewed = await desktopChannel.request<string>('grant')
    assert(renewed && renewed !== initial, 'expected a new grant after reconnect')
    console.log('PAIRED_RECONNECTED')
    await electron(endpoint, renewed, async () => {
      const result = await admin(`/nodes/v1/${localNodeId}/revoke`, 'POST')
      assert.equal(result.state, 'revoked')
    })
    await connection(false)
    assert((await desktopChannel.request('grant')) === null)
    const stale = await fetch(`${endpoint}/api/projects`, { signal: AbortSignal.timeout(8000),
      headers: { Authorization: `ShadowDevice ${renewed}` } }).catch(error => {
      if (error instanceof TypeError && error.message === 'fetch failed') return null
      throw error
    })
    assert(stale === null || stale.status === 401 || stale.status === 403, 'revoked grant still usable')
    console.log('PAIRED_REVOKED')
  } finally { await child.shutdown() }
}
