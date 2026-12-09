import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createNodeProcessProbeHandler,
  NODE_PROCESS_PROBE_OPERATION,
  ProcessLedger,
  type OsPortListener,
  type OsProcessInspector,
  type OsProcessSnapshot,
} from './process-ledger.ts'

class FakeOsInspector implements OsProcessInspector {
  pids = new Map<number, OsProcessSnapshot>()
  ports = new Map<number, OsPortListener>()
  portProbeUnavailable = false

  async inspectPids(pids: readonly number[]): Promise<Map<number, OsProcessSnapshot> | null> {
    const out = new Map<number, OsProcessSnapshot>()
    for (const pid of pids) {
      const hit = this.pids.get(pid)
      if (hit) out.set(pid, hit)
    }
    return out
  }

  async inspectListeningPorts(ports: readonly number[]): Promise<Map<number, OsPortListener> | null> {
    if (this.portProbeUnavailable) return null
    const out = new Map<number, OsPortListener>()
    for (const port of ports) {
      const hit = this.ports.get(port)
      if (hit) out.set(port, hit)
    }
    return out
  }
}

describe('ProcessLedger', () => {
  test('classifies active-shadow, orphaned-shadow (after runtime restart), and external port owners', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'shadow-ledger-'))
    try {
      const ledgerPath = join(dir, 'process-ledger.v1.json')
      const inspector = new FakeOsInspector()

      // First runtime spawns PID 1001 (will survive restart as orphan) and PID 1002 (will exit cleanly).
      inspector.pids.set(1001, { pid: 1001, name: 'node.exe', startTime: '2026-12-09T01:00:00.000Z' })
      inspector.pids.set(1002, { pid: 1002, name: 'node.exe', startTime: '2026-12-09T01:01:00.000Z' })

      const firstRuntime = new ProcessLedger(ledgerPath, 'node-a', inspector, 'rt-1')
      await firstRuntime.init()
      firstRuntime.recordStart({
        pid: 1001,
        projectId: 'proj-1',
        sessionId: 'web:old-session',
        command: 'augloop run office-agent',
        processStartTime: '2026-12-09T01:00:00.000Z',
      })
      firstRuntime.recordStart({
        pid: 1002,
        projectId: 'proj-1',
        sessionId: 'web:old-session',
        command: 'yarn test',
        processStartTime: '2026-12-09T01:01:00.000Z',
      })
      firstRuntime.recordExit(1002, 0)
      await firstRuntime.flush()

      // Second runtime starts after crash/restart and spawns PID 2001.
      inspector.pids.set(2001, { pid: 2001, name: 'node.exe', startTime: '2026-12-09T02:00:00.000Z' })
      // External user devserver on port 443 (PID 9999, never in ledger).
      inspector.ports.set(6010, { port: 6010, pid: 1001, processName: 'node.exe', processStartTime: '2026-12-09T01:00:00.000Z' })
      inspector.ports.set(40400, { port: 40400, pid: 2001, processName: 'node.exe', processStartTime: '2026-12-09T02:00:00.000Z' })
      inspector.ports.set(443, { port: 443, pid: 9999, processName: 'sdx.exe', processStartTime: '2026-12-09T00:10:00.000Z' })

      const secondRuntime = new ProcessLedger(ledgerPath, 'node-a', inspector, 'rt-2')
      await secondRuntime.init()
      secondRuntime.recordStart({
        pid: 2001,
        projectId: 'proj-1',
        sessionId: 'web:active-session',
        command: 'augloop ecs proxy',
        processStartTime: '2026-12-09T02:00:00.000Z',
      })
      await secondRuntime.flush()

      const probe = await secondRuntime.probe({
        ports: [6010, 40400, 443, 9012],
        projectId: 'proj-1',
        liveManagedPids: new Set([2001]),
      })

      assert.equal(probe.osProbeSupported, true)
      assert.equal(probe.activeProcesses.length, 1)
      assert.equal(probe.activeProcesses[0].pid, 2001)
      assert.equal(probe.activeProcesses[0].ownership, 'active-shadow')
      assert.equal(probe.activeProcesses[0].sessionId, 'web:active-session')

      assert.equal(probe.orphanedProcesses.length, 1)
      assert.equal(probe.orphanedProcesses[0].pid, 1001)
      assert.equal(probe.orphanedProcesses[0].ownership, 'orphaned-shadow')
      assert.equal(probe.orphanedProcesses[0].sessionId, 'web:old-session')

      const byPort = new Map(probe.ports.map(p => [p.port, p]))
      assert.equal(byPort.get(6010)?.ownership, 'orphaned-shadow')
      assert.equal(byPort.get(40400)?.ownership, 'active-shadow')
      assert.equal(byPort.get(40400)?.sessionId, 'web:active-session')
      assert.equal(byPort.get(443)?.ownership, 'external')
      assert.equal(byPort.get(443)?.processName, 'sdx.exe')
      assert.equal(byPort.get(9012)?.state, 'free')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('ignores PID reuse when OS processStartTime does not match recorded ledger entry', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'shadow-ledger-reuse-'))
    try {
      const ledgerPath = join(dir, 'process-ledger.v1.json')
      const inspector = new FakeOsInspector()

      const rt1 = new ProcessLedger(ledgerPath, 'node-a', inspector, 'rt-1')
      await rt1.init()
      rt1.recordStart({
        pid: 5555,
        projectId: 'proj-1',
        sessionId: 'web:old',
        command: 'augloop run',
        processStartTime: '2026-12-09T01:00:00.000Z',
      })
      await rt1.flush()

      // OS reused PID 5555 hours later for an unrelated user process.
      inspector.pids.set(5555, { pid: 5555, name: 'code.exe', startTime: '2026-12-09T05:00:00.000Z' })
      inspector.ports.set(6010, { port: 6010, pid: 5555, processName: 'code.exe', processStartTime: '2026-12-09T05:00:00.000Z' })

      const rt2 = new ProcessLedger(ledgerPath, 'node-a', inspector, 'rt-2')
      const probe = await rt2.probe({ ports: [6010], projectId: 'proj-1' })
      await rt2.flush()

      assert.equal(probe.orphanedProcesses.length, 0)
      assert.equal(probe.ports[0].ownership, 'external')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('node.process.probe operation handler validates args and returns JSON', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'shadow-ledger-op-'))
    try {
      const inspector = new FakeOsInspector()
      const ledger = new ProcessLedger(join(dir, 'ledger.json'), 'child-1', inspector, 'rt-c1')
      const handler = createNodeProcessProbeHandler(ledger, () => new Set())
      assert.equal(handler.handles(NODE_PROCESS_PROBE_OPERATION), true)
      assert.equal(handler.handles('process.execute'), false)

      const raw = await handler.execute({ args: { ports: [6010], projectId: 'default' } }, new AbortController().signal)
      const parsed = JSON.parse(raw)
      assert.equal(parsed.nodeId, 'child-1')
      assert.equal(parsed.ports.length, 1)
      assert.equal(parsed.ports[0].state, 'free')

      await assert.rejects(
        () => handler.execute({ args: { ports: [99999] } }, new AbortController().signal),
        /Invalid port/,
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
