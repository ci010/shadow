// Explicit offline migration of an existing approved Child. Never a startup fallback.
import { randomUUID } from 'node:crypto'
import { mkdtemp, open, readFile, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { AtomicDeviceCredentialReferenceStore } from '../cluster/device-credential-reference-store.ts'
import { ProtectedEd25519DeviceCredentialProvider, resolveDeviceCredentialForConnect,
  type ProtectedDeviceKeyStore, type ResolvedDeviceCredential } from '../cluster/device-credentials.ts'
import { createPlatformDeviceKeyStore } from '../cluster/protected-device-key-stores.ts'
import { requestDeviceUiGrant } from '../cluster/device-challenge-client.ts'
import { matchesLegacyUpgrade, upgradeMessage, upgradePath, upgradeProfile, type UpgradeProfile } from '../cluster/iroh-upgrade.ts'
import { parseIrohTarget } from '../network/iroh/admission.ts'
import { openChildBridge } from '../network/iroh/child.ts'
import { loadEndpointKey } from '../network/iroh/endpoint.ts'
import { isEndpoint } from '../network/relay-auth/proof.ts'
import { parseBootstrapConfigV1 } from './bootstrap-config.ts'
import { assertNoChildCutover } from './child-cutover.ts'
import { deriveRuntimePaths } from './runtime-cli.ts'

async function optional(path: string) {
  try { return await readFile(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function atomic(path: string, text: string) {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    const file = await open(temp, 'wx', 0o600)
    try { await file.writeFile(text); await file.sync() } finally { await file.close() }
    await rename(temp, path)
  } finally { await rm(temp, { force: true }) }
}

async function grant(base: string, credential: ResolvedDeviceCredential, signal: AbortSignal) {
  const value = await requestDeviceUiGrant(base, credential, signal)
  if (!value) throw new Error('Main refused the signed workbench challenge')
  return `ShadowDevice ${value.token}`
}

function upgraded(raw: object, mainEndpoint: string) {
  return { ...raw, mainEndpoint, allowInsecureLocalTransport: false }
}

export async function runUpgrade(args: string[], store?: ProtectedDeviceKeyStore) {
  const { values } = parseArgs({ args, options: { config: { type: 'string' }, 'main-id': { type: 'string' }, restore: { type: 'boolean' } } })
  const mainId = values['main-id']
  if (!values.config || (values.restore ? mainId !== undefined : !isEndpoint(mainId))) {
    throw new Error('Stop Child, then specify --config <path> and either --main-id <trusted Main Endpoint ID> or --restore')
  }
  const path = resolve(values.config)
  const original = await readFile(path, 'utf8')
  const raw = JSON.parse(original)
  const config = parseBootstrapConfigV1(raw)
  if (config.mode !== 'child') throw new Error('Expected Child bootstrap configuration')
  const { dataDir, childCredentialPath } = deriveRuntimePaths(path, config.dataDir, { platform: process.platform === 'win32' ? 'windows' : 'posix' })
  await assertNoChildCutover(dataDir)
  const lock = join(dataDir, 'iroh-upgrade.lock')
  const handle = await open(lock, 'wx', 0o600)
  try {
    const backup = `${path}.pre-iroh`
    const saved = await optional(backup)
    const nodeId = config.localNodeId
    const references = new AtomicDeviceCredentialReferenceStore(childCredentialPath)
    const reference = await references.load()
    if (!reference || reference.nodeId !== nodeId) throw new Error('Missing or mismatched Child credential')
    const { credentialId } = reference
    const profilePath = join(dataDir, upgradeProfile)
    const bindingPath = join(dataDir, 'iroh-target.v1.json')
    const unchanged = async () => {
      await assertNoChildCutover(dataDir)
      if (await readFile(path, 'utf8') !== original || !isDeepStrictEqual(reference, await references.load())) {
        throw new Error('Child configuration changed during upgrade')
      }
    }
    if (values.restore) {
      if (!saved) throw new Error('Missing pre-Iroh backup')
      const previous = JSON.parse(saved)
      const old = parseBootstrapConfigV1(previous)
      const profile: UpgradeProfile = JSON.parse(await readFile(profilePath, 'utf8'))
      if (old.mode !== 'child' || profile.mainEndpoint !== config.mainEndpoint ||
          !isDeepStrictEqual(raw, upgraded(previous, config.mainEndpoint)) ||
          !await matchesLegacyUpgrade(dataDir, nodeId, credentialId, old.mainEndpoint)) throw new Error('Backup does not match current Child')
      // Do not strand the user on an unavailable or no longer approved legacy listener.
      const signal = AbortSignal.timeout(15_000)
      const credential = await resolveDeviceCredentialForConnect(
        new ProtectedEd25519DeviceCredentialProvider(store ?? createPlatformDeviceKeyStore(dataDir)), reference,
        { endpoint: old.mainEndpoint, localNodeId: nodeId, signal })
      await grant(old.mainEndpoint, credential, signal)
      await unchanged()
      await atomic(path, saved)
      return 'Restored HTTP(S) configuration. Restart Child.'
    }
    const legacyEndpoint = config.mainEndpoint
    const url = new URL(legacyEndpoint)
    if (!isEndpoint(mainId) || !['https:', 'http:'].includes(url.protocol) || (url.protocol === 'http:' &&
        !config.allowInsecureLocalTransport && !['localhost', '127.0.0.1', '::1'].includes(url.hostname))) throw new Error('Expected an eligible HTTP(S) Child')
    if (saved !== undefined && saved !== original) throw new Error('Different pre-Iroh backup already exists')
    const mainEndpoint = `iroh://${mainId}`
    const next = upgraded(raw, mainEndpoint)
    parseBootstrapConfigV1(next)
    const previous = await optional(profilePath)
    const existing = await optional(bindingPath)
    if (existing !== undefined && !await matchesLegacyUpgrade(dataDir, nodeId, credentialId, legacyEndpoint)) throw new Error('Existing Iroh binding cannot be replaced')
    const signal = AbortSignal.timeout(60_000)
    const keyStore = store ?? createPlatformDeviceKeyStore(dataDir)
    const credential = await resolveDeviceCredentialForConnect(new ProtectedEd25519DeviceCredentialProvider(keyStore), reference,
      { endpoint: legacyEndpoint, localNodeId: nodeId, signal })
    const base = legacyEndpoint.replace(/\/+$/, '')
    const Authorization = await grant(base, credential, signal)
    const result = await fetch(base + upgradePath + '/challenge', { method: 'POST', headers: { Authorization }, redirect: 'error', signal })
    if (!result.ok) throw new Error('Upgrade unavailable. Verify Main Iroh and HTTP device access are enabled.')
    const offer = await result.json()
    const target = parseIrohTarget(offer.target)
    if (offer.version !== 1 || typeof offer.challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(offer.challenge) ||
        target.endpointId !== mainId) throw new Error('Main identity or upgrade challenge mismatch')
    const { SecretKey } = await import('@number0/iroh')
    const key = SecretKey.fromBytes(await loadEndpointKey(keyStore, `child:${nodeId}`, previous === undefined, signal))
    const peerId = key.public().toString()
    const profile: UpgradeProfile = { version: 1, nodeId, credentialId, mainEndpoint, legacyEndpoint, peerId }
    if (previous !== undefined && !isDeepStrictEqual(JSON.parse(previous), profile)) throw new Error('Conflicting upgrade profile')
    const message = upgradeMessage(reference, mainId, peerId, offer.challenge)
    const bound = await fetch(base + upgradePath + '/bind', { method: 'POST', redirect: 'error', signal, headers: {
      Authorization, 'X-Shadow-Challenge': offer.challenge, 'X-Shadow-Iroh-Endpoint': peerId,
      'X-Shadow-Device-Signature': Buffer.from(await credential.proof.sign(message)).toString('base64url'),
      'X-Shadow-Iroh-Signature': Buffer.from(key.sign(message).toBytes()).toString('base64url'),
    } })
    if (bound.status !== 204) throw new Error('Main refused the upgrade proof')
    // Never expose the production data directory to an unverified HTTP hint.
    const staging = await mkdtemp(join(dataDir, '.iroh-probe-'))
    const binding = { version: 1, nodeId, peerId, target }
    try {
      await atomic(join(staging, 'iroh-target.v1.json'), JSON.stringify(binding))
      const bridge = await openChildBridge({ dataDir: staging, localNodeId: nodeId, mainEndpoint, keyStore }, signal)
      try {
        const token = await grant(bridge.apiBase, credential, signal)
        const check = await fetch(bridge.apiBase + '/nodes/v1/iroh/target', { headers: { Authorization: token }, signal, redirect: 'error' })
        if (!check.ok) throw new Error('Iroh workbench grant rejected')
        binding.target = parseIrohTarget(await check.json())
        if (binding.target.endpointId !== mainId) throw new Error('Iroh Main changed during upgrade')
      } finally { await bridge.close() }
    } finally { await rm(staging, { recursive: true, force: true }) }
    signal.throwIfAborted()
    await unchanged()
    if (await optional(bindingPath) !== existing || await optional(profilePath) !== previous) throw new Error('Iroh binding changed during upgrade')
    if (saved === undefined) await atomic(backup, original)
    // Until the final rename HTTP stays active. The scoped marker must precede
    // the binding or runtime would reject the old bootstrap after a crash.
    await atomic(profilePath, JSON.stringify(profile))
    await atomic(bindingPath, JSON.stringify(binding))
    await unchanged()
    await atomic(path, JSON.stringify(next, null, 2) + '\n')
    return `Verified Iroh workbench. Restart Child. Backup: ${backup}; use --config <path> --restore to revert.`
  } finally { await handle.close(); await rm(lock, { force: true }) }
}
