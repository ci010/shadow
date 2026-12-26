import { createHash, randomUUID } from 'node:crypto'
import { copyFile, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { AtomicDeviceCredentialReferenceStore } from '../cluster/device-credential-reference-store.ts'
import { ProtectedEd25519DeviceCredentialProvider, resolveDeviceCredentialForConnect, validateDeviceCredentialReferenceV1, type DeviceCredentialReferenceV1 } from '../cluster/device-credentials.ts'
import { createPlatformDeviceKeyStore } from '../cluster/protected-device-key-stores.ts'
import { DeviceApprovalUnavailableError, requestDeviceChallengeProtocol, requestDeviceUiGrant, type ChallengeFetch } from '../cluster/device-challenge-client.ts'
import { isIrohMainEndpoint, parseBootstrapConfigV1 } from './bootstrap-config.ts'
import { pairProductionChild, type ProductionChildPairingOptions } from './production-child-pairing.ts'
import { presentPinPairing } from '../cluster/pin-pairing-client.ts'
import { ChildAlreadyApprovedError } from './child-pairing-diagnostics.ts'
import { matchesLegacyUpgrade } from '../cluster/iroh-upgrade.ts'
import { assertNoChildCutover, effectiveChildConfig } from './child-cutover.ts'
import { deriveRuntimePaths } from './runtime-cli.ts'

/** PIN input travels only over stdin; this command is also shipped in the backend bundle. */
export async function runChildPairingCli(
  args: readonly string[],
  input: AsyncIterable<string | Uint8Array> = process.stdin,
  write: (text: string) => void = text => { process.stdout.write(text) },
  overrides: Pick<ProductionChildPairingOptions, 'keyStore' | 'fetchPairing'> & { fetchChallenge?: ChallengeFetch } = {},
): Promise<void> {
  const restore = args[2] === '--restore-identity' && args.length === 3
  const rePair = args[2] === '--re-pair' && args.length === 3
  if ((!restore && !rePair && args.length !== 2) || args[0] !== '--config' || !args[1] || !isAbsolute(args[1])) {
    throw new TypeError('Use child pair --config <absolute bootstrap configuration>; pairing input is read from stdin')
  }
  if (restore) {
    await restoreChildIdentity(args[1], overrides.keyStore)
    write('{"version":1,"state":"identity-restored"}\n')
    return
  }
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of input) {
    const buffer = Buffer.from(chunk)
    bytes += buffer.byteLength
    if (bytes > 8192) throw new TypeError('Pairing input is too large')
    chunks.push(buffer)
  }
  let value: Record<string, unknown>
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new TypeError('Pairing input is invalid') }
  const invitation = value?.irohInvitation
  if (invitation !== undefined && (typeof invitation !== 'string' || !invitation.startsWith('shadow-child:v2:') || invitation.length > 4096)) {
    throw new TypeError('Pairing input is invalid')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== (invitation ? 4 : 3)
    || typeof value.offerId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(value.offerId)
    || typeof value.pin !== 'string' || !/^\d{6}$/.test(value.pin)
    || typeof value.displayName !== 'string' || !value.displayName.trim() || value.displayName.length > 128) {
    throw new TypeError('Pairing input is invalid')
  }
  const saved = parseBootstrapConfigV1(JSON.parse(await readFile(args[1], 'utf8')))
  if (saved.mode !== 'child') throw new TypeError('Pairing requires Child configuration')
  const paths = deriveRuntimePaths(args[1], saved.dataDir, { platform: process.platform === 'win32' ? 'windows' : 'posix' })
  const referenceStore = new AtomicDeviceCredentialReferenceStore(paths.childCredentialPath)
  const existing = await referenceStore.load()
  const config = await effectiveChildConfig(saved, paths.dataDir, existing)
  const cutover = config.mainEndpoint !== saved.mainEndpoint
  if (isIrohMainEndpoint(config.mainEndpoint) !== !!invitation) throw new TypeError('Pairing input is invalid for this transport')
  const iroh = await import('../network/iroh/child.ts')
  const offer = invitation ? iroh.checkInvitation(config.mainEndpoint, invitation, value.offerId, value.pin) : undefined
  if (rePair && !existing) throw new TypeError('Re-pairing requires the saved Child credential')
  const keyStore = overrides.keyStore ?? createPlatformDeviceKeyStore(paths.dataDir)
  const child = { ...config, dataDir: paths.dataDir, keyStore }
  const restored = existing && !invitation && await matchesLegacyUpgrade(paths.dataDir, config.localNodeId, existing.credentialId, config.mainEndpoint)
  const bound = !restored && await iroh.hasMatchingChildBinding(child)
  const probe = async (resolved: Awaited<ReturnType<typeof resolveDeviceCredentialForConnect>>, signal: AbortSignal) => {
    // The original route can be unreachable after a relay change. Do not
    // consume the new pairing ticket or commit any hints for an approved peer.
    const hint = offer && (cutover || rePair || !existing) ? { kind: 'iroh' as const, endpointId: offer.transport.endpointId,
      addresses: offer.transport.addresses ?? [], ...(offer.transport.relayUrl && { relayUrl: offer.transport.relayUrl }) } : undefined
    const bridge = invitation ? await iroh.openChildBridge(child, signal, { hint }) : undefined
    try {
      if (bridge && hint) {
        const grant = await requestDeviceUiGrant(bridge.apiBase, resolved, signal, overrides.fetchChallenge)
        if (!grant) throw new Error('Iroh device grant denied')
        await bridge.refreshTarget(grant.token, signal)
        return 'restored' as const
      }
      await requestDeviceChallengeProtocol(bridge?.apiBase ?? config.mainEndpoint, resolved.authentication, resolved.proof, overrides.fetchChallenge, signal)
      return 'approved' as const
    } catch (error) {
      // Main closes the data ALPN before any HTTP status if approval is pending
      // or revoked. Only a fresh, validated invitation can use pairing ALPN.
      if (invitation && (signal.aborted || (error instanceof TypeError && error.message === 'fetch failed'))) return 'unknown' as const
      if (error instanceof DeviceApprovalUnavailableError) return 'unavailable' as const
      throw error
    } finally { await bridge?.close() }
  }
  if (existing) {
    const parsed = validateDeviceCredentialReferenceV1(existing)
    if (!parsed.success || parsed.value.nodeId !== config.localNodeId) throw new TypeError('Saved Child credential does not match this node')
    // The PIN client also calls loadOrCreateKey after resolving the reference.
    // Fail closed if the key disappears between reads; never provision a replacement.
    const provider = new ProtectedEd25519DeviceCredentialProvider({
      providerId: keyStore.providerId,
      async load(keyId, signal) {
        const saved = await keyStore.load(keyId, signal)
        if (!saved) throw new TypeError('Protected device credential was not found')
        return saved
      },
      async save() { throw new TypeError('Cannot replace an existing Child identity') },
    })
    const signal = AbortSignal.timeout(15_000)
    const resolved = await resolveDeviceCredentialForConnect(provider, parsed.value, { endpoint: config.mainEndpoint, localNodeId: config.localNodeId, signal })
    if (!cutover) {
      const info = JSON.parse(await readFile(join(dirname(paths.childCredentialPath), 'device-pairing-info.v1.json'), 'utf8'))
      if (info.version !== 1 || info.nodeId !== config.localNodeId || info.fingerprint !== parsed.value.deviceIdentityFingerprint) throw new TypeError('Saved Child pairing identity does not match this node')
    }
    const approval = await probe(resolved, signal)
    if (approval === 'restored') {
      write('{"version":1,"state":"route-restored"}\n')
      return
    }
    // A cutover invitation can refresh an approved route, never re-enrol or
    // rewrite the original credential when the authenticated probe fails.
    if (cutover) throw new Error('Cannot verify the existing Child Iroh cutover approval')
    if (approval === 'approved') {
      if (rePair) throw new ChildAlreadyApprovedError()
    } else if (invitation) {
      // A closed data stream says nothing about approval. Recheck freshness
      // after the probe and require a validated pending receipt from Main.
      await iroh.pairIrohChild(child, invitation, value.offerId, value.pin, {
        displayName: value.displayName.trim(), localNodeId: config.localNodeId, credentialProvider: provider,
        referenceStore, existingReference: parsed.value,
      }, AbortSignal.timeout(25_000))
    } else {
      await presentPinPairing({ endpoint: config.mainEndpoint, offerId: value.offerId, pin: value.pin,
        displayName: value.displayName.trim(), localNodeId: config.localNodeId, credentialProvider: provider,
        referenceStore, existingReference: parsed.value, idFactory: () => createHash('sha256').update(`${config.localNodeId}:desktop-pair:1`).digest('hex'), allowInsecureHttp: config.allowInsecureLocalTransport,
        fetchPairing: overrides.fetchPairing ?? ((input, init) => fetch(input, { ...init, redirect: 'error' })), signal })
    }
  } else {
    let savedFingerprint: string | undefined
    try {
      const saved = JSON.parse(await readFile(join(dirname(paths.childCredentialPath), 'device-pairing-info.v1.json'), 'utf8'))
      if (saved.version !== 1 || saved.nodeId !== config.localNodeId || typeof saved.fingerprint !== 'string') throw new TypeError('Saved Child pairing identity does not match this node')
      savedFingerprint = saved.fingerprint
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (bound && savedFingerprint === undefined) throw new TypeError('Missing saved Iroh pairing identity')
    const id = (index: number) => createHash('sha256').update(`${config.localNodeId}:desktop-pair:${index}`).digest('hex')
    const shadowSlot = `device-key-${id(0)}`
    // After staging the fingerprint, retries and presentation may read the
    // Shadow key but never regenerate it. The Iroh key has a separate slot.
    let pinned = savedFingerprint !== undefined
    const pairingStore: typeof keyStore = {
      providerId: keyStore.providerId,
      load: (id, signal) => keyStore.load(id, signal),
      async save(id, bytes, signal) {
        if (id === shadowSlot && pinned) throw new TypeError('Missing protected key for saved pairing identity')
        await keyStore.save(id, bytes, signal)
      },
    }
    const provider = new ProtectedEd25519DeviceCredentialProvider(pairingStore)
    const identity = await provider.loadOrCreateKey(shadowSlot, AbortSignal.timeout(10_000))
    pinned = true
    const reference: DeviceCredentialReferenceV1 = {
      version: 1, kind: 'protected-device-credential', providerId: identity.providerId, keyId: identity.keyId,
      deviceId: id(0), nodeId: config.localNodeId, credentialId: id(2), deviceIdentityFingerprint: identity.deviceIdentityFingerprint,
    }
    const infoPath = join(dirname(paths.childCredentialPath), 'device-pairing-info.v1.json')
    const retry = savedFingerprint !== undefined
    if (retry && savedFingerprint !== identity.deviceIdentityFingerprint) throw new TypeError('Saved Child fingerprint mismatch')
    await mkdir(dirname(infoPath), { recursive: true })
    const staging = `${infoPath}.${randomUUID()}.tmp`
    try {
      const file = await open(staging, 'wx', 0o600)
      try {
        await file.writeFile(JSON.stringify({ version: 1, nodeId: config.localNodeId, fingerprint: identity.deviceIdentityFingerprint }))
        await file.sync()
      } finally { await file.close() }
      await rename(staging, infoPath)
    } finally { await rm(staging, { force: true }) }
    // If Main accepted a request whose response was lost, approval can recover the
    // same reference without consuming a second offer or generating a new key.
    if (retry && (!invitation || bound)) {
      let approved = false
      try {
        const signal = AbortSignal.timeout(invitation ? 8_000 : 3_000)
        const resolved = await resolveDeviceCredentialForConnect(provider, reference, { endpoint: config.mainEndpoint, localNodeId: config.localNodeId, signal })
        const result = await probe(resolved, signal)
        approved = result === 'approved' || result === 'restored'
      } catch { /* An unapproved device must still present a valid offer and PIN. */ }
      if (approved) {
        await referenceStore.save(reference)
        write('{"version":1,"state":"pending"}\n')
        return
      }
    }
    // A retry reuses the protected key and identifiers even if an earlier HTTP request failed.
    let index = 0
    await pairProductionChild(config, paths, {
      ...overrides, keyStore: pairingStore, referenceStore, irohInvitation: invitation, offerId: value.offerId, pin: value.pin, displayName: value.displayName.trim(),
      fetchPairing: overrides.fetchPairing ?? ((input, init) => fetch(input, { ...init, redirect: 'error' })),
      idFactory: () => id(index++),
      signal: AbortSignal.timeout(invitation ? 25_000 : 15_000),
    })
  }
  write('{"version":1,"state":"pending"}\n')
}

