import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { WorkspaceRegisterTool } from './workspace-register.ts'
import { FolderRegistry } from '../folders/registry.ts'
import { ProjectCatalog } from '../projects/catalog.ts'
import type { ExecutionContext } from './context.ts'

const signal = new AbortController().signal
const context = { projectId: 'default', sessionId: 'owner', signal } as ExecutionContext

test('local registration uses ownership, preserves contents, supports duplicate/recovery and fails closed', async () => {
  const temporary = await mkdtemp(join(process.cwd(), '.workspace-register-test-'))
  try {
    const home = join(temporary, 'host')
    const catalog = new ProjectCatalog(home); await catalog.init()
    const folders = new FolderRegistry(home, { catalog, projectId: 'default' }); await folders.init()
    const tool = new WorkspaceRegisterTool(folders, 'default', id => id === 'owner')
    const path = join(temporary, 'baseline')
    const request = { mode: 'create_empty', path, description: 'Baseline destination' }
    const first = JSON.parse(await tool.execute(request, context))
    assert.equal(first.created, true)
    const copies = await Promise.all([tool.execute(request, context), tool.execute(request, context)])
    for (const copy of copies) assert.equal(JSON.parse(copy).workspaceId, first.workspaceId)
    assert.equal(folders.list().length, 1)
    assert.equal(context.folderId, undefined)
    await writeFile(join(path, 'keep'), 'unchanged')
    await assert.rejects(tool.execute(request, context), /empty directory/)
    assert.equal(JSON.parse(await tool.execute({ path, mode: 'existing', description: 'ignored' }, context)).workspaceId, first.workspaceId)
    assert.equal(folders.get(first.workspaceId)?.description, request.description)
    assert.equal(await readFile(join(path, 'keep'), 'utf8'), 'unchanged')

    const recovery = join(temporary, 'recovery')
    const failing = new WorkspaceRegisterTool({ acquireAccess: () => folders.acquireAccess(), reserveDestination: p => folders.reserveDestination(p), register: async () => { throw new Error('injected registration failure') } }, 'default', () => true)
    await assert.rejects(failing.execute({ path: recovery, mode: 'create_empty' }, context), /injected registration failure.*Directory retained/)
    assert.deepEqual(await readdir(recovery), [])
    assert.equal(JSON.parse(await tool.execute({ path: recovery, mode: 'create_empty' }, context)).created, false)

    const foreign = await catalog.create('Foreign')
    const owned = join(temporary, 'foreign'); await mkdir(owned)
    await catalog.registerFolder(foreign.id, owned)
    await assert.rejects(tool.execute({ path: owned, mode: 'existing' }, context), /another project/)
    const forbidden = join(owned, 'child')
    await assert.rejects(tool.execute({ path: forbidden, mode: 'create_empty' }, context), /another project/)
    await assert.rejects(readdir(forbidden), { code: 'ENOENT' })
    await assert.rejects(tool.execute({ path: join(home, 'bad'), mode: 'create_empty' }, context), /host data/)

    for (const changed of [{ projectId: 'foreign' }, { sessionId: 'worker' }, { scriptInvocation: true }]) {
      await assert.rejects(tool.execute(request, { ...context, ...changed } as ExecutionContext), /unavailable/)
    }
    await assert.rejects(tool.execute(request, { ...context, remoteWorkdir: {} } as ExecutionContext), /explicit nodeId/)
    for (const bad of ['relative', `${temporary}/../escape`, '//server/share', '\\\\server\\share']) {
      await assert.rejects(tool.execute({ path: bad, mode: 'create_empty' }, context))
    }
    await assert.rejects(tool.execute({ path: join(temporary, 'missing', 'child'), mode: 'create_empty' }, context), /ENOENT/)
    await assert.rejects(tool.execute({ ...request, projectId: 'foreign' }, context), /Invalid/)
    const cancelled = new AbortController(); cancelled.abort()
    const cancelledPath = join(temporary, 'cancelled')
    await assert.rejects(tool.execute({ path: cancelledPath, mode: 'create_empty' }, { ...context, signal: cancelled.signal }))
    await assert.rejects(readdir(cancelledPath), { code: 'ENOENT' })
    const file = join(temporary, 'file'); await writeFile(file, 'preserved')
    await assert.rejects(tool.execute({ path: file, mode: 'create_empty' }, context), /folder is unavailable/)
    assert.equal(await readFile(file, 'utf8'), 'preserved')
    const restartedCatalog = new ProjectCatalog(home); await restartedCatalog.init()
    const restartedFolders = new FolderRegistry(home, { catalog: restartedCatalog, projectId: 'default' }); await restartedFolders.init()
    const restartedTool = new WorkspaceRegisterTool(restartedFolders, 'default', () => true)
    assert.equal(JSON.parse(await restartedTool.execute({ path, mode: 'existing' }, context)).workspaceId, first.workspaceId)
    const link = join(temporary, 'link')
    await symlink(path, link, process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(tool.execute({ path: link, mode: 'existing' }, context), /linked ancestors/)
    await assert.rejects(tool.execute({ path: join(link, 'escape'), mode: 'create_empty' }, context), /linked ancestors/)
    await assert.rejects(readdir(join(path, 'escape')), { code: 'ENOENT' })
    assert.equal(folders.list().length, 2)
  } finally { await rm(temporary, { recursive: true, force: true }) }
})

test('remote registration supports existing, create_empty, description, and remote sessions with explicit nodeId', async () => {
  const { FOLDER_BROWSE_OPERATION, FOLDER_SELECT_OPERATION } = await import('../folders/picker.ts')
  const { ManagedChildWorkdirs } = await import('../execution/managed-child-workdirs.ts')
  const { LocalExecutor } = await import('../execution/local-executor.ts')
  const { RemoteFolderOwnership } = await import('../folders/remote-ownership.ts')
  const temporary = await mkdtemp(join(process.cwd(), '.workspace-register-remote-test-'))
  try {
    const home = join(temporary, 'host')
    const childRoot = join(temporary, 'child-root')
    const catalog = new ProjectCatalog(home); await catalog.init()
    const advertised = new Map<string, any>()
    const child = new ManagedChildWorkdirs(childRoot, 'child-1', [])
    child.onWorkdir = async descriptor => { advertised.set(descriptor.workdirId, descriptor) }
    await child.init()
    const { ProcessManager } = await import('../execution/processes/manager.ts')
    const { managedProjectScope } = await import('../execution/managed-workdir.ts')
    const scope = managedProjectScope('default')
    const executor = new LocalExecutor(new ProcessManager(), 'child-1', child.operationHandlers, (request, signal) => child.assertCanExecute(request, signal))
    const remoteOwnership = new RemoteFolderOwnership({
      projectId: 'default',
      catalog,
      executor: { execute: (req: any, sig: any) => executor.execute({ ...req, projectScope: scope }, sig) } as any,
      lookup: ref => ({ node: 'online', workdir: advertised.get(ref.workdirId), incompatible: false }),
      workdir: ref => advertised.get(ref.workdirId),
    })
    const folders = new FolderRegistry(home, { catalog, projectId: 'default' }); await folders.init()
    folders.configureRemote(remoteOwnership)
    const picker = {
      inventory: () => ({
        version: 1,
        nodes: [
          { nodeId: 'main-1', name: 'main', role: 'main', connection: 'connected', executionProtocol: 'compatible', support: { operations: [] } },
          { nodeId: 'child-1', name: 'child', role: 'child', connection: 'connected', executionProtocol: 'compatible', support: { operations: [FOLDER_BROWSE_OPERATION, FOLDER_SELECT_OPERATION] } },
          { nodeId: 'offline-child', name: 'offline', role: 'child', connection: 'disconnected', executionProtocol: 'compatible', support: { operations: [FOLDER_BROWSE_OPERATION, FOLDER_SELECT_OPERATION] } },
        ],
      }) as any,
      executor: { execute: (req: any, sig: any) => executor.execute({ ...req, projectScope: scope }, sig) } as any,
    }
    const tool = new WorkspaceRegisterTool(folders, 'default', id => id === 'owner', picker)

    // 1. Register existing remote directory with description from a local session
    const existingRemote = join(temporary, 'remote-existing'); await mkdir(existingRemote)
    await writeFile(join(existingRemote, 'hello.txt'), 'world')
    const r1 = JSON.parse(await tool.execute({ nodeId: 'child-1', path: existingRemote, mode: 'existing', description: 'Remote existing' }, context))
    assert.equal(r1.registered, true)
    assert.equal(r1.created, false)
    assert.equal(r1.nodeId, 'child-1')
    assert.equal(folders.get(r1.workspaceId)?.description, 'Remote existing')
    assert.equal(folders.get(r1.workspaceId)?.kind, 'remote')

    // 2. Register create_empty remote directory from a remote session
    const remoteContext = { ...context, remoteWorkdir: { nodeId: 'child-1', workdirId: 'w', executor } } as ExecutionContext
    const newRemote = join(temporary, 'remote-created')
    const r2 = JSON.parse(await tool.execute({ nodeId: 'child-1', path: newRemote, mode: 'create_empty', description: 'Remote new' }, remoteContext))
    assert.equal(r2.registered, true)
    assert.equal(r2.created, true)
    assert.equal(r2.nodeId, 'child-1')
    assert.equal(folders.get(r2.workspaceId)?.description, 'Remote new')
    assert.deepEqual(await readdir(newRemote), [])

    // 3. Retry create_empty on already empty directory succeeds with created: false
    const r2Retry = JSON.parse(await tool.execute({ nodeId: 'child-1', path: newRemote, mode: 'create_empty' }, remoteContext))
    assert.equal(r2Retry.workspaceId, r2.workspaceId)
    assert.equal(r2Retry.created, false)

    // 4. create_empty on non-empty remote directory fails
    await assert.rejects(tool.execute({ nodeId: 'child-1', path: existingRemote, mode: 'create_empty' }, context), /empty directory/)

    // 5. Offline device fails
    await assert.rejects(tool.execute({ nodeId: 'offline-child', path: existingRemote, mode: 'existing' }, context), /offline/)

    // 6. Explicit main nodeId registers locally even from a remote session
    const mainDir = join(temporary, 'main-dir')
    const rMain = JSON.parse(await tool.execute({ nodeId: 'main-1', path: mainDir, mode: 'create_empty' }, remoteContext))
    assert.equal(rMain.registered, true)
    assert.equal(rMain.created, true)
    assert.equal(folders.get(rMain.workspaceId)?.kind ?? 'local', 'local')
  } finally { await rm(temporary, { recursive: true, force: true }) }
})
