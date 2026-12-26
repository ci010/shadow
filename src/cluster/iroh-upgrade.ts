import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { GatewayPlugin } from '../gateway/types.ts'
import type { IrohTarget } from '../network/iroh/admission.ts'
import { isEndpoint } from '../network/relay-auth/proof.ts'
import type { ApprovedNodeV1 } from './contracts.ts'
import type { MainCluster } from './main-cluster.ts'
import type { DeviceAuthenticationV1 } from './registry.ts'

export const upgradePath = '/nodes/v1/iroh/upgrade'
export const upgradeProfile = 'iroh-upgrade.v1.json'

export interface UpgradeProfile {
  version: 1
  nodeId: string
  credentialId: string
  mainEndpoint: string
  legacyEndpoint: string
  peerId: string
}

export async function matchesLegacyUpgrade(dataDir: string, nodeId: string, credentialId: string, mainEndpoint: string) {
  try {
    const saved: UpgradeProfile = JSON.parse(await readFile(join(dataDir, upgradeProfile), 'utf8'))
    if (saved.version !== 1 || saved.credentialId !== credentialId || saved.nodeId !== nodeId ||
        saved.legacyEndpoint !== mainEndpoint || !/^https?:\/\//.test(mainEndpoint)) return false
    const binding = JSON.parse(await readFile(join(dataDir, 'iroh-target.v1.json'), 'utf8'))
    return binding.version === 1 && binding.nodeId === nodeId && isEndpoint(binding.peerId) &&
      binding.peerId === saved.peerId && isEndpoint(binding.target?.endpointId) && saved.mainEndpoint === `iroh://${binding.target.endpointId}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export async function pairingScopeEndpoint(dataDir: string, nodeId: string, credentialId: string, mainEndpoint: string) {
  if (!mainEndpoint.startsWith('iroh://')) return mainEndpoint
  let text: string
  try { text = await readFile(join(dataDir, upgradeProfile), 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return mainEndpoint
    throw error
  }
  const saved: UpgradeProfile = JSON.parse(text)
  if (saved.credentialId !== credentialId || saved.nodeId !== nodeId || saved.mainEndpoint !== mainEndpoint) return mainEndpoint
  if (saved.version !== 1 || typeof saved.legacyEndpoint !== 'string' || !/^https?:\/\//.test(saved.legacyEndpoint)) {
    throw new Error('Invalid legacy pairing scope')
  }
  return saved.legacyEndpoint
}

export function upgradeMessage(auth: DeviceAuthenticationV1, mainId: string, peerId: string, challenge: string) {
  return Buffer.from(JSON.stringify(['shadow/iroh-upgrade/1', mainId, peerId,
    auth.deviceId, auth.nodeId, auth.credentialId, challenge]))
}

export function validSignature(key: string, message: Buffer, signature: string | null) {
  if (!signature || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false
  const bytes = Buffer.from(signature, 'base64url')
  if (bytes.toString('base64url') !== signature) return false
  const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: key } })
  return verify(null, message, publicKey, bytes)
}

export function irohUpgradePlugin(options: {
  cluster: () => MainCluster
  viewer: (request: Request) => ApprovedNodeV1 | undefined
  target: () => IrohTarget | undefined
}): GatewayPlugin {
  // One outstanding proof per approved credential. A retry requests a fresh
  // challenge even when only the HTTP response to the first bind was lost.
  const pending = new Map<string, { challenge: string; grant: string; mainId: string; approvedAt: string; until: number }>()
  return app => {
    app.post(`${upgradePath}/:step`, async c => {
      c.header('Cache-Control', 'no-store')
      const request = c.req.raw
      const node = options.viewer(request)
      const authorization = request.headers.get('authorization') ?? ''
      if (!node?.devicePublicKey || (node.irohEndpointId && !node.irohUpgrade) ||
          !/^ShadowDevice [A-Za-z0-9_-]{43}$/.test(authorization)) return c.body(null, 403)
      const target = options.target()
      const cluster = options.cluster()
      if (!target || !cluster.bindIrohEndpoint) return c.body(null, 503)
      const mainId = target.endpointId
      const { deviceId, nodeId, credentialId, approvedAt } = node
      const grant = createHash('sha256').update(authorization).digest('hex')
      const now = Date.now()
      if (c.req.param('step') === 'challenge') {
        for (const [id, entry] of pending) if (entry.until <= now) pending.delete(id)
        const challenge = randomBytes(32).toString('base64url')
        pending.set(credentialId, { challenge, grant, approvedAt, mainId, until: now + 60_000 })
        return c.json({ version: 1, target, challenge })
      }
      if (c.req.param('step') !== 'bind') return c.notFound()
      const entry = pending.get(credentialId)
      if (!entry || entry.grant !== grant || entry.approvedAt !== approvedAt || entry.mainId !== mainId ||
          entry.until <= now || entry.challenge !== request.headers.get('X-Shadow-Challenge')) return c.body(null, 403)
      pending.delete(credentialId)
      const peer = request.headers.get('X-Shadow-Iroh-Endpoint')
      if (!isEndpoint(peer) || peer === mainId || (node.irohEndpointId && node.irohEndpointId !== peer)) return c.body(null, 409)
      const message = upgradeMessage(node, mainId, peer, entry.challenge)
      const peerKey = Buffer.from(peer, 'hex').toString('base64url')
      if (peerKey === node.devicePublicKey || !validSignature(node.devicePublicKey, message, request.headers.get('X-Shadow-Device-Signature')) ||
          !validSignature(peerKey, message, request.headers.get('X-Shadow-Iroh-Signature'))) return c.body(null, 403)
      try { await cluster.bindIrohEndpoint({ deviceId, nodeId, credentialId }, peer) } catch { return c.body(null, 409) }
      return c.body(null, 204)
    })
  }
}