/** Explicit local repair: never creates keys, changes Main, or discards credentials. */
export async function restoreChildIdentity(configPath: string, keyStore?: ProductionChildPairingOptions['keyStore']): Promise<void> {
  const config = parseBootstrapConfigV1(JSON.parse(await readFile(configPath, 'utf8')))
  if (config.mode !== 'child') throw new TypeError('Identity restoration requires Child configuration')
  const paths = deriveRuntimePaths(configPath, config.dataDir, { platform: process.platform === 'win32' ? 'windows' : 'posix' })
  await assertNoChildCutover(paths.dataDir)
  const reference = await new AtomicDeviceCredentialReferenceStore(paths.childCredentialPath).load()
  const parsed = validateDeviceCredentialReferenceV1(reference)
  if (!parsed.success) throw new TypeError('A valid saved credential is required for identity restoration')
  const info = JSON.parse(await readFile(join(dirname(paths.childCredentialPath), 'device-pairing-info.v1.json'), 'utf8'))
  if (info.version !== 1 || info.nodeId !== parsed.value.nodeId || info.fingerprint !== parsed.value.deviceIdentityFingerprint) throw new TypeError('Saved identity metadata conflicts; no files changed')
  await resolveDeviceCredentialForConnect(new ProtectedEd25519DeviceCredentialProvider(keyStore ?? createPlatformDeviceKeyStore(paths.dataDir)), parsed.value,
    { endpoint: config.mainEndpoint, localNodeId: parsed.value.nodeId, signal: AbortSignal.timeout(10_000) })
  if (config.localNodeId === parsed.value.nodeId) return
  // Exclusive backup is retained beside the original. Only localNodeId changes.
  await copyFile(configPath, `${configPath}.${randomUUID()}.identity-backup`, 1)
  const staging = `${configPath}.${randomUUID()}.tmp`
  try {
    const file = await open(staging, 'wx', 0o600)
    try { await file.writeFile(JSON.stringify({ ...config, localNodeId: parsed.value.nodeId }) + '\n'); await file.sync() } finally { await file.close() }
    await assertNoChildCutover(paths.dataDir)
    await rename(staging, configPath)
  } finally { await rm(staging, { force: true }) }
}
