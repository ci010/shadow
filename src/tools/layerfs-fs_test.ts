import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExecutionContext } from './context.ts'
import { createLayerFSFSTools, validateFSInput } from './layerfs-fs.ts'
import { layerFSToolContracts } from './layerfs.ts'
import { LAYERFS_V2_PINS } from '../execution/layerfs/bootstrap-pins.ts'
import { ManagedLayerFS, type LayerFSInstallation } from '../execution/layerfs/managed.ts'
import { LayerFSResources } from '../execution/layerfs/resource-service.ts'
import { LocalNodeTransport } from '../execution/layerfs/transport.ts'
import { writeFakeLayerFSModule } from '../execution/layerfs/v2-test-fixture.ts'
import { branchWorkspaceV4 } from '../execution/layerfs/workspace-identity.ts'

function ownerContext(projectId: string): ExecutionContext {
  const tools = { executionMode: 'session' as const } as unknown as ExecutionContext['tools']
  ;(tools as unknown as { dynamicOwner: unknown }).dynamicOwner = tools
  return {
    projectId,
    sessionId: 'web:owner',
    channel: 'web',
    chatId: 'owner',
    admin: true,
    isGroup: false,
    signal: new AbortController().signal,
    tools,
  } as unknown as ExecutionContext
}

test('LayerFS 2.x contracts expose fs_*, commit_diff, fs_history, branch_merge/publish, project_init/export without diff_files', () => {
  const names = layerFSToolContracts().map((t) => t.name)
  for (const name of [
    'layerfs_fs_mkdir',
    'layerfs_fs_rm',
    'layerfs_fs_cp',
    'layerfs_fs_mv',
    'layerfs_fs_apply',
    'layerfs_fs_blame',
    'layerfs_fs_history',
    'layerfs_commit_diff',
    'layerfs_branch_merge',
    'layerfs_branch_publish',
    'layerfs_project_init',
    'layerfs_project_export',
  ]) {
    assert.ok(names.includes(name), `missing ${name}`)
  }
  assert.ok(!names.includes('layerfs_fs_diff_files'))
})

test('LayerFS 2.x FS/commit/export tools execute cleanly and enforce v4/readonly/validation guards', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shadow-lfs-v2-fstools-'))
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
    const ctx = ownerContext('one')
    const service = new LayerFSResources('one', home, {
      installation: async () => installation,
      runtime: (rtHome, rtId) =>
        new ManagedLayerFS('one', rtHome, {
          runtimeId: rtId,
          createTransport: (_inst, root) => new LocalNodeTransport({ modulePath, root }),
        }),
    })
    await service.runtimePlan('rt-1', ctx)
    await service.runtimeStart('rt-1', ctx)
    const resource = await service.register(
      {
        name: 'demo',
        runtimeId: 'rt-1',
        store: 'default',
        layerfsProject: 'demo',
        machine: 'linux-host',
        sandboxMode: 'host',
        baselineRef: 'aabb',
        source: { repository: 'https://github.com/example/demo', commit: '0123456789abcdef0123456789abcdef01234567' },
      },
      ctx,
    )
    let mount = ''
    await service.createWorkspace(
      { source: resource.revision, branch: 'feature', idempotencyKey: 'fs-1' },
      ctx,
      async (m) => {
        mount = m
        return { id: 'ws-1' }
      },
      () => {},
    )

    const tools = createLayerFSFSTools(service)
    const run = (toolName: string, input: Record<string, unknown>, context = ctx) =>
      tools.find((t) => t.name === toolName)!.execute({ workspace: mount, ...input }, context)

    const mkdirOut = JSON.parse(String(await run('layerfs_fs_mkdir', { path: 'sub', message: 'create sub' })))
    assert.equal(mkdirOut.ok, true)
    assert.equal(mkdirOut.result.outcome, 'committed')

    const rmOut = JSON.parse(String(await run('layerfs_fs_rm', { path: '/sub', recursive: true })))
    assert.equal(rmOut.ok, true)

    // Relative paths inside apply + 512 KiB batch limit + optional message/expected
    const applyOut = JSON.parse(
      String(
        await run('layerfs_fs_apply', {
          message: 'atomic batch',
          expected: 'aabb',
          changes: [
            { op: 'write', path: 'a.txt', content: 'x'.repeat(80 * 1024) },
            { op: 'edit', path: 'a.txt', old_string: 'xxxx', new_string: 'yyyy', replace_all: true },
            { op: 'chmod', path: '/a.txt', mode: '0644' },
          ],
        }),
      ),
    )
    assert.equal(applyOut.ok, true)

    const histOut = JSON.parse(String(await run('layerfs_fs_history', { path: 'README.md' })))
    assert.equal(histOut.ok, true)

    const diffOut = JSON.parse(String(await run('layerfs_commit_diff', { ref: 'feature', from: 'main', withPatch: true })))
    assert.equal(diffOut.ok, true)

    const mergeOut = JSON.parse(String(await run('layerfs_branch_merge', { from: 'main', into: 'integration-1', message: 'integrate' })))
    assert.equal(mergeOut.ok, true)
    assert.equal(mergeOut.result.outcome, 'merged')

    const publishOut = JSON.parse(String(await run('layerfs_branch_publish', { expected: 'aabb' })))
    assert.equal(publishOut.ok, true)
    assert.equal(publishOut.result.outcome, 'published')

    // One-step native project_init onboarding
    const initRes = await service.projectInit(
      {
        runtimeId: 'rt-1',
        name: 'onboarded',
        sourceFolder: '/tmp/source-repo',
        source: { repository: 'https://github.com/example/onboarded', commit: '0123456789abcdef0123456789abcdef01234567' },
      },
      ctx,
    )
    assert.equal(initRes.resource.store, 'default')
    assert.equal(initRes.resource.layerfsProject, 'onboarded')
    assert.equal(initRes.resource.sandboxMode, 'host')
    assert.equal(initRes.resource.baselineRef, 'aabb')

    const exportOut = JSON.parse(String(await run('layerfs_project_export', { destination: '/tmp/out' })))
    assert.equal(exportOut.ok, true)

    // Validation & authority checks
    assert.throws(() => validateFSInput('rm', { path: '/../x' }))
    assert.throws(() => validateFSInput('merge', { from: 'feature', into: 'main' }))
    assert.throws(() => validateFSInput('apply', { changes: [{ op: 'edit', path: '/a', oldText: 'x' }] }))
    await assert.rejects(run('layerfs_fs_mkdir', { path: '/x' }, { ...ctx, projectId: 'other' }))
    await assert.rejects(run('layerfs_fs_mkdir', { path: '/x' }, { ...ctx, recoveringToolCall: true }))

    const forged = branchWorkspaceV4({
      store: 'default',
      project: 'demo',
      branch: 'feature',
      machine: 'linux-host',
      ownerProject: 'one',
      runtimeId: 'rt-1',
      resourceId: resource.revision,
    })
    // Unregistered workspace (different branch)
    const unreg = branchWorkspaceV4({
      store: 'default',
      project: 'demo',
      branch: 'other',
      machine: 'linux-host',
      ownerProject: 'one',
      runtimeId: 'rt-1',
      resourceId: resource.revision,
    })
    assert.ok(forged)
    await assert.rejects(run('layerfs_fs_mkdir', { workspace: unreg, path: '/x' }), /Unregistered/)

    await service.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
