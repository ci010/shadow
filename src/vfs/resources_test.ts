import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NodeInventoryResponse } from '../cluster/node-inventory.ts'
import type { ExecutionContext } from '../tools/context.ts'
import {
  NODE_PROCESS_PROBE_OPERATION,
  type NodeProcessProbeResult,
} from '../execution/process-ledger.ts'
import {
  ResourcePoolConfigStore,
  ResourcePoolManager,
  type NodeProbeDispatcher,
} from '../execution/resource-pools.ts'
import { createResourceConfigVfsHandler, createResourcesVfsHandler } from './resources.ts'
import { ResourceClaimTool, ResourceReleaseTool } from '../tools/resource-pool.ts'

function ctx(sessionId: string, executionMode: 'session' | 'call' = 'session'): ExecutionContext {
  return {
    projectId: 'default',
    sessionId,
    channel: 'web',
    cwd: process.cwd(),
    signal: new AbortController().signal,
    tools: { executionMode },
  } as unknown as ExecutionContext
}

function makeInventory(): NodeInventoryResponse {
  return {
    version: 1,
    nodes: [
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
    ],
  }
}

describe('v:config/resources.json, v:resources, and resource_claim/resource_release tools', () => {
  test('round-trips config write with revision guard, live VFS inspection, and tool claim/release', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'shadow-res-vfs-'))
    try {
      const store = new ResourcePoolConfigStore(join(dir, 'resources.v1.json'))
      const probeResult: NodeProcessProbeResult = {
        nodeId: 'child-yyt',
        runtimeId: 'rt-yyt',
        probedAt: '2026-12-09T04:00:00.000Z',
        osProbeSupported: true,
        activeProcesses: [],
        orphanedProcesses: [],
        ports: [{ port: 6010, state: 'free' }],
      }
      const dispatcher: NodeProbeDispatcher = { async probeNode() { return probeResult } }
      const manager = new ResourcePoolManager({
        projectId: 'default',
        configStore: store,
        inventory: makeInventory,
        probeDispatcher: dispatcher,
      })

      const configVfs = createResourceConfigVfsHandler({ projectId: 'default', configStore: store })
      const resourcesVfs = createResourcesVfsHandler({ projectId: 'default', manager })
      const claimTool = new ResourceClaimTool(manager)
      const releaseTool = new ResourceReleaseTool(manager)

      const ownerCtx = ctx('web:owner-1')
      const initial = JSON.parse(await configVfs.read('resources.json', ownerCtx))
      assert.equal(initial.version, 1)
      assert.deepEqual(initial.slots, [])

      // Call mode cannot write config.
      await assert.rejects(
        async () => await configVfs.write('resources.json', { content: JSON.stringify({ ...initial, slots: [] }) }, ctx('web:owner-1', 'call')),
        /unavailable in call mode/,
      )

      // Stale revision rejected.
      await assert.rejects(
        async () => await configVfs.write('resources.json', { content: JSON.stringify({ revision: 'stale', version: 1, slots: [] }) }, ownerCtx),
        /revision conflict/,
      )

      // Valid write declares augloop pool.
      const saveMsg = await configVfs.write('resources.json', {
        content: JSON.stringify({
          revision: initial.revision,
          version: 1,
          slots: [
            { id: 'augloop@YYT700', pool: 'augloop', device: 'CPC-honx-YYT700', ports: [6010] },
          ],
        }),
      }, ownerCtx)
      assert.match(saveMsg, /1 slot/)

      // Inspect v:resources root & pool view.
      const rootView = await resourcesVfs.read('', ownerCtx)
      assert.match(rootView, /Pool: augloop/)
      assert.match(rootView, /augloop@YYT700 \[status=free\]/)

      // Claim via tool.
      const claimed = JSON.parse(await claimTool.execute({ pool: 'augloop', note: 'run E2E' }, ownerCtx))
      assert.equal(claimed.ok, true)
      assert.equal(claimed.slotId, 'augloop@YYT700')

      const mine = JSON.parse(await resourcesVfs.read('leases/mine', ownerCtx))
      assert.equal(mine.length, 1)
      assert.equal(mine[0].leaseId, claimed.leaseId)

      // Release via tool.
      const released = JSON.parse(await releaseTool.execute({ lease_id: claimed.leaseId }, ownerCtx))
      assert.equal(released.result, 'released')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
