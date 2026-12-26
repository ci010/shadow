// Run from the candidate checkout while the old binaries still own their
// homes. No listener, HTTP lookup, pairing request or registry write here.
import { randomUUID } from 'node:crypto'
import { link, open, readFile, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { SecretKey } from '@number0/iroh'
import { cutoverRegistry } from '../src/cluster/cutover-registry.ts'
import { AtomicDeviceCredentialReferenceStore } from '../src/cluster/device-credential-reference-store.ts'
import { ProtectedEd25519DeviceCredentialProvider, resolveDeviceCredentialForConnect, type ProtectedDeviceKeyStore } from '../src/cluster/device-credentials.ts'
import { createPlatformDeviceKeyStore } from '../src/cluster/protected-device-key-stores.ts'
import { boundPeer, cutoverFile, preparedIdentityFile, proofMessage, readMainCutover, validProof, type BindingProof, type MainCutover } from '../src/cluster/iroh-cutover.ts'
import { upgradeProfile, validSignature } from '../src/cluster/iroh-upgrade.ts'
import { InMemoryPairingNodeRegistry } from '../src/cluster/registry.ts'
import { parseIrohTarget, type IrohTarget } from '../src/network/iroh/admission.ts'
import { lanHost, loadEndpointKey } from '../src/network/iroh/endpoint.ts'
import { isEndpoint } from '../src/network/relay-auth/proof.ts'
import { parseBootstrapConfigV1 } from '../src/runtime/bootstrap-config.ts'
import { checkPairingInfo, effectiveChildConfig, type ChildCutover } from '../src/runtime/child-cutover.ts'
import { parseIrohNetworkSettings } from '../src/runtime/main/iroh-network.ts'
import { deriveRuntimePaths } from '../src/runtime/runtime-cli.ts'

interface Options { keyStore?: ProtectedDeviceKeyStore; host?: string; port?: number }
interface Offer { nodeId: string; approvedAt: string; target: IrohTarget; signature: string }
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
function decode(value: string) {
  if (!/^[A-Za-z0-9_-]{1,4096}$/.test(value)) throw new Error('Invalid preparation record')
  try { return JSON.parse(Buffer.from(value, 'base64url').toString()) } catch { throw new Error('Invalid preparation record') }
}
const publicKey = (id: string) => Buffer.from(id, 'hex').toString('base64url')
const offerMessage = (nodeId: string, approvedAt: string, target: IrohTarget) =>
  Buffer.from(JSON.stringify(['shadow/iroh-prepare/1', nodeId, approvedAt, target]))

async function optional(path: string) {
  try { return await readFile(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}
// Publish complete records without replacing any pre-existing file.
async function publish(path: string, record: object) {
  const tmp = `${path}.${randomUUID()}.tmp`
  const file = await open(tmp, 'wx', 0o600)
  try {
    try { await file.writeFile(JSON.stringify(record)); await file.sync() } finally { await file.close() }
    await link(tmp, path)
  } finally { await rm(tmp, { force: true }) }
}
async function exclusive<T>(directory: string, operation: () => Promise<T>) {
  const path = join(directory, 'iroh-upgrade.lock')
  const lock = await open(path, 'wx', 0o600)
  try { return await operation() } finally { await lock.close(); await rm(path) }
}

async function approvals(path: string) {
  const registry = new InMemoryPairingNodeRegistry()
  registry.restoreSnapshot(JSON.parse(await readFile(path, 'utf8')), new Date())
  const nodes = registry.getApprovedNodes()
  if (registry.getPending().length || !nodes.length || nodes.some(n => !n.devicePublicKey) || registry.listNodes().some(n => n.irohEndpointId)) {
    throw new Error('Expected an existing HTTP registry with approved signing devices and no pending requests')
  }
  return nodes
}

function preparedIdentity(saved: string) {
  const network = parseIrohNetworkSettings(JSON.parse(saved))
  if (network.relay || !network.enabled || !isEndpoint(network.id)) throw new Error('Invalid prepared Main identity')
  return network
}

export async function prepareMain(path: string, options: Options = {}) {
  const directory = dirname(resolve(path))
  return exclusive(directory, async () => {
    const nodes = await approvals(path)
    if (await optional(join(directory, 'iroh-network.v1.json')) !== undefined) throw new Error('Existing Iroh network cannot be replaced')
    const active = await readMainCutover(directory, { preparing: true })
    if (active === null) throw new Error('Invalid Main cutover')
    const draft = join(directory, preparedIdentityFile)
    const saved = await optional(draft)
    const network = active ? parseIrohNetworkSettings(active.network) : saved === undefined ? undefined : preparedIdentity(saved)
    if (active && !network?.enabled) throw new Error('Disabled Main identity')
    const slot = network?.slot ?? `iroh-main-${randomUUID()}`
    const port = network?.port ?? options.port ?? 43972
    const host = options.host ?? lanHost()
    if (!host || !Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Expected a private LAN interface and valid UDP port')
    const store = options.keyStore ?? createPlatformDeviceKeyStore(directory)
    const signal = AbortSignal.timeout(30_000)
    const key = SecretKey.fromBytes(await loadEndpointKey(store, slot, !network, signal))
    const id = key.public().toString()
    if (network && network.id !== id) throw new Error('Main protected identity changed')
    const target = parseIrohTarget({ kind: 'iroh', endpointId: id, addresses: [`${host}:${port}`] })
    if (!network) await publish(draft, { version: 1, enabled: true, id, slot, port })
    return { mainId: id, offers: nodes.map(({ nodeId, approvedAt }) => {
      const signature = Buffer.from(key.sign(offerMessage(nodeId, approvedAt, target)).toBytes()).toString('base64url')
      return { nodeId, offer: encode({ nodeId, approvedAt, target, signature }) }
    }) }
  })
}

export async function prepareChild(path: string, mainId: string, text: string, options: Options = {}) {
  const original = await readFile(path, 'utf8')
  const config = parseBootstrapConfigV1(JSON.parse(original))
  if (config.mode !== 'child' || !/^https?:\/\//.test(config.mainEndpoint)) throw new Error('Expected original HTTP(S) Child')
  const { dataDir, childCredentialPath } = deriveRuntimePaths(resolve(path), config.dataDir, { platform: process.platform === 'win32' ? 'windows' : 'posix' })
  const offer: Offer = decode(text)
  const { nodeId, approvedAt } = offer
  const target = parseIrohTarget(offer.target)
  if (!isEndpoint(mainId) || target.endpointId !== mainId || target.relayUrl || nodeId !== config.localNodeId ||
      typeof approvedAt !== 'string' || !Number.isFinite(Date.parse(approvedAt)) || typeof offer.signature !== 'string' ||
      !validSignature(publicKey(mainId), offerMessage(nodeId, approvedAt, target), offer.signature)) {
    throw new Error('Offer does not match the trusted Main and saved Child')
  }
  return exclusive(dataDir, async () => {
    const profile = join(dataDir, cutoverFile), binding = join(dataDir, 'iroh-target.v1.json')
    const saved = await optional(profile), route = await optional(binding)
    if (await optional(join(dataDir, upgradeProfile)) !== undefined || (route !== undefined && saved === undefined)) {
      throw new Error('Existing Iroh binding cannot be replaced')
    }
    const references = new AtomicDeviceCredentialReferenceStore(childCredentialPath)
    const reference = await references.load()
    if (!reference || reference.nodeId !== nodeId) throw new Error('Missing or mismatched Child credential')
    await checkPairingInfo(dataDir, reference)
    const { deviceId, credentialId, deviceIdentityFingerprint } = reference
    const store = options.keyStore ?? createPlatformDeviceKeyStore(dataDir)
    const signal = AbortSignal.timeout(30_000)
    const credential = await resolveDeviceCredentialForConnect(new ProtectedEd25519DeviceCredentialProvider(store), reference,
      { endpoint: config.mainEndpoint, localNodeId: nodeId, signal })
    const key = SecretKey.fromBytes(await loadEndpointKey(store, `child:${nodeId}`, saved === undefined, signal))
    const peerId = key.public().toString()
    const record: ChildCutover = { version: 1, role: 'child', nodeId, deviceId, credentialId, deviceIdentityFingerprint,
      legacyEndpoint: config.mainEndpoint, mainEndpoint: `iroh://${mainId}`, peerId }
    if (saved !== undefined && !isDeepStrictEqual(JSON.parse(saved), record)) throw new Error('Conflicting Child cutover')
    if (route !== undefined) {
      const current = JSON.parse(route)
      if (current.version !== 1 || current.nodeId !== nodeId || current.peerId !== peerId || parseIrohTarget(current.target).endpointId !== mainId) {
        throw new Error('Conflicting Child route')
      }
    }
    const message = proofMessage(mainId, peerId, approvedAt, reference)
    const proof: BindingProof = { nodeId, approvedAt, peerId,
      deviceSignature: Buffer.from(await credential.proof.sign(message)).toString('base64url'),
      peerSignature: Buffer.from(key.sign(message).toBytes()).toString('base64url') }
    if (await readFile(path, 'utf8') !== original || !isDeepStrictEqual(reference, await references.load())) throw new Error('Child changed during preparation')
    // A torn publication fails closed; retry on the same node fills the route.
    if (saved === undefined) await publish(profile, record)
    if (route === undefined) await publish(binding, { version: 1, nodeId, peerId, target })
    const effective = await effectiveChildConfig(config, dataDir, reference)
    if (effective.mainEndpoint !== record.mainEndpoint) throw new Error('Child cutover not ready')
    return { nodeId, proof: encode(proof) }
  })
}

export async function finishMain(path: string, proofs: string[], options: Options = {}) {
  const directory = dirname(resolve(path))
  return exclusive(directory, async () => {
    const active = await readMainCutover(directory, { preparing: true })
    if (active === null || await optional(join(directory, 'iroh-network.v1.json')) !== undefined) throw new Error('Conflicting Main cutover')
    const network = active ? parseIrohNetworkSettings(active.network)
      : preparedIdentity(await readFile(join(directory, preparedIdentityFile), 'utf8'))
    if (!network.enabled) throw new Error('Disabled Main identity')
    const store = options.keyStore ?? createPlatformDeviceKeyStore(directory)
    const key = SecretKey.fromBytes(await loadEndpointKey(store, network.slot, false, AbortSignal.timeout(30_000)))
    if (key.public().toString() !== network.id) throw new Error('Main protected identity changed')
    const bindings: BindingProof[] = proofs.map(decode)
    const record: MainCutover = { version: 1, role: 'main', network, bindings }
    const nodes = await approvals(path)
    if (bindings.length !== nodes.length || !bindings.every(validProof) || new Set(bindings.map(b => b.peerId)).size !== nodes.length ||
        !nodes.every(node => boundPeer(record, node))) throw new Error('Require matching signed proofs for every current approval')
    bindings.sort((a, b) => a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0)
    if (active) {
      if (!isDeepStrictEqual(active, record)) throw new Error('Conflicting Main cutover: approval set changed; do not switch builds')
    } else {
      await publish(join(directory, cutoverFile), record)
    }
    return { mainId: network.id, prepared: nodes.length }
  })
}

/** Read-only preflight on Main immediately before replacing both builds. */
export async function checkMain(path: string, options: Options = {}) {
  const directory = dirname(resolve(path))
  const cutover = await readMainCutover(directory)
  if (!cutover) throw new Error('Missing or incomplete Main cutover')
  const settings = parseIrohNetworkSettings(cutover.network)
  if (!settings.enabled) throw new Error('Prepared Main is disabled')
  const store = options.keyStore ?? createPlatformDeviceKeyStore(directory)
  const key = SecretKey.fromBytes(await loadEndpointKey(store, settings.slot, false, AbortSignal.timeout(30_000)))
  if (key.public().toString() !== settings.id) throw new Error('Main protected identity changed')
  const nodes = await approvals(path)
  const missing = nodes.filter(node => !boundPeer(cutover, node))
  if (missing.length) throw new Error(`Missing current proof for ${missing.map(n => n.nodeId).join(', ')}; do not switch builds`)
  await cutoverRegistry(resolve(path), node => boundPeer(cutover, node)).load()
  return { mainId: settings.id, prepared: nodes.length }
}

if (import.meta.main) {
  try {
    const [command, ...args] = process.argv.slice(2)
    const { values } = parseArgs({ args, options: { registry: { type: 'string' }, config: { type: 'string' },
      'main-id': { type: 'string' }, offer: { type: 'string' }, proof: { type: 'string', multiple: true } } })
    const fields = Object.keys(values).length
    if (command === 'main' && fields === 1 && values.registry) console.log(JSON.stringify(await prepareMain(values.registry)))
    else if (command === 'check' && fields === 1 && values.registry) console.log(JSON.stringify(await checkMain(values.registry)))
    else if (command === 'child' && fields === 3 && values.config && values['main-id'] && values.offer) {
      console.log(JSON.stringify(await prepareChild(values.config, values['main-id'], values.offer)))
    } else if (command === 'finish' && fields === 2 && values.registry && values.proof) {
      console.log(JSON.stringify(await finishMain(values.registry, values.proof)))
    } else throw new Error('Use main --registry PATH; child --config PATH --main-id ID --offer OFFER; finish --registry PATH --proof PROOF ...; check --registry PATH')
  } catch (error) {
    console.error(error instanceof Error && !(error instanceof SyntaxError) ? error.message : 'Invalid preparation data')
    process.exitCode = 1
  }
}
