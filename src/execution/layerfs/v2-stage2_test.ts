import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ToolNoEffectError, ToolOutcomeUnknownError } from '../../tools/tool.ts'
import type { ExecutionContext } from '../../tools/context.ts'
import { LAYERFS_V2_PINS } from './bootstrap-pins.ts'
import { LayerFSClient } from './client.ts'
import {
  inspectReservation,
  operationResources,
  reconcileReservation,
  reserveOperation,
} from './coordination.ts'
import { executeLayerFSCommand } from './exec-engine.ts'
import { LayerFSNoEffectError } from './errors.ts'
import {
  ManagedLayerFS,
  installationSchema,
  resolveLayerFSV2Root,
  type LayerFSInstallation,
} from './managed.ts'
import { LayerFSResources } from './resource-service.ts'
import { LayerFSResourceCatalog, resourceSchema } from './resources.ts'
import { LocalNodeTransport, type LayerFSTransport } from './transport.ts'
import { writeFakeLayerFSModule } from './v2-test-fixture.ts'
import {
  LayerFSV1UnsupportedError,
  branchWorkspaceProjectRef,
  branchWorkspaceV4,
  parseBranchWorkspace,
} from './workspace-identity.ts'

function ownerContext(projectId: string, sessionId = 'web:owner'): ExecutionContext {
  const tools = { executionMode: 'session' as const } as unknown as ExecutionContext['tools']
  ;(tools as unknown as { dynamicOwner: unknown }).dynamicOwner = tools
  return {
    projectId,
    sessionId,
    channel: 'web',
    chatId: 'owner',
    admin: true,
    isGroup: false,
    signal: new AbortController().signal,
    tools,
  } as unknown as ExecutionContext
}

test('workspace-identity v4 round-trips, rejects v2/v3 with layerfs_v1_unsupported, and fits under 1024 chars', () => {
  const binding = branchWorkspaceV4({
    store: 'default',
    project: 'demo',
    branch: 'feat/work-1',
    machine: 'linux-host',
    ownerProject: 'proj-alpha',
    runtimeId: 'rt-1',
    resourceId: '11111111-2222-3333-4444-555555555555',
  })
  assert.ok(binding.startsWith('layerfs:'))
  assert.ok(binding.length < 400, `v4 binding length ${binding.length} should be well under 1024`)

  const parsed = parseBranchWorkspace(binding, 'demo')
  assert.equal(parsed.version, 4)
  assert.equal(parsed.store, 'default')
  assert.equal(parsed.project, 'demo')
  assert.equal(parsed.branch, 'feat/work-1')
  assert.equal(parsed.machine, 'linux-host')
  assert.equal(branchWorkspaceProjectRef(parsed), 'default/demo')

  // v2 and v3 historical bindings are rejected explicitly
  const v2 = 'layerfs:' + Buffer.from(JSON.stringify({ version: 2, project: 'demo', branch: 'main' })).toString('base64url')
  const v3 = 'layerfs:' + Buffer.from(JSON.stringify({
    version: 3,
    project: 'demo',
    branch: 'main',
    ownerProject: 'proj-alpha',
    runtimeId: 'rt-1',
    resourceId: '11111111-2222-3333-4444-555555555555',
  })).toString('base64url')

  assert.throws(() => parseBranchWorkspace(v2), (err: unknown) => err instanceof LayerFSV1UnsupportedError && err.code === 'layerfs_v1_unsupported')
  assert.throws(() => parseBranchWorkspace(v3), (err: unknown) => err instanceof LayerFSV1UnsupportedError && err.code === 'layerfs_v1_unsupported')
})

