import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReadTool } from './read.ts'
import { WriteTool } from './filesystem.ts'
import { SearchTool } from './search.ts'
import { ExecTool } from './shell.ts'
import { CommandHandlerManager } from './shell-commands/command-handler.ts'
import type { ProcessManager } from '../execution/processes/manager.ts'
import type { BackgroundTaskManager } from '../agent/background-task.ts'
import type { ExecutionContext } from './context.ts'
import { toolResultText } from './tool.ts'
import { LAYERFS_V2_PINS } from '../execution/layerfs/bootstrap-pins.ts'
import { ManagedLayerFS, type LayerFSInstallation } from '../execution/layerfs/managed.ts'
import { closeLayerFSResources, layerfsResources, LayerFSResources } from '../execution/layerfs/resource-service.ts'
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

test('LayerFS 2.x ordinary tools: read (text + binary reject), write (overwrite + edit flag g), search (regex + include), and exec', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shadow-lfs-v2-route-'))
  const home = join(dir, 'home')
  try {
    const modulePath = await writeFakeLayerFSModule(dir)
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
    const service = layerfsResources(
      'one',
      home,
      () =>
        new LayerFSResources('one', home, {
          installation: async () => installation,
          runtime: (rtHome, rtId) =>
            new ManagedLayerFS('one', rtHome, {
              runtimeId: rtId,
              createTransport: (_inst, root) => new LocalNodeTransport({ modulePath, root }),
            }),
        }),
    )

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
      { source: resource.revision, branch: 'feature', idempotencyKey: 'route-1' },
      ctx,
      async (m) => {
        mount = m
        return { id: 'registered' }
      },
      () => {},
    )

    const context: ExecutionContext = {
      ...ctx,
      layerfsWorkdir: { workspace: mount },
      resolveToolTarget: async () => ({
        layerfsWorkdir: { workspace: mount },
        fileChangeTarget: { nodeId: 'layerfs', workdirId: mount, folderId: 'registered' },
      }),
    }

    const read = new ReadTool(home)
    const write = new WriteTool(home)
    const search = new SearchTool(home, undefined, undefined, false)
    const background = {
      runPromiseTask: (_opts: unknown, p: Promise<string>) => {
        void p.catch(() => {})
        return '1'
      },
    } as unknown as BackgroundTaskManager
    const exec = new ExecTool(home, 120_000, new CommandHandlerManager(), {} as ProcessManager, 'sh', background)

    // Text read
    assert.match(toolResultText(await read.execute({ path: 'README.md' }, context)), /hello world/)

    // Binary file read rejected cleanly
    await assert.rejects(read.execute({ path: 'binary.png' }, context), /binary\/image/)

    // Write overwrite & global edit (flag: 'g')
    assert.match(toolResultText(await write.execute({ path: 'notes.txt', content: 'foo bar foo' }, context)), /LayerFS 2\.x/)
    assert.match(
      toolResultText(await write.execute({ path: 'notes.txt', match: 'foo', content: 'baz', flag: 'g' }, context)),
      /LayerFS 2\.x/,
    )
    // Append still rejected
    await assert.rejects(write.execute({ path: 'notes.txt', content: 'x', flag: 'a' }, context), /append/i)

    // Search grep with include filter & glob
    const grepRes = JSON.parse(await search.execute({ handler: 'grep', query: 'answer', include: '*.ts', path: '/' }, context))
    assert.equal(grepRes.ok, true)
    assert.equal(grepRes.result.items[0].path, '/src/app.ts')

    const globRes = JSON.parse(await search.execute({ handler: 'glob', query: '**/*', path: '/' }, context))
    assert.equal(globRes.ok, true)

    // Exec on LayerFS 2.x branch
    const execRes = JSON.parse(toolResultText(await exec.execute({ script: 'echo hi', shell: 'sh' }, context)))
    assert.equal(execRes.ok, true)
    assert.equal(execRes.result.exitCode, 0)
  } finally {
    await closeLayerFSResources('one', home)
    await rm(dir, { recursive: true, force: true })
  }
})
