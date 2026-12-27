import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { isNotFoundError } from '../utils/runtime.ts'
import type { ApprovedNodeV1, RegistrySnapshotV2 as Snapshot, RevokedNodeV1 } from './contracts.ts'
import { AtomicFileRegistrySnapshotAdapter, type RegistrySnapshotAdapter } from './persistence.ts'
import { InMemoryPairingNodeRegistry } from './registry.ts'

type Node = ApprovedNodeV1 | RevokedNodeV1
type Bind = (node: Node) => string | undefined

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Conflicting cutover registry state')
}

// Keep JSON null (corruption) distinct from an absent file.
async function read(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8'))
    check(value && typeof value === 'object' && !Array.isArray(value))
    return value
  } catch (error) {
    if (!isNotFoundError(error)) throw error
  }
}

// Use the normal migrations and relational checks, leaving offer expiry to restore().
function normalize(value: unknown): Snapshot {
  const registry = new InMemoryPairingNodeRegistry()
  if (value !== undefined) registry.restoreSnapshot(value, new Date(0))
  return registry.exportSnapshot(new Date(0))
}

function project(node: Node, bind: Bind): Node {
  const endpoint = bind(node)
  return endpoint === undefined ? node : { ...node, irohEndpointId: endpoint, irohUpgrade: true }
}

function sameIdentity(a: Node, b: Node | Snapshot['pending'][number]) {
  return a.deviceId === b.deviceId && a.nodeId === b.nodeId && a.devicePublicKey === b.devicePublicKey &&
    a.deviceIdentityFingerprint === b.deviceIdentityFingerprint && a.credentialId === b.credentialId &&
    a.irohEndpointId === (b.state === 'pending' ? b.iroh?.endpointId : b.irohEndpointId)
}

// Only explicit Iroh re-pairing can overlap A. Pin both the request and its
// eventual decision to the exact tombstone; a missing/replaced A is not a grant.
function merge(a: Snapshot, c: Snapshot, bind: Bind) {
  check(a.nodes.every(n => !n.irohEndpointId) && a.pending.every(p => !p.iroh))
  check(c.nodes.every(n => n.irohEndpointId) && c.pending.every(p => p.iroh))
  const legacy = new Map(a.nodes.map(n => [n.nodeId, project(n, bind)]))
  const anchors = new Map<string, string[]>()
  for (const record of [...c.nodes, ...c.pending]) {
    const old = legacy.get(record.nodeId)
    if (record.state !== 'pending') check(!!record.irohUpgrade === !!old)
    if (!old) continue
    check(old.state === 'revoked' && old.irohUpgrade && sameIdentity(old, record))
    check(record.state === 'pending' || record.approvedAt !== old.approvedAt)
    anchors.set(old.nodeId, [old.nodeId, old.approvedAt, old.revokedAt])
  }
  const replacements = new Set(c.nodes.map(n => n.nodeId))
  const view = {
    ...c,
    nodes: [...legacy.values()].filter(n => !replacements.has(n.nodeId)).concat(c.nodes),
    workdirs: [...a.workdirs, ...c.workdirs],
    nodeSupport: [...a.nodeSupport, ...c.nodeSupport],
  }
  // Check collisions even with invitations that remain exclusively in A.
  normalize({ ...view, pending: [...a.pending, ...c.pending], offers: [...a.offers, ...c.offers],
    consumedOfferIds: [...a.consumedOfferIds, ...c.consumedOfferIds] })
  return { view, anchors: [...anchors.values()].sort(([x], [y]) => x < y ? -1 : x > y ? 1 : 0) }
}

function resources(snapshot: Snapshot, nodes: Node[]) {
  const ids = new Set(nodes.map(n => n.nodeId))
  return { nodes, workdirs: snapshot.workdirs.filter(d => ids.has(d.nodeId)),
    nodeSupport: snapshot.nodeSupport.filter(s => ids.has(s.nodeId)) }
}

// One coordinator/writer, as for AtomicFileRegistrySnapshotAdapter. Recheck
// both inputs before saving so an intervening rollback cannot be overwritten.
export function cutoverRegistry(path: string, bind: Bind): RegistrySnapshotAdapter {
  const legacy = new AtomicFileRegistrySnapshotAdapter(path)
  const side = new AtomicFileRegistrySnapshotAdapter(join(dirname(path), 'iroh-registry.v1.json'))
  let baseline: unknown[] = [undefined, undefined]

  async function current() {
    const raw = await Promise.all([read(path), read(side.filePath)])
    const a = normalize(raw[0])
    const { anchors = [], ...data } = raw[1] ?? {}
    const c = normalize(raw[1] && data)
    const { view, anchors: expected } = merge(a, c, bind)
    check(equal(anchors, expected))
    const createdAt = raw[1]?.createdAt ?? raw[0]?.createdAt
    if (typeof createdAt === 'string') view.createdAt = createdAt
    return { raw, a, c, view }
  }

  return {
    async load() {
      const { raw, view } = await current()
      baseline = raw
      return raw.every(text => text === undefined) ? null : view
    },
    async save(snapshot) {
      const { raw, a, c, view } = await current()
      check(equal(raw, baseline))
      const next = normalize(snapshot)
      const incoming = new Map(next.nodes.map(n => [n.nodeId, n]))
      const native = new Set(c.nodes.map(n => n.nodeId))
      for (const old of view.nodes) {
        const node = incoming.get(old.nodeId)
        check(node && sameIdentity(old, node) && old.irohUpgrade === node.irohUpgrade)
        if (old.state === 'revoked' && node.state === 'approved') {
          check(c.pending.some(p => sameIdentity(node, p)))
          native.add(node.nodeId)
        } else {
          check(old.approvedAt === node.approvedAt && (old.state === 'approved' || equal(old, node)))
        }
      }
      const legacyNodes = a.nodes.map(old => {
        if (native.has(old.nodeId)) return old
        const { irohEndpointId, irohUpgrade, ...node } = incoming.get(old.nodeId)!
        incoming.delete(old.nodeId)
        return node
      })
      const nextC = { ...next, ...resources(next, [...incoming.values()]) }
      const nextA = { ...a, ...resources(next, legacyNodes.filter(n => n.state === 'approved')), nodes: legacyNodes }
      const { anchors } = merge(nextA, nextC, bind)
      // A only loses authority. Commit that first, then C (including grants)
      // last. A successful first write remains retryable if the second fails.
      baseline = raw
      if (!equal(a, nextA)) {
        const data = { ...nextA, createdAt: snapshot.createdAt }
        await legacy.save(data)
        raw[0] = JSON.parse(JSON.stringify(data))
      }
      if (!equal(c, nextC)) {
        const data = { ...nextC, createdAt: snapshot.createdAt, anchors }
        await side.save(data)
        raw[1] = JSON.parse(JSON.stringify(data))
      }
    },
  }
}
