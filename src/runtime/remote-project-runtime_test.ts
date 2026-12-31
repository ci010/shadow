import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import type { Executor } from '../execution/executor.ts'
import { join } from 'node:path'
import test from 'node:test'
import { ProcessManager } from '../execution/processes/manager.ts'
import type { MainCluster } from '../cluster/main-cluster.ts'
import { ConfigSchema } from '../config/schema.ts'
import { ManagedChildWorkdirs } from '../execution/managed-child-workdirs.ts'
import { LocalExecutor } from '../execution/local-executor.ts'
import { createProjectRuntime } from './main/project-runtime.ts'
import { ProjectCatalog } from '../projects/catalog.ts'
import { ProjectConfigStore } from '../projects/config-store.ts'
import { createProjectScope } from '../projects/scope.ts'
import { folderFixture } from '../folders/test-fixtures.ts'
import { CopilotAuthenticatorV2 } from '../providers/copilot-v2.ts'

for (const localExecutor of [undefined, false]) test(`production project composition creates remote folders and sessions with opaque refs (localExecutor=${localExecutor})`, { timeout: 60000 }, async t => {
  const { root, workspace, folders } = await folderFixture(t)
  const home = join(workspace, 'org-home')
  await mkdir(home)
  await writeFile(join(folders, 'child.txt'), 'Child runtime fixture')
  const catalog = new ProjectCatalog(join(root, 'catalog'))
  await catalog.init()
  const project = catalog.get('default')!
  const bindings = [{ workdirId: 'folder', rootPath: folders }]
  const workdirs = new ManagedChildWorkdirs(join(root, 'child-managed'), 'child', bindings)
  await workdirs.init()
  const child = new LocalExecutor(new ProcessManager(), 'child', workdirs.operationHandlers, (request, signal) => workdirs.assertCanExecute(request, signal))
  const resources = () => workdirs.workdirs.map(resource => resource.workdirId === 'folder' ? { ...resource, displayName: 'Remote folder', displayPath: home } : resource)
  let loseNextIdentity = false
  const identityQueries: string[] = []
  const transport: Executor = {
    getStatus: child.getStatus.bind(child), cancel: child.cancel.bind(child),
    async *execute(request, signal) {
      if (request.operation === 'workdir.identity' && request.workdirId !== undefined) {
        identityQueries.push(request.workdirId)
        if (loseNextIdentity) {
          loseNextIdentity = false
          yield { version: 1, jobId: request.jobId, sequence: 0, timestamp: request.createdAt, type: 'failed',
            receipt: { version: 1, jobId: request.jobId, nodeId: request.nodeId, state: 'failed', finishedAt: request.createdAt,
              reason: { code: 'remote-node-unavailable', message: 'Synthetic identity disconnect', retryable: true } } }
          return
        }
      }
      yield* child.execute(request, signal)
    },
  }
  const cluster = {
    remoteExecutor: transport,
    observeInventory: () => () => {},
    workdirLookup: () => ({ node: 'online', workdir: { online: true } }),
    registry: { listWorkdirs: resources, nodeSupport: () => workdirs.support },
    getNodeInventory: () => ({ version: 1, nodes: [{ nodeId: 'child', role: 'child', displayName: 'Child',
      connection: 'connected', executionProtocol: 'compatible', supportsManagedSessions: true, workdirs: resources(), support: workdirs.support }] }),
  } as unknown as MainCluster
  const config = ConfigSchema.parse({ agent: { workspace: home, model: 'fixture@openai' },
    providers: { openai: { apiKey: 'fixture-not-used', baseUrl: 'http://127.0.0.1:1' } }, channels: {}, mcp: {} })
  const configStore = new ProjectConfigStore({ configPath: join(root, 'config', 'project.json'), home, getSharedConfig: () => config })
  const effective = await configStore.init(config)
  let scope = createProjectScope('default')
  const startRuntime = () => scope.run(() => createProjectRuntime(effective, {
    localExecutor, project, home, scope, catalog, configStore, mainCluster: cluster, copilotAuth: new CopilotAuthenticatorV2(),
    authorize: () => true,
  }))
  let runtime = await startRuntime()
  try {
    await runtime.ready
    const request = (path: string, body?: unknown) => runtime.app.request(path, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    assert.deepEqual(await (await request('/api/folders')).json(), { folders: [] })
    const body = { nodeId: 'child', workdirId: 'folder', requestId: randomUUID() }
    const created = await request('/api/sessions/remote', body)
    assert.equal(created.status, 201, await created.clone().text())
    const session = await created.json()
    assert(session.folderId)
    const folders = await (await request('/api/folders')).json()
    assert.equal(folders.folders[0].kind, 'remote')
    assert.equal(folders.folders[0].id, session.folderId)
    assert.equal((await (await request(`/api/folders/${session.folderId}/files`)).json()).entries[0].name, 'child.txt')
    const graph = await (await request('/api/sessions/graph')).json()
    assert.equal(graph.sessions[0].folderId, session.folderId)
    assert.equal(graph.sessions[0].projectId, 'default')
    const files = await request(`/api/sessions/${encodeURIComponent(session.sessionId)}/preview?path=child.txt`)
    assert.equal(files.status, 200)
    assert.equal((await files.json()).content, 'Child runtime fixture')
    for (const suffix of ['preview?path=child.txt', 'files', 'files/search?query=child', 'git/status']) {
      loseNextIdentity = true
      const failedIdentity = await request(`/api/sessions/${encodeURIComponent(session.sessionId)}/${suffix}`)
      assert.equal(failedIdentity.status, 503)
      assert.equal((await failedIdentity.json()).error, 'remote_workdir_identity_unavailable')
    }
    const healthyRetry = await request(`/api/sessions/${encodeURIComponent(session.sessionId)}/preview?path=child.txt`)
    assert.equal(healthyRetry.status, 200)
    // The ownership transfer below must still succeed: read-only lost queries
    // have no process/journal lifecycle and must not persist an orphan pending.
    const retry = await (await request('/api/sessions/remote', body)).json()
    assert.equal(retry.sessionId, session.sessionId)
    const second = await request(`/api/folders/${session.folderId}/sessions`, {})
    assert.equal(second.status, 200, await second.clone().text())
    const secondId = (await second.json()).sessionId
    assert.equal((await request(`/api/sessions/${encodeURIComponent(secondId)}/files`)).status, 200)
    const reopenedBody = { requestId: randomUUID() }
    const reopened = await Promise.all([request(`/api/folders/${session.folderId}/sessions`, reopenedBody),
      request(`/api/folders/${session.folderId}/sessions`, reopenedBody)])
    assert(reopened.every(result => result.status === 200), JSON.stringify(await Promise.all(reopened.map(result => result.clone().json()))))
    const reopenedIds = await Promise.all(reopened.map(result => result.json()))
    assert.equal(reopenedIds[0].sessionId, reopenedIds[1].sessionId)
    const reopenedRetry = await request(`/api/folders/${session.folderId}/sessions`, reopenedBody)
    assert.equal(reopenedRetry.status, 200, await reopenedRetry.clone().text())
    assert.equal((await reopenedRetry.json()).sessionId, reopenedIds[0].sessionId)
    assert.equal((await request(`/api/folders/${session.folderId}/sessions`, { requestId: 'bad' })).status, 400)
    const localFolder = join(root, 'local-folder')
    await mkdir(localFolder)
    const local = await (await request('/api/folders/register', { path: localFolder })).json()
    assert.equal((await request(`/api/folders/${local.folder.id}/sessions`, reopenedBody)).status, 409)
    assert.equal((await (await request('/api/sessions/graph')).json()).sessions.length, 3)
    const historyPath = `/api/sessions/${encodeURIComponent(session.sessionId)}`
    assert.equal((await request(historyPath)).status, 200)
    const other = await catalog.create('Other')
    const moved = await request(`/api/folders/${session.folderId}/move`, { targetProjectId: other.id })
    assert.equal(moved.status, 200, await moved.clone().text())
    const transferred = (await moved.json()).folder
    assert.notEqual(transferred.id, session.folderId)
    assert.equal((await request(`/api/sessions/${encodeURIComponent(session.sessionId)}/files`)).status, 409)
    assert.equal((await request('/api/sessions/remote', body)).status, 409)
    const revoked = await request(historyPath)
    assert.equal(revoked.status, 403)
    assert.deepEqual(await revoked.json(), { error: 'history_unavailable' })
    const returned = await catalog.changeFolderProject(other.id, transferred.id, 'default')
    assert(returned)
    assert.equal((await request(`/api/sessions/${encodeURIComponent(session.sessionId)}/preview?path=child.txt`)).status, 409)
    const freshResponse = await request(`/api/folders/${returned.id}/sessions`, {})
    assert.equal(freshResponse.status, 200, await freshResponse.clone().text())
    const fresh = await freshResponse.json()
    const freshFiles = await request(`/api/sessions/${encodeURIComponent(fresh.sessionId)}/preview?path=child.txt`)
    assert.equal(freshFiles.status, 200, await freshFiles.clone().text())
    assert.equal((await freshFiles.json()).content, 'Child runtime fixture')
    const topicRequest = {
      requestId: randomUUID(), topic: 'Remote session', focus: 'Registered remote folder only',
      folderId: returned.id,
    }
    const topicResponse = await request('/api/sessions', topicRequest)
    assert.equal(topicResponse.status, 200, await topicResponse.clone().text())
    const topic = await topicResponse.json()
    assert.equal(topic.folderId, returned.id)
    const topicFiles = await request(`/api/sessions/${encodeURIComponent(topic.sessionId)}/preview?path=child.txt`)
    assert.equal(topicFiles.status, 200, await topicFiles.clone().text())
    assert.equal((await topicFiles.json()).content, 'Child runtime fixture')
    assert.equal((await (await request('/api/sessions', topicRequest)).json()).sessionId, topic.sessionId)
    const topics = await (await request('/api/sessions/discover?query=Remote%20session')).json()
    assert.equal(topics.totalMatches, 1)
    assert.equal(topics.sessions[0].sessionId, topic.sessionId)
    const topicGraph = await (await request('/api/sessions/graph')).json()
    const topicState = topicGraph.sessions.find((state: { sessionId: string }) => state.sessionId === topic.sessionId)
    assert.equal(topicState.title, 'Remote session')
    assert.equal(topicState.parentSessionId, null)
    assert.equal(topicState.topic, topicRequest.topic)
    assert.equal(topicState.focus, topicRequest.focus)
    const localTopic = await request('/api/sessions', {
      topic: 'Local session', focus: 'Local folder', folderId: local.folder.id,
    })
    assert.equal(localTopic.status, 200, await localTopic.clone().text())
    assert.equal((await localTopic.json()).folderId, local.folder.id)
    const folderCount = catalog.folders().length
    const scratchBody = { nodeId: 'child', requestId: randomUUID() }
    const scratchResponse = await request('/api/sessions/remote', scratchBody)
    assert.equal(scratchResponse.status, 201, await scratchResponse.clone().text())
    const scratch = await scratchResponse.json()
    assert.equal(scratch.folderId, undefined)
    assert.equal(catalog.folders().length, folderCount)
    const allocated = workdirs.workdirs.find(resource => resource.workdirId === scratch.workdir.workdirId)!
    assert(allocated)
    assert(allocated.support.operations.includes('filesystem.read'))
    await writeFile(join(allocated.displayPath!, 'scratch.txt'), 'Independent Child session')
    const scratchPreview = await request(`/api/sessions/${encodeURIComponent(scratch.sessionId)}/preview?path=scratch.txt`)
    assert.equal(scratchPreview.status, 200, await scratchPreview.clone().text())
    assert.equal((await scratchPreview.json()).content, 'Independent Child session')
    const scratchGraph = await (await request('/api/sessions/graph')).json()
    const state = scratchGraph.sessions.find((item: { sessionId: string }) => item.sessionId === scratch.sessionId)
    assert.equal(state.projectId, 'default')
    assert.equal(state.folderId, undefined)
    assert.deepEqual(await (await request('/api/sessions/remote', scratchBody)).json(), scratch)
    await scope.run(() => runtime.shutdown())
    scope.close()
    scope = createProjectScope('default')
    runtime = await startRuntime()
    await runtime.ready
    const resumed = await request(`/api/sessions/${encodeURIComponent(scratch.sessionId)}/preview?path=scratch.txt`)
    assert.equal(resumed.status, 200, await resumed.clone().text())
    assert.equal((await resumed.json()).content, 'Independent Child session')
    assert.deepEqual(await (await request('/api/sessions/remote', scratchBody)).json(), scratch)
    assert.equal(catalog.folders().length, folderCount)
    assert(!catalog.folders().some(folder => folder.kind === 'remote' &&
      folder.workdir.workdirId === scratch.workdir.workdirId))
    const deleted = await runtime.app.request(`/api/sessions/${encodeURIComponent(scratch.sessionId)}`, { method: 'DELETE' })
    assert.equal(deleted.status, 200, await deleted.clone().text())
    assert.equal(await readFile(join(allocated.displayPath!, 'scratch.txt'), 'utf8'), 'Independent Child session')
    const pickedPath = join(root, 'picked-child-folder')
    await mkdir(pickedPath)
    const browsed = await request('/api/folders/picker/browse', { nodeId: 'child', path: pickedPath })
    assert.equal(browsed.status, 200, await browsed.clone().text())
    assert.equal((await browsed.json()).listing.path, pickedPath)
    const selected = await request('/api/folders/picker/select', { nodeId: 'child', path: pickedPath })
    assert.equal(selected.status, 200, await selected.clone().text())
    const picked = (await selected.json()).folder
    assert.equal(picked.kind, 'remote')
    assert.equal(picked.projectId, 'default')
    assert.equal(picked.workdir.nodeId, 'child')
    assert.ok(workdirs.workdirs.some(resource => resource.workdirId === picked.workdir.workdirId))
    await writeFile(join(pickedPath, 'stable.txt'), 'Independent target')
    const stableResponse = await request(`/api/folders/${picked.id}/sessions`, {})
    assert.equal(stableResponse.status, 200)
    const stable = await stableResponse.json()
    const missingOriginal = join(root, 'temporarily-missing-original')
    await rename(bindings[0].rootPath, missingOriginal)
    identityQueries.length = 0
    const independent = await request(`/api/sessions/${encodeURIComponent(stable.sessionId)}/preview?path=stable.txt`)
    assert.equal(independent.status, 200, await independent.clone().text())
    assert.equal((await independent.json()).content, 'Independent target')
    assert.deepEqual(identityQueries, [picked.workdir.workdirId])
    await rename(missingOriginal, bindings[0].rootPath)
    // An unavailable folder in another Project is not a dependency either.
    await catalog.changeFolderProject('default', picked.id, other.id)
    await rename(pickedPath, join(root, 'temporarily-missing-other-project'))
    identityQueries.length = 0
    const selectedOnly = await request(`/api/sessions/${encodeURIComponent(topic.sessionId)}/preview?path=child.txt`)
    assert.equal(selectedOnly.status, 200, await selectedOnly.clone().text())
    assert.deepEqual(identityQueries, ['folder'])

  } finally {
    await scope.run(() => runtime.shutdown())
    scope.close()
  }
})
