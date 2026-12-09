import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NodeInventoryResponse } from '../cluster/node-inventory.ts'
import {
  NODE_PROCESS_PROBE_OPERATION,
  type NodeProcessProbeResult,
} from './process-ledger.ts'
import {
  RESOURCE_POOL_CONFIG_VERSION,
  ResourcePoolConfigStore,
  ResourcePoolManager,
  type NodeProbeDispatcher,
} from './resource-pools.ts'

function makeInventory(): NodeInventoryResponse {
  return {
    version: 1,
    nodes: [
      {
        nodeId: 'main-node',
        displayName: 'CPC-honx-NGLQ5S',
        role: 'main',
        connection: 'connected',
        implementationVersion: '0.1.0',
        executionProtocol: 'compatible',
        support: { operations: ['process.execute', NODE_PROCESS_PROBE_OPERATION] },
        workdirs: [],
      },
      {
        nodeId: 'child-phys',
        displayName: 'physical-machine',
        role: 'child',
        connection: 'connected',
        implementationVersion: '0.1.0',
        executionProtocol: 'compatible',
        support: { operations: ['process.execute', NODE_PROCESS_PROBE_OPERATION] },
        workdirs: [],
      },
      {
        nodeId: 'child-yyt',
        displayName: 'CPC-honx-YYT700',
        role: 'child',
        connection: 'connected',
        implementationVersion: '0.1.0',
        executionProtocol: 'compatible',
        support: { operations: ['process.execute', NODE_PROCESS_PROBE_OPERATION] },
        workdirs: [],
      },
      {
        nodeId: 'child-offline',
        displayName: 'honx-laptop',
        role: 'child',
        connection: 'offline',
        implementationVersion: '0.1.0',
        executionProtocol: 'unknown',
        support: { operations: [] },
        workdirs: [],
      },
    ],
  }
}

describe('ResourcePoolManager', () => {
  test('auto-selects free device across Main/Child, respects external/orphan/active probes, and releases on session end', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'shadow-pools-'))
    try {
      const store = new ResourcePoolConfigStore(join(dir, 'resources.v1.json'))
      await store.write({
        version: RESOURCE_POOL_CONFIG_VERSION,
        slots: [
          { id: 'augloop@physical-machine', pool: 'augloop', device: 'physical-machine', ports: [6010, 40400] },
          { id: 'augloop@YYT700', pool: 'augloop', device: 'CPC-honx-YYT700', ports: [6010, 40400] },
          { id: 'augloop@laptop', pool: 'augloop', device: 'honx-laptop', ports: [6010, 40400] },
        ],
      })

      const probes = new Map<string, NodeProcessProbeResult>()
      // physical-machine has an external user devserver on port 6010.
      probes.set('child-phys', {
        nodeId: 'child-phys',
        runtimeId: 'rt-phys',
        probedAt: '2026-12-09T03:00:00.000Z',
        osProbeSupported: true,
        activeProcesses: [],
        orphanedProcesses: [],
        ports: [
          { port: 6010, state: 'occupied', pid: 2712, processName: 'node.exe', ownership: 'external' },
          { port: 40400, state: 'free' },
        ],
      })
      // YYT700 is completely free.
      probes.set('child-yyt', {
        nodeId: 'child-yyt',
        runtimeId: 'rt-yyt',
        probedAt: '2026-12-09T03:00:00.000Z',
        osProbeSupported: true,
        activeProcesses: [],
        orphanedProcesses: [],
        ports: [
          { port: 6010, state: 'free' },
          { port: 40400, state: 'free' },
        ],
      })

      const dispatcher: NodeProbeDispatcher = {
        async probeNode(nodeId) {
          const hit = probes.get(nodeId)
          if (!hit) throw new Error(`No probe for ${nodeId}`)
          return hit
        },
      }

      const manager = new ResourcePoolManager({
        projectId: 'default',
        configStore: store,
        inventory: makeInventory,
        probeDispatcher: dispatcher,
      })

      const signal = new AbortController().signal

      // Session A claims from pool "augloop" -> skips external-busy physical-machine, gets YYT700.
      const claimA = await manager.claim({ sessionId: 'web:session-a', pool: 'augloop', note: 'HTML E2E', signal })
      assert.equal(claimA.ok, true)
      if (!claimA.ok) throw new Error('expected ok')
      assert.equal(claimA.slotId, 'augloop@YYT700')
      assert.equal(claimA.resolvedNodeId, 'child-yyt')

      // Idempotent re-claim by Session A returns the same lease.
      const claimAAgain = await manager.claim({ sessionId: 'web:session-a', pool: 'augloop', signal })
      assert.equal(claimAAgain.ok, true)
      if (claimAAgain.ok) {
        assert.equal(claimAAgain.alreadyHeld, true)
        assert.equal(claimAAgain.leaseId, claimA.leaseId)
      }

      // Session B tries to claim from pool "augloop" -> all slots unavailable with exact reasons.
      const claimB = await manager.claim({ sessionId: 'web:session-b', pool: 'augloop', signal })
      assert.equal(claimB.ok, false)
      if (claimB.ok) throw new Error('expected failure')
      assert.equal(claimB.reason, 'no-free-slot')
      const statuses = Object.fromEntries(claimB.candidates.map(c => [c.id, c.status]))
      assert.deepEqual(statuses, {
        'augloop@physical-machine': 'external-busy',
        'augloop@YYT700': 'held',
        'augloop@laptop': 'device-offline',
      })

      // Session B cannot release Session A's lease.
      assert.equal(manager.release({ sessionId: 'web:session-b', leaseId: claimA.leaseId }).result, 'not-held-by-caller')

      // Session A stops/sleeps -> releaseSession frees YYT700.
      assert.equal(manager.releaseSession('web:session-a'), 1)

      // Session B can now claim YYT700.
      const claimB2 = await manager.claim({ sessionId: 'web:session-b', pool: 'augloop', signal })
      assert.equal(claimB2.ok, true)
      if (claimB2.ok) assert.equal(claimB2.slotId, 'augloop@YYT700')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('serializes concurrent claims so only one session wins the last free slot', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'shadow-pools-race-'))
    try {
      const store = new ResourcePoolConfigStore(join(dir, 'resources.v1.json'))
      await store.write({
        version: RESOURCE_POOL_CONFIG_VERSION,
        slots: [{ id: 'augloop@YYT700', pool: 'augloop', device: 'CPC-honx-YYT700', ports: [6010] }],
      })

      const dispatcher: NodeProbeDispatcher = {
        async probeNode(nodeId) {
          await new Promise(resolve => setTimeout(resolve, 15))
          return {
            nodeId,
            runtimeId: 'rt-yyt',
            probedAt: '2026-12-09T03:00:00.000Z',
            osProbeSupported: true,
            activeProcesses: [],
            orphanedProcesses: [],
            ports: [{ port: 6010, state: 'free' }],
          }
        },
      }

      const manager = new ResourcePoolManager({
        projectId: 'default',
        configStore: store,
        inventory: makeInventory,
        probeDispatcher: dispatcher,
      })

      const signal = new AbortController().signal
      const [r1, r2] = await Promise.all([
        manager.claim({ sessionId: 'web:s1', pool: 'augloop', signal }),
        manager.claim({ sessionId: 'web:s2', pool: 'augloop', signal }),
      ])
      assert.equal([r1.ok, r2.ok].filter(Boolean).length, 1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
