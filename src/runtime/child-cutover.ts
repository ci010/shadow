import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DeviceCredentialReferenceV1 } from '../cluster/device-credentials.ts'
import { parseIrohTarget } from '../network/iroh/admission.ts'
import { isIrohMainEndpoint, type ChildBootstrapConfigV1 } from './bootstrap-config.ts'

export interface ChildCutover {
  version: 1
  role: 'child'
  nodeId: string
  deviceId: string
  credentialId: string
  deviceIdentityFingerprint: string
  legacyEndpoint: string
  mainEndpoint: string
  peerId: string
}

// Only absence of the marker itself means legacy mode. In particular a dangling
// link, unreadable marker or missing companion file must not enable HTTP.
async function cutoverPath(dataDir: string) {
  const path = join(dataDir, 'iroh-cutover.v1.json')
  let stat
  try { stat = await lstat(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (!stat.isFile()) throw new TypeError('Invalid Child Iroh cutover file')
  return path
}

export async function assertNoChildCutover(dataDir: string) {
  if (await cutoverPath(dataDir)) throw new Error('Cannot change Child configuration during Iroh cutover')
}

/** Keep the original bootstrap and its pairing scope intact. Route hints may
 * change, but neither endpoint identity nor the approved credential may drift. */
export async function effectiveChildConfig(config: ChildBootstrapConfigV1, dataDir: string,
  reference: DeviceCredentialReferenceV1 | null): Promise<ChildBootstrapConfigV1> {
  const path = await cutoverPath(dataDir)
  if (!path) return config
  const c: ChildCutover = JSON.parse(await readFile(path, 'utf8'))
  if (!reference || !c || c.version !== 1 || c.role !== 'child' || Object.keys(c).length !== 9 ||
      c.nodeId !== config.localNodeId || c.nodeId !== reference.nodeId || c.deviceId !== reference.deviceId ||
      c.credentialId !== reference.credentialId || c.deviceIdentityFingerprint !== reference.deviceIdentityFingerprint ||
      c.legacyEndpoint !== config.mainEndpoint || !/^https?:\/\//.test(c.legacyEndpoint) ||
      !isIrohMainEndpoint(c.mainEndpoint) || typeof c.peerId !== 'string' || !/^[0-9a-f]{64}$/.test(c.peerId) ||
      c.mainEndpoint === `iroh://${c.peerId}`) throw new TypeError('Invalid or mismatched Child Iroh cutover')
  const binding = JSON.parse(await readFile(join(dataDir, 'iroh-target.v1.json'), 'utf8'))
  if (binding?.version !== 1 || Object.keys(binding).length !== 4 || binding.nodeId !== c.nodeId ||
      binding.peerId !== c.peerId || `iroh://${parseIrohTarget(binding.target).endpointId}` !== c.mainEndpoint) {
    throw new TypeError('Mismatched Child Iroh cutover binding')
  }
  await checkPairingInfo(dataDir, reference)
  return { ...config, mainEndpoint: c.mainEndpoint, allowInsecureLocalTransport: false }
}

// Older non-desktop installations may not have presentation metadata.
export async function checkPairingInfo(dataDir: string, reference: DeviceCredentialReferenceV1) {
  const infoPath = join(dataDir, 'credentials', 'device-pairing-info.v1.json')
  try {
    const info = JSON.parse(await readFile(infoPath, 'utf8'))
    if (info?.version !== 1 || info.nodeId !== reference.nodeId || info.fingerprint !== reference.deviceIdentityFingerprint) {
      throw new TypeError('Mismatched saved Child pairing identity')
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}
