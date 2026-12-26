// Public, offline proof for an already approved device. An offer is NOT an
// invitation: it conveys neither a credential nor authority to add a device.
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isEndpoint } from '../network/relay-auth/proof.ts'
import { isClusterIdentifier, type ApprovedNodeV1, type RevokedNodeV1 } from './contracts.ts'
import { validSignature } from './iroh-upgrade.ts'

export const cutoverFile = 'iroh-cutover.v1.json'
export const preparedIdentityFile = 'iroh-prepared-identity.v1.json'
export interface BindingProof {
  nodeId: string
  approvedAt: string
  peerId: string
  deviceSignature: string
  peerSignature: string
}
export interface MainCutover {
  version: 1
  role: 'main'
  network: { version: 1; enabled: boolean; id: string; slot: string; port: number }
  bindings: BindingProof[]
}

export function proofMessage(mainId: string, peerId: string, approvedAt: string,
  identity: Pick<ApprovedNodeV1, 'deviceId' | 'nodeId' | 'credentialId' | 'deviceIdentityFingerprint'>) {
  return Buffer.from(JSON.stringify(['shadow/iroh-cutover/1', mainId, peerId, approvedAt, identity.deviceId,
    identity.nodeId, identity.credentialId, identity.deviceIdentityFingerprint]))
}

export function validProof(value: BindingProof) {
  const signature = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9_-]{86}$/.test(v)
  return value && Object.keys(value).length === 5 && isClusterIdentifier(value.nodeId) &&
    typeof value.approvedAt === 'string' && Number.isFinite(Date.parse(value.approvedAt)) && isEndpoint(value.peerId) &&
    signature(value.deviceSignature) && signature(value.peerSignature)
}

// Read the live registry every start. Never import a second copy of approvals,
// and never transfer a proof to a later approval of the same node or key.
export function boundPeer(cutover: MainCutover, node: ApprovedNodeV1 | RevokedNodeV1) {
  const binding = cutover.bindings.find(b => b.nodeId === node.nodeId)
  if (!binding || !node.devicePublicKey || binding.approvedAt !== node.approvedAt) return
  const { peerId, deviceSignature, peerSignature } = binding
  const peerKey = Buffer.from(peerId, 'hex').toString('base64url')
  const message = proofMessage(cutover.network.id, peerId, node.approvedAt, node)
  if (peerId !== cutover.network.id && peerKey !== node.devicePublicKey &&
      validSignature(node.devicePublicKey, message, deviceSignature) && validSignature(peerKey, message, peerSignature)) return peerId
}

// undefined = no cutover; null = unreadable cutover. The latter must block
// legacy ingress even before the asynchronous endpoint restore starts.
export async function readMainCutover(directory: string, { preparing = false } = {}): Promise<MainCutover | null | undefined> {
  const path = join(directory, cutoverFile)
  const stat = async (name: string) => {
    try { return await lstat(name) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  try {
    const file = await stat(path)
    if (!file) {
      // Incomplete preparation is not permission to start the old listener.
      if (await stat(join(directory, 'iroh-registry.v1.json')) ||
          (!preparing && await stat(join(directory, preparedIdentityFile)))) return null
      return undefined
    }
    if (!file.isFile()) return null
    const value: MainCutover = JSON.parse(await readFile(path, 'utf8'))
    if (value?.version !== 1 || value.role !== 'main' || Object.keys(value).length !== 4 || !isEndpoint(value.network?.id) ||
        !Array.isArray(value.bindings) || !value.bindings.length || !value.bindings.every(validProof) ||
        new Set(value.bindings.map(b => b.nodeId)).size !== value.bindings.length ||
        new Set(value.bindings.map(b => b.peerId)).size !== value.bindings.length) return null
    const identity = JSON.parse(await readFile(join(directory, preparedIdentityFile), 'utf8'))
    if (identity?.version !== 1 || identity.id !== value.network.id || identity.slot !== value.network.slot) return null
    return value
  } catch { return null }
}
