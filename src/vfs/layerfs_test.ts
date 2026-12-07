import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLayerFSHandler } from './layerfs.ts'
import { VirtualFs } from './virtual-fs.ts'
import type { FolderRecord } from '../folders/contracts.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { LAYERFS_V2_PINS } from '../execution/layerfs/bootstrap-pins.ts'
import { ManagedLayerFS, type LayerFSInstallation } from '../execution/layerfs/managed.ts'
import { LayerFSResources } from '../execution/layerfs/resource-service.ts'
import { LocalNodeTransport } from '../execution/layerfs/transport.ts'
import { writeFakeLayerFSModule } from '../execution/layerfs/v2-test-fixture.ts'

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

const folder = (id: string, mount = 'unused') => ({ id, kind: 'layerfs', projectId: 'one', name: id, mount }) as FolderRecord

test('VFS discovery is bounded and does not initialize service, load tools, or activate worker', async () => {
  const context = ownerContext('one')
  let lookups = 0
  const handler = createLayerFSHandler({
    projectId: 'one',
    folders: () => Array.from({ length: 105 }, (_, i) => folder(String(i))),
    existing: () => {
      lookups++
      return undefined
    },
  })
  const vfs = new VirtualFs()
  vfs.mount('v:layerfs', 'inspection', handler.read, handler.list)
  assert.match(String(await vfs.resolve('v:layerfs', context)), /keyset cursor/i)
  const first = JSON.parse(String(await vfs.resolve('v:layerfs/workspaces/0', context)))
  assert.equal(first.items.length, 100)
  assert.equal(first.hasMore, true)
  assert.equal(first.nextPagePos, 100)
  const second = JSON.parse(String(await handler.read('workspaces/100', context)))
  assert.equal(second.items.length, 5)
  assert.equal(second.hasMore, false)
  assert.equal(lookups, 0)

  await assert.rejects(async () => handler.read('0/history', context), /did not initialize/)
  assert.equal(lookups, 1)
  assert.throws(() => vfs.write('v:layerfs/0/publish', { content: 'x' }, context), /read.only|not writable/i)

  for (const path of ['0/publish/0', '0/merge/0', '0/diff/main/feature', '0/history/a/extra', 'workspaces/../0']) {
    await assert.rejects(async () => handler.read(path, context))
  }
  await assert.rejects(async () => handler.read('overview', { ...context, projectId: 'other' }))
})

test('VFS history/branch/immutable diff pages use LayerFS 2.x keyset cursors read-only without mutations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shadow-lfs-v2-vfs-'))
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
      { source: resource.revision, branch: 'feature', idempotencyKey: 'vfs-1' },
      ctx,
      async (m) => {
        mount = m
        return { id: 'registered' }
      },
      () => {},
    )

    const handler = createLayerFSHandler({
      projectId: 'one',
      folders: () => [folder('registered', mount)],
      existing: () => service,
    })

    const branches1 = JSON.parse(String(await handler.read('registered/branches', ctx)))
    assert.equal(branches1.ok, true)
    assert.equal(branches1.result.next_cursor, 'cur-2')

    const branches2 = JSON.parse(String(await handler.read('registered/branches/cur-2', ctx)))
    assert.equal(branches2.ok, true)
    assert.equal(branches2.result.next_cursor, null)

    const history = JSON.parse(String(await handler.read('registered/history', ctx)))
    assert.equal(history.ok, true)

    const diff = JSON.parse(String(await handler.read('registered/diff/aabb/ccdd', ctx)))
    assert.equal(diff.ok, true)

    await assert.rejects(service.observe('publish', { workspace: mount }, ctx), /read-only/)
    await assert.rejects(service.observe('diff_commits', { workspace: mount, ref: 'main', from: 'feature' }, ctx), /Immutable/)

    await service.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