test('v2 resourceSchema enforces image for sandbox mode and allows optional image for host mode', () => {
  const base = {
    name: 'repo-a',
    runtimeId: 'rt-1',
    store: 'default',
    layerfsProject: 'demo',
    machine: 'macos-host',
    baselineRef: 'aabbccdd',
    source: {
      repository: 'https://github.com/example/repo',
      commit: '0123456789abcdef0123456789abcdef01234567',
    },
  }
  // sandboxMode='sandbox' without image -> fails
  assert.throws(() => resourceSchema.parse({ ...base, sandboxMode: 'sandbox' }))
  // sandboxMode='host' without image -> succeeds
  const hostRes = resourceSchema.parse({ ...base, sandboxMode: 'host' })
  assert.equal(hostRes.sandboxMode, 'host')
  assert.equal(hostRes.image, undefined)
  // sandboxMode='sandbox' with sha256 image -> succeeds
  const sbRes = resourceSchema.parse({
    ...base,
    machine: 'linux-host',
    sandboxMode: 'sandbox',
    image: LAYERFS_V2_PINS.images.sandbox,
  })
  assert.equal(sbRes.sandboxMode, 'sandbox')
})

test('ManagedLayerFS detects legacy v1.1 installation without touching it and manages v2 lifecycle cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shadow-lfs-v2-managed-'))
  try {
    const modulePath = await writeFakeLayerFSModule(dir)
    const home = join(dir, 'project-home')
    const legacyConfigDir = join(home, 'config')
    await mkdir(legacyConfigDir, { recursive: true })
    await writeFile(join(legacyConfigDir, 'layerfs-managed.json'), '{"version":1}', 'utf8')

    const managed = new ManagedLayerFS('proj-1', home, {
      createTransport: (_inst, root) => new LocalNodeTransport({ modulePath, root }),
    })

    // Legacy v1 detected by doctor & approvedInstallation, non-activating status
    assert.equal(managed.hasLegacyV1Installation(), true)
    const doc = await managed.doctor()
    assert.equal(doc.ok, false)
    assert.equal(doc.legacyV1Detected, true)
    await assert.rejects(managed.approvedInstallation(), /Legacy LayerFS v1\.1/)

    const preStatus = await managed.status()
    assert.equal(preStatus.connected, false)
    assert.equal(preStatus.ready, false)
    assert.equal(preStatus.legacyV1Detected, true)

    // Setup v2 installation
    const installation: LayerFSInstallation = installationSchema.parse({
      version: 2,
      platform: 'linux',
      apiRoot: modulePath,
      nativeAddon: join(dir, 'layerfs.node'),
      cliBin: join(dir, 'layerfs'),
      daemonBin: join(dir, 'layerfs-daemon'),
      defaultMachine: 'linux-host',
      revision: LAYERFS_V2_PINS.revision,
    })
    const status = await managed.setup(installation)
    assert.equal(status.connected, true)
    assert.equal(status.ready, true)
    assert.equal(status.phase, 'running')
    assert.equal(managed.hasLegacyV1Installation(), false) // v2 config now present

    // Root derivation isolates per runtimeId
    const winInst: LayerFSInstallation = {
      version: 2,
      platform: 'win32-wsl',
      distribution: 'LayerFS-Ubuntu',
      wslUser: 'root',
      linuxNode: '/opt/node',
      apiRoot: '/opt/api',
      nativeAddon: '/opt/layerfs.node',
      cliBin: '/opt/layerfs',
      daemonBin: '/opt/layerfs-daemon',
      defaultMachine: 'linux-host',
      revision: LAYERFS_V2_PINS.revision,
    }
    const wslRoot = resolveLayerFSV2Root(winInst, home, 'proj-1', 'rt-1')
    assert.match(wslRoot, /^\/var\/lib\/shadow-layerfs-v2\/[a-f0-9]{32}$/)

    // Recover restarts transport cleanly
    const recovered = await managed.recover()
    assert.equal(recovered.status.ready, true)
    assert.equal(recovered.doctor.ok, true)

    await managed.close()
    const postClose = await managed.status()
    assert.equal(postClose.connected, false)
    assert.equal(postClose.phase, 'stopped')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('exec-engine spills over to sandbox -2 on Capacity, collects spill files before unmount, and fails with ToolOutcomeUnknownError on unmount failure', async () => {
  const createdSandboxes: string[] = []
  const mountCalls: Array<{ sandbox?: string; host?: boolean }> = []
  let spillCleared = false
  let failUnmount = false

  const fakeTransport: LayerFSTransport = {
    connected: true,
    workerPid: 1234,
    async start() {},
    async close() {},
    async call<T>(family: string, method: string, args: unknown[]): Promise<T> {
      const key = `${family}.${method}`
      if (key === 'sandbox.get') {
        throw new LayerFSNoEffectError('NotFound', { layerfsCode: 'NotFound' })
      }
      if (key === 'sandbox.create') {
        createdSandboxes.push(String(args[0]))
        return { ok: true, sandbox: args[0], state: 'ready' } as T
      }
      if (key === 'workspace.mount') {
        const opts = args[2] as { sandbox?: string; host?: boolean }
        mountCalls.push(opts)
        // First sandbox hits Capacity (16 mounts full) -> must roll over to -2
        if (opts.sandbox && !opts.sandbox.endsWith('-2')) {
          throw new LayerFSNoEffectError('Capacity reached', { layerfsCode: 'Capacity' })
        }
        return { workspace: 'ws-spill-1', path: '/workspace', sandbox: opts.sandbox } as T
      }
      if (key === 'workspace.exec') {
        return {
          exit_code: 1, // non-zero exit must still commit workspace edits
          stdout: '',
          stderr: 'warn',
          stdout_file: '/tmp/out.log',
          stderr_file: null,
          exec: 'exec-99',
        } as T
      }
      if (key === 'sandbox.files') {
        assert.equal(spillCleared, false, 'sandbox.files must be called BEFORE workspace.unmount')
        return { text: 'spilled stdout payload', eof: true } as T
      }
      if (key === 'workspace.commit') {
        return { outcome: 'committed', commit: 'aabbcc', branch: 'work', root: 'ddeeff' } as T
      }
      if (key === 'workspace.unmount') {
        spillCleared = true
        if (failUnmount) throw new Error('unmount stuck')
        return { ok: true } as T
      }
      throw new Error(`Unexpected call: ${key}`)
    },
  }

  const client = new LayerFSClient(fakeTransport)
  const result = await executeLayerFSCommand(
    client,
    {
      runtimeId: 'rt-1',
      projectRef: 'default/demo',
      branch: 'work',
      machine: 'linux-host',
      sandboxMode: 'sandbox',
      image: LAYERFS_V2_PINS.images.sandbox,
    },
    { command: 'echo hi && exit 1' },
  )

  assert.equal(createdSandboxes.length, 2)
  assert.ok(createdSandboxes[1]!.endsWith('-2'))
  assert.equal(result.exitCode, 1)
  assert.equal(result.stdout, 'spilled stdout payload')
  assert.equal(result.commit, 'aabbcc')
  assert.equal(spillCleared, true)

  // Unmount failure must raise ToolOutcomeUnknownError
  spillCleared = false
  failUnmount = true
  await assert.rejects(
    executeLayerFSCommand(
      client,
      {
        runtimeId: 'rt-1',
        projectRef: 'default/demo',
        branch: 'work',
        machine: 'linux-host',
        sandboxMode: 'host',
      },
      { command: 'true' },
    ),
    (err: unknown) => err instanceof ToolOutcomeUnknownError,
  )
})

test('LayerFSResources end-to-end: runtimePlan/Start, register, createWorkspace v4, lazy reactivation after close, non-activating observe, and coordination reconciliation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shadow-lfs-v2-svc-'))
  try {
    const modulePath = await writeFakeLayerFSModule(dir)
    const home = join(dir, 'home')
    const installation: LayerFSInstallation = {
      version: 2,
      platform: 'linux',
      apiRoot: modulePath,
      nativeAddon: join(dir, 'layerfs.node'),
      cliBin: join(dir, 'layerfs'),
      daemonBin: join(dir, 'layerfs-daemon'),
      defaultMachine: 'linux-host',
      revision: LAYERFS_V2_PINS.revision,
    }

    const createService = () =>
      new LayerFSResources('proj-1', home, {
        installation: async () => installation,
        runtime: (rtHome, rtId) =>
          new ManagedLayerFS('proj-1', rtHome, {
            runtimeId: rtId,
            createTransport: (_inst, root) => new LocalNodeTransport({ modulePath, root }),
          }),
      })

    const ctx = ownerContext('proj-1')
    const svc1 = createService()

    const planned = await svc1.runtimePlan('rt-1', ctx)
    assert.equal(planned.phase, 'planned')

    const started = await svc1.runtimeStart('rt-1', ctx)
    assert.equal(started.ready, true)

    const resource = await svc1.register(
      {
        name: 'demo-res',
        runtimeId: 'rt-1',
        store: 'default',
        layerfsProject: 'demo',
        machine: 'linux-host',
        sandboxMode: 'sandbox',
        baselineRef: 'aabb',
        image: LAYERFS_V2_PINS.images.sandbox,
        source: {
          repository: 'https://github.com/example/demo',
          commit: '0123456789abcdef0123456789abcdef01234567',
        },
      },
      ctx,
    )

    let registeredMount = ''
    const createdJson = await svc1.createWorkspace(
      { source: resource.revision, branch: 'work-1', idempotencyKey: 'idem-1' },
      ctx,
      async (mount) => {
        registeredMount = mount
        return { id: 'ws-folder-uuid-1' }
      },
      () => {},
    )
    const created = JSON.parse(createdJson)
    assert.equal(created.branch, 'work-1')
    assert.equal(parseBranchWorkspace(registeredMount).version, 4)

    // Write and read on v4 workspace
    const writeOut = JSON.parse(
      String(await svc1.execute('write', { workspace: registeredMount, path: 'hello.txt', content: 'v2 works' }, ctx)),
    )
    assert.equal(writeOut.ok, true)

    const readOut = JSON.parse(
      String(await svc1.execute('read', { workspace: registeredMount, path: 'hello.txt' }, ctx)),
    )
    assert.equal(readOut.ok, true)
    assert.equal(readOut.result.text, 'v2 works')

    // Close service cleanly -> runtime becomes stopped
    await svc1.close()

    // New service instance after restart: runtimeStatus is non-activating (stopped)
    const svc2 = createService()
    const statusAfterRestart = await svc2.runtimeStatus('rt-1', ctx.signal)
    assert.equal(statusAfterRestart.phase, 'stopped')
    assert.equal(statusAfterRestart.ready, false)

    // observe() must NOT lazily activate a stopped runtime
    await assert.rejects(
      svc2.observe('branches', { workspace: registeredMount }, ctx),
      (err: unknown) => err instanceof ToolNoEffectError,
    )

    // Active workspace read lazily reactivates the previously ready runtime
    const lazyRead = JSON.parse(
      String(await svc2.execute('read', { workspace: registeredMount, path: 'README.md' }, ctx)),
    )
    assert.equal(lazyRead.ok, true)
    assert.match(lazyRead.result.text, /hello world/)

    // Now observe() works because runtime is connected
    const obs = JSON.parse(await svc2.observe('branches', { workspace: registeredMount }, ctx))
    assert.equal(obs.ok, true)
    assert.equal(obs.result.items[0].name, 'main')

    await svc2.close()

    // Verify coordination reserveOperation + reconcileReservation directly
    const baseJournal = join(dir, 'coord-test', 'op.jsonl')
    const res = await reserveOperation({
      baseJournal,
      project: 'default/demo',
      action: 'merge',
      resources: operationResources('merge', { ref: 'a', branch: 'b', name: 'c' }),
    })
    const snap = inspectReservation(res.database, res.owner)
    assert.equal(snap.phase, 'reserved')
    const reconciled = await reconcileReservation(res.database, res.owner, snap.fingerprint, async () => ({
      ownerInactive: true,
      outcome: 'not-dispatched',
      receipt: { verifiedBy: 'test' },
    }))
    assert.equal(reconciled.phase, 'released')
    const db = new DatabaseSync(res.database, { readOnly: true })
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM reservations').get()!.n, 0)
    } finally {
      db.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
