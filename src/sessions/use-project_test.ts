import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Bus } from '../bus/bus.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { FolderRegistry } from '../folders/registry.ts'
import { folderIdentifier, selectFolder } from '../folders/identifier.ts'
import { UseProjectTool } from '../tools/use-project.ts'
import { CapabilityFilesystem } from '../execution/capability-filesystem.ts'
import { LocalExecutor } from '../execution/local-executor.ts'
import type { FolderRecord } from '../folders/contracts.ts'
import { ExecTool } from '../tools/shell.ts'
import { CommandHandlerManager } from '../tools/shell-commands/command-handler.ts'
import { ProcessManager } from '../execution/processes/manager.ts'
import { defaultManagedShell } from '../execution/processes/shells.ts'
import type { BackgroundTaskManager } from '../agent/background-task.ts'
import { ReadTool } from '../tools/read.ts'
import { Tools, SessionTools } from '../tools/registry.ts'
import type { ExecutionContext } from '../tools/context.ts'
import type { ChatMessage, LLMProvider } from '../providers/provider.ts'
import { BaseSession } from './base-session.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'
import type { SessionState } from './session-store.ts'
import { isRuntimeContextEvent } from './runtime-context-event.ts'

class SwitchingSession extends BaseSession {
  input() { return this.appendMessages({ model: 'test', temperature: 0, contextWindow: 100000 }, { role: 'user', content: 'Actual user' }) }
  run(overrides: Partial<ExecutionContext> = {}) {
    const signal = new AbortController().signal
    const ctx: ExecutionContext = { projectId: 'test-project', sessionId: this.id, physicalSessionId: this.physicalSessionId,
      channel: 'web', chatId: 'test', senderId: 'owner', messageId: 'test', tools: this.tools, signal, ...overrides }
    return this.runLlmLoop(ctx, { model: 'test', temperature: 0, contextWindow: 100000 }, signal)
  }
}

test('human-readable selectors are stable across ordering and growth, with collision rejection and full ID fallback', () => {
  const a = { id: '12345678-1234-4123-8123-123456789abc', name: 'App' }
  const b = { id: '87654321-1234-4123-8123-123456789abd', name: 'Docs' }
  assert.equal(folderIdentifier(a.id, a.name), 'app-12345678')
  assert.equal(selectFolder([b, a], 'app'), a)
  const duplicate = { ...b, name: 'App' }
  assert.throws(() => selectFolder([a, duplicate], 'app'), /ambiguous/)
  assert.equal(selectFolder([duplicate, a], folderIdentifier(a.id, a.name)), a)
  const colliding = { ...a, id: '12345678-0000-4000-8000-000000000000' }
  assert.throws(() => selectFolder([a, colliding], 'app-12345678'), /ambiguous/)
  assert.equal(selectFolder([a, colliding], a.id), a)
  assert.equal(selectFolder([b, a], folderIdentifier(a.id)), a)
  assert.equal(selectFolder([a, b], a.id), a)
  assert.notEqual(folderIdentifier(a.id), folderIdentifier(b.id))
  assert.throws(() => selectFolder([a], '$alias/path'), /Unknown/)
  assert.throws(() => selectFolder([a, a], a.id), /ambiguous/)
})

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: sole switch commits folder/cwd, relative reads, events and restored state together`, async () => {
    await withTempWorkspace(async home => {
      const folders = new FolderRegistry(home)
      await folders.init()
      for (const name of ['a', 'b']) {
        await mkdir(join(home, name))
        await writeFile(join(home, name, 'value.txt'), name)
        await writeFile(join(home, name, 'AGENTS.md'), `Instructions ${name}`)
      }
      const a = await folders.register(join(home, 'a')), b = await folders.register(join(home, 'b'))
      const store = new Store(join(home, 'sessions')); await store.init()
      let closed = false
      const state: SessionState = { projectId: 'test-project', sessionId: 'web:switch', segmentIndex: 0, physicalIdVersion: 2, mode: 'session' }
      await store.saveState(state.sessionId, state)
      const bus = new Bus(), changes: string[] = []
      bus.on('session.changed', e => { changes.push(e.sessionId) })
      const base = new Tools(home)
      base.register(new UseProjectTool({ projectId: 'test-project', folders }))
      const read = new ReadTool(home), soleCalls = new Map<string, boolean | undefined>()
      const readExecute = read.execute.bind(read)
      read.execute = (args, context) => { soleCalls.set(context.toolCallId!, context.soleDirectToolCall); return readExecute(args, context) }
      base.register(read)
      base.register(new ExecTool(home, 10000, new CommandHandlerManager(), new ProcessManager(), defaultManagedShell(), {} as BackgroundTaskManager))
      const tools = new SessionTools(base, home)
      const requests: ChatMessage[][] = []
      const calls = [
        [{ id: 'a', name: 'workspace_use', arguments: { folder: folderIdentifier(a.id) } }],
        [{ id: 'read-a', name: 'read', arguments: { path: 'value.txt' } }],
        [{ id: 'bad', name: 'workspace_use', arguments: { folder: 'missing' } }],
        [{ id: 'parallel', name: 'workspace_use', arguments: { folder: b.id } }, { id: 'parallel-read', name: 'read', arguments: { path: 'value.txt' } }],
        [{ id: 'b', name: 'workspace_use', arguments: { folder: b.id } }],
        [{ id: 'read-b', name: 'read', arguments: { path: 'value.txt' } }],
        [{ id: 'exec-b', name: 'exec', arguments: { script: `"${process.execPath}" -e "console.log(process.cwd());console.log(require('fs').readFileSync('value.txt','utf8'))"`, timeout_ms: 10000 } }],
      ]
      const provider: LLMProvider = { name: 'test', listModels: () => [], chat: async messages => {
        if ([3, 4].includes(requests.length)) assert.equal(state.folderId, a.id, 'failed and parallel switches preserve selection')
        requests.push(structuredClone(messages))
        assert.equal(messages[0]?.content, 'Unchanged system policy')
        return { content: '', toolCalls: calls[requests.length - 1] ?? [] }
      } }
      try {
        const session = new SwitchingSession(home, state.sessionId, state, [{ role: 'system', content: 'Unchanged system policy' }], provider, tools, bus, store, ref => folders.lookupWorkdir(ref) ?? { node: 'missing' })
        await session.input()
        assert(isRuntimeContextEvent(session.history[1]!))
        assert.equal(session.history[2]?.content, 'Actual user')
        await session.input()
        assert.equal(session.history.filter(isRuntimeContextEvent).length, 1, 'Repeated input deduplicates initial snapshot')
        await session.run()
        const result = (id: string) => session.history.find(m => m.tool_call_id === id)?.content as string
        assert.match(result('a'), /Working context committed/)
        assert.doesNotMatch(result('a'), /Instructions a/)
        assert(JSON.stringify(session.history).includes('Instructions a'))
        assert.doesNotMatch(result('a'), /Project instructions|Discoverable skills|available_skills|Unchanged system policy/)
        assert.match(state.workingContext!, /## Execution Environment/)
        assert.match(state.workingContext!, /Instructions b/)
        assert.equal(result('read-a'), 'a')
        assert.equal(soleCalls.get('read-a'), true, 'host stamps a sole top-level call')
        assert.equal(soleCalls.get('parallel-read'), false, 'parallel batch cannot claim sole-call authority')
        assert.match(result('bad'), /Unknown/)
        assert.match(result('parallel'), /sole direct top-level/)
        assert.match(result('parallel-read'), /a/)
        assert.equal(result('read-b'), 'b')
        assert(result('exec-b').includes(b.path))
        assert.equal(state.folderId, b.id)
        assert.deepEqual(changes, [state.sessionId, state.sessionId])
        assert.equal(session.history.filter(isRuntimeContextEvent).length, 3)
        for (const id of ['a', 'b']) {
          const index = session.history.findIndex(m => m.tool_call_id === id)
          assert(isRuntimeContextEvent(session.history[index + 1]!))
        }
        const restored = await store.getState(state.sessionId)
        assert.equal(restored?.folderId, b.id)
        assert.equal(restored?.workdir?.workdirId, `local-project-v1:${b.id}`)
        assert.equal(restored?.workingContext, state.workingContext)
        assert.equal((await store.listSessions())[0]?.folderId, b.id, 'UI list uses committed folder')
        // A failed commit must leave the live state and emitted selector unchanged.
        const previous = structuredClone(state)
        const original = store.saveState.bind(store)
        store.saveState = async () => { throw new Error('synthetic save failure') }
        calls.push([], [{ id: 'failed-save', name: 'workspace_use', arguments: { folder: a.id } }])
        await session.run()
        assert.match(result('failed-save'), /synthetic save failure/)
        assert.deepEqual({ ...state, lastActivityAt: undefined }, { ...previous, lastActivityAt: undefined })
        assert.deepEqual(changes, [state.sessionId, state.sessionId])
        store.saveState = original
        store.close?.(); closed = true
        const reopened = new Store(join(home, 'sessions')); await reopened.init()
        try {
          const recovered = await reopened.getState(state.sessionId)
          assert.equal(recovered?.workingContext, state.workingContext)
          const replay = new SwitchingSession(home, state.sessionId, recovered!, [{ role: 'system', content: 'Unchanged system policy' }],
            { name: 'recovery', listModels: () => [], chat: async messages => {
              assert.equal(messages.filter(isRuntimeContextEvent).length, 1, 'commit is replayable even without its original context event')
              assert(JSON.stringify(messages).includes('Instructions b'))
              return { content: 'Recovered', toolCalls: [] }
            } }, tools, bus, reopened, ref => folders.lookupWorkdir(ref) ?? { node: 'missing' })
          await replay.run()
        } finally { reopened.close?.() }
      } finally { if (!closed) store.close?.(); bus.stopAll() }
    })
  })
}

test('remote without an authorized reader and nested switch fail before committing', async () => {
  const context = { projectId: 'p', toolCallName: 'workspace_use', signal: new AbortController().signal,
    switchProjectFolder: async () => { throw new Error('must not commit') } } as unknown as ExecutionContext
  const remote = { path: 'C:\\DO-NOT-READ', identity: { version: 1 as const, rootId: 'a'.repeat(64), ancestorIds: [] }, id: 'remote', kind: 'remote' as const, name: 'remote', createdAt: '', projectId: 'p',
    workdir: { version: 2 as const, nodeId: 'child', workdirId: 'repo', displayPathSnapshot: 'C:\\DO-NOT-READ' } }
  const tool = new UseProjectTool({ projectId: 'p', folders: { list: () => [remote], requireAvailable: async () => remote, requireExecutionAvailable: async () => remote, acquireAccess: () => () => {} } })
  await assert.rejects(tool.execute({ folder: 'remote' }, context), /Remote workspace instruction reads are unavailable/)
  await assert.rejects(tool.execute({ folder: 'remote' }, { ...context, scriptInvocation: true }), /sole direct/)
  await assert.rejects(tool.execute({ folder: 'remote' }, { ...context, projectId: 'foreign' }), /mismatch/)
})


test('unavailable folder and unreadable root instructions never reach the commit boundary', async () => {
  await withTempWorkspace(async home => {
    const folders = new FolderRegistry(home); await folders.init()
    await mkdir(join(home, 'repo'))
    const folder = await folders.register(join(home, 'repo'))
    const tool = new UseProjectTool({ projectId: 'p', folders })
    let commits = 0
    const ctx = { projectId: 'p', toolCallName: 'workspace_use', signal: new AbortController().signal,
      switchProjectFolder: async () => { commits++; return 'committed' } } as unknown as ExecutionContext
    await mkdir(join(home, 'repo', 'AGENTS.md'))
    await assert.rejects(tool.execute({ folder: folder.id }, ctx))
    assert.equal(commits, 0)
    const { rm } = await import('node:fs/promises')
    await rm(join(home, 'repo'), { recursive: true })
    await assert.rejects(tool.execute({ folder: folder.id }, ctx), /unavailable/)
    assert.equal(commits, 0)
  })
})

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: none/local/remote switches persist opaque targets and remote instructions`, async () => {
    await withTempWorkspace(async home => {
      const folders = new FolderRegistry(home); await folders.init()
      await mkdir(join(home, 'local'))
      await writeFile(join(home, 'local', 'AGENTS.md'), 'Local policy')
      const local = await folders.register(join(home, 'local'))
      const remotes: FolderRecord[] = []
      for (const name of ['remote-a', 'remote-b']) {
        await mkdir(join(home, name))
        await writeFile(join(home, name, 'AGENTS.md'), `Policy ${name}`)
        remotes.push({ id: name, name, path: `Z:\\OPAQUE\\${name}`, kind: 'remote', createdAt: '', projectId: 'test-project',
          identity: { version: 1, rootId: 'a'.repeat(64), ancestorIds: [] },
          workdir: { version: 2, nodeId: 'child', workdirId: name } })
      }
      const all = [local, ...remotes]
      const executor = new LocalExecutor(new ProcessManager(), 'child', [new CapabilityFilesystem(
        remotes.map(folder => ({ workdirId: folder.id, rootPath: join(home, folder.id) })))], () => {})
      const base = new Tools(home)
      let cleared = 0
      base.register(new UseProjectTool({ projectId: 'test-project', folders: {
        list: () => all, acquireAccess: () => () => {},
        requireAvailable: async id => { const folder = all.find(f => f.id === id); assert(folder); return folder },
        requireExecutionAvailable: async id => { const folder = all.find(f => f.id === id); assert(folder); return folder },
      }, switched: () => { cleared++ } }))
      const tools = new SessionTools(base, home)
      const state: SessionState = { projectId: 'test-project', sessionId: 'web:remote-switch', segmentIndex: 0, physicalIdVersion: 2, mode: 'session' }
      const store = new Store(join(home, 'sessions')); await store.init()
      await store.saveState(state.sessionId, state)
      const bus = new Bus()
      const targets = ['remote-a', local.id, 'remote-a', 'remote-b', local.id]
      let step = 0
      const provider: LLMProvider = { name: 'test', listModels: () => [], chat: async () => {
        if (step) {
          const saved = await store.getState(state.sessionId)
          assert.equal(saved?.folderId, targets[step - 1])
          assert.equal(saved?.workingContext, state.workingContext)
          if (targets[step - 1]?.startsWith('remote-')) {
            assert.equal(saved?.workdir?.nodeId, 'child')
            assert.equal(saved?.workdir?.workdirId, targets[step - 1])
          }
        }
        return { content: '', toolCalls: step < targets.length
          ? [{ id: `switch-${step}`, name: 'workspace_use', arguments: { workspace: targets[step++] } }] : [] }
      } }
      const session = new SwitchingSession(home, state.sessionId, state, [], provider, tools, bus, store,
        ref => ref.nodeId === 'child' ? { node: 'online', workdir: { online: true } } : folders.lookupWorkdir(ref) ?? { node: 'missing' }, executor)
      try {
        await session.run({ resolveToolTarget: async (id, operation) => {
          assert.equal(operation, 'filesystem.read')
          const folder = all.find(f => f.id === id); assert(folder?.kind === 'remote')
          return { remoteWorkdir: { ...folder.workdir, executor }, fileChangeTarget: { ...folder.workdir, folderId: id } }
        } })
        assert.equal(cleared, targets.length, JSON.stringify(session.history.filter(m => m.role === 'tool')))
        assert.equal(state.folderId, local.id)
        assert.match(state.workingContext!, /Local policy/)
        assert.equal((await store.getState(state.sessionId))?.workingContext, state.workingContext)
        const snapshots = session.history.filter(isRuntimeContextEvent).map(m => JSON.stringify(m))
        assert(snapshots.some(s => s.includes('Policy remote-a')))
        assert(snapshots.some(s => s.includes('Policy remote-b')))
        assert(snapshots.filter(s => s.includes('Policy remote-')).every(s => !s.includes('Default cwd:')), 'remote display paths are never used as a Main cwd')
        for (let i = 0; i < targets.length; i++) assert.match(String(session.history.find(m => m.tool_call_id === `switch-${i}`)?.content), /Working context committed/)
      } finally { store.close?.(); bus.stopAll() }
    })
  })
}

test('remote preparation fails closed on denied, oversized, changed or aborted targets; missing AGENTS is allowed', async () => {
  await withTempWorkspace(async home => {
    const folder: FolderRecord = { id: 'remote', name: 'remote', path: 'Z:\\OPAQUE', kind: 'remote', createdAt: '', projectId: 'p',
      identity: { version: 1, rootId: 'a'.repeat(64), ancestorIds: [] }, workdir: { version: 2, nodeId: 'child', workdirId: 'repo' } }
    let mode = 'missing', commits = 0, checks = 0
    const controller = new AbortController()
    const executor = new LocalExecutor(new ProcessManager(), 'child', [new CapabilityFilesystem([{ workdirId: 'repo', rootPath: home }])], () => {
      if (mode === 'denied') throw new Error('Denied fixture')
    })
    const tool = new UseProjectTool({ projectId: 'p', folders: { list: () => [folder], acquireAccess: () => () => {},
      requireExecutionAvailable: async () => folder,
      requireAvailable: async () => { checks++; if (mode === 'changed' && checks > 1) return { ...folder, workdir: { ...folder.workdir, workdirId: 'other' } }; return folder },
    } })
    const ctx = { projectId: 'p', sessionId: 'web:fixture', toolCallName: 'workspace_use', signal: controller.signal,
      resolveToolTarget: async () => {
        if (mode === 'aborted') controller.abort()
        return { remoteWorkdir: { ...folder.workdir, executor }, fileChangeTarget: { ...folder.workdir } }
      }, switchProjectFolder: async () => { commits++; return 'committed' },
    } as unknown as ExecutionContext
    assert.equal(await tool.execute({ workspace: folder.id }, ctx), 'committed')
    assert.equal(commits, 1)
    mode = 'denied'; await assert.rejects(tool.execute({ workspace: folder.id }, ctx), /Denied fixture/)
    mode = 'oversized'; await writeFile(join(home, 'AGENTS.md'), 'x'.repeat(128001))
    await assert.rejects(tool.execute({ workspace: folder.id }, ctx), /size limit/)
    await writeFile(join(home, 'AGENTS.md'), 'Remote policy')
    mode = 'directory'; await rm(join(home, 'AGENTS.md')); await mkdir(join(home, 'AGENTS.md'))
    await assert.rejects(tool.execute({ workspace: folder.id }, ctx), /regular file/)
    await rm(join(home, 'AGENTS.md'), { recursive: true }); await writeFile(join(home, 'AGENTS.md'), 'Remote policy')
    mode = 'changed'; checks = 0
    await assert.rejects(tool.execute({ workspace: folder.id }, ctx), /target changed/)
    mode = 'aborted'; await assert.rejects(tool.execute({ workspace: folder.id }, ctx))
    assert.equal(commits, 1)
  })
})

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: legacy pending switch dispatches privately and preserves historical names`, async () => {
    await withTempWorkspace(async home => {
      const folders = new FolderRegistry(home); await folders.init()
      await mkdir(join(home, 'target'))
      const target = await folders.register(join(home, 'target'))
      const store = new Store(join(home, 'sessions')); await store.init()
      const bus = new Bus()
      try {
        const state: SessionState = { projectId: 'test-project', sessionId: 'web:legacy-switch', segmentIndex: 0, physicalIdVersion: 2, mode: 'session' }
        await store.saveState(state.sessionId, state)
        const base = new Tools(home)
        base.register(new UseProjectTool({ projectId: 'test-project', folders }))
        const tools = new SessionTools(base, home)
        assert.equal(tools.get('use_project'), undefined)
        assert.equal(tools.get('workspace_use')?.name, 'workspace_use')
        assert.deepEqual(tools.getDefinitions().map(tool => tool.function.name), ['workspace_use'])
        const history: ChatMessage[] = [
          { role: 'system', content: 'Policy' },
          { role: 'assistant', content: '', tool_calls: [{ id: 'legacy', type: 'function', function: { name: 'use_project', arguments: JSON.stringify({ folder: target.id }) } }] },
        ]
        const session = new SwitchingSession(home, state.sessionId, state, history,
          { name: 'recovery', listModels: () => [], chat: async () => ({ content: 'Recovered', toolCalls: [] }) },
          tools, bus, store, ref => folders.lookupWorkdir(ref) ?? { node: 'missing' })
        await store.appendMessages(session.physicalSessionId, history.map(message => ({ ...message, timestamp: new Date().toISOString() })))
        await session.run()
        assert.equal(state.folderId, target.id)
        assert.equal(session.history.find(m => m.tool_calls)?.tool_calls?.[0]?.function.name, 'use_project')
        const result = session.history.find(m => m.tool_call_id === 'legacy')!
        assert.equal(result.name, 'use_project')
        assert.match(result.content as string, /Working context committed/)
        const saved = await Array.fromAsync(store.readSessionLog(session.physicalSessionId))
        assert.match(JSON.stringify(saved), /"name":"use_project"/)
      } finally { store.close?.(); bus.stopAll() }
    })
  })
}

test('touchedFolderIds persists in both JsonlSessionStore and SqliteSessionStore', async () => {
  await withTempWorkspace(async home => {
    const jsonl = new JsonlSessionStore(join(home, 'jsonl'))
    await jsonl.init()
    const state: SessionState = {
      sessionId: 'web:touched-1',
      segmentIndex: 0,
      folderId: 'folder-a',
      touchedFolderIds: ['folder-b', 'folder-c'],
    }
    await jsonl.saveState(state.sessionId, state)
    const jsonlLoaded = await jsonl.getState(state.sessionId)
    assert.deepEqual(jsonlLoaded?.touchedFolderIds, ['folder-b', 'folder-c'])
    const jsonlList = await jsonl.listSessions()
    assert.deepEqual(jsonlList.find(s => s.sessionId === state.sessionId)?.touchedFolderIds, ['folder-b', 'folder-c'])

    const sqlite = new SqliteSessionStore(join(home, 'sqlite'))
    await sqlite.init()
    try {
      await sqlite.saveState(state.sessionId, state)
      const sqliteLoaded = await sqlite.getState(state.sessionId)
      assert.deepEqual(sqliteLoaded?.touchedFolderIds, ['folder-b', 'folder-c'])
      const sqliteList = await sqlite.listSessions()
      assert.deepEqual(sqliteList.find(s => s.sessionId === state.sessionId)?.touchedFolderIds, ['folder-b', 'folder-c'])
    } finally {
      sqlite.close()
    }
  })
})

test('workspace_use succeeds via sole invoke_tool call', async () => {
  await withTempWorkspace(async home => {
    const root = join(home, 'dyn-repo')
    await mkdir(root)
    const folders = new FolderRegistry(home)
    await folders.init()
    const folder = await folders.register(root)
    const tool = new UseProjectTool({ projectId: 'p', folders })
    let committedFolder = ''
    const receipt = await tool.execute({ workspace: folder.id }, {
      projectId: 'p',
      toolCallName: 'invoke_tool',
      soleDirectToolCall: true,
      signal: new AbortController().signal,
      switchProjectFolder: async (prepared: { folderId: string }) => {
        committedFolder = prepared.folderId
        return 'ok-via-invoke'
      },
    } as unknown as ExecutionContext)
    assert.equal(receipt, 'ok-via-invoke')
    assert.equal(committedFolder, folder.id)
  })
})

test('first-touch AGENTS.md hint appends once per session on cross-workspace local tool calls', async () => {
  const { localFolderWorkdirRef } = await import('./locality.ts')
  await withTempWorkspace(async home => {
    const dirA = join(home, 'ws-a')
    const dirB = join(home, 'ws-b')
    await mkdir(dirA)
    await mkdir(dirB)
    await writeFile(join(dirA, 'a.txt'), 'from-a')
    await writeFile(join(dirB, 'b.txt'), 'from-b')
    await writeFile(join(dirB, 'b2.txt'), 'from-b2')
    await writeFile(join(dirB, 'AGENTS.md'), 'Workspace B rules')
    const folders = new FolderRegistry(home)
    await folders.init()
    const a = await folders.register(dirA)
    const b = await folders.register(dirB)
    const store = new JsonlSessionStore(join(home, 'sessions'))
    await store.init()
    const bus = new Bus()
    try {
      const state: SessionState = {
        projectId: 'test-project',
        sessionId: 'web:hint',
        segmentIndex: 0,
        physicalIdVersion: 2,
        mode: 'session',
        folderId: a.id,
        workdir: localFolderWorkdirRef(a.id),
      }
      await store.saveState(state.sessionId, state)
      const base = new Tools(home)
      const useProject = new UseProjectTool({ projectId: 'test-project', folders })
      base.setFolderResolver(useProject)
      base.register(new ReadTool(home))
      const tools = new SessionTools(base, home)
      const touched: string[] = []
      const calls = [
        [{ id: 'r1', name: 'read', arguments: { path: 'b.txt', workspace: b.id } }],
        [{ id: 'r2', name: 'read', arguments: { path: 'b2.txt', workspace: b.id } }],
        [],
      ]
      let turn = 0
      const session = new SwitchingSession(
        home,
        state.sessionId,
        state,
        [{ role: 'system', content: 'Policy' }],
        { name: 'mock', listModels: () => [], chat: async () => ({ content: turn === 2 ? 'done' : '', toolCalls: calls[turn++] ?? [] }) },
        tools,
        bus,
        store,
        ref => folders.lookupWorkdir(ref) ?? { node: 'missing' },
      )
      session.onTouchedFolder = async folderId => { touched.push(folderId) }
      await (session as unknown as { processInput: (...args: unknown[]) => Promise<unknown> }).processInput(
        {
          kind: 'message',
          id: 'hint-msg',
          timestamp: new Date().toISOString(),
          policy: 'queue',
          source: { kind: 'user', sender: { channel: 'web', chatId: 'hint', senderId: 'u', senderName: 'User', content: 'Read b.txt twice' } },
          content: 'Read b.txt twice',
        },
        { model: 'mock', temperature: 0, contextWindow: 100000 },
        new AbortController().signal,
      )
      const r1 = session.history.find(m => m.tool_call_id === 'r1')?.content as string
      const r2 = session.history.find(m => m.tool_call_id === 'r2')?.content as string
      assert.match(r1, /from-b/)
      assert.match(r1, /AGENTS\.md available — read it before making workspace-specific changes/)
      assert.match(r2, /from-b2/)
      assert.doesNotMatch(r2, /AGENTS\.md available/)
      assert.deepEqual(touched, [b.id, b.id])
    } finally {
      bus.stopAll()
    }
  })
})

test('subagent(workspace) binds different same-project workspace while preserving workspaceRoot and bubbles touchedFolderIds', async () => {
  const { SessionManager } = await import('./session-manager.ts')
  const { SubagentTool } = await import('../tools/subagent.ts')
  const { AgentTypesManager } = await import('../agent/types/manager.ts')
  const { localFolderWorkdirRef } = await import('./locality.ts')
  await withTempWorkspace(async home => {
    const dirA = join(home, 'proj-a')
    const dirB = join(home, 'proj-b')
    await mkdir(dirA)
    await mkdir(dirB)
    const folders = new FolderRegistry(home)
    await folders.init()
    const a = await folders.register(dirA)
    const b = await folders.register(dirB)
    const store = new JsonlSessionStore(join(home, 'sessions'))
    await store.init()
    const bus = new Bus()
    const changed: string[] = []
    bus.on('session.changed', (e: { sessionId: string }) => { changed.push(e.sessionId) })
    const agentTypes = new AgentTypesManager(home)
    await agentTypes.load()
    const baseTools = new Tools(home)
    const useProject = new UseProjectTool({ projectId: 'p1', folders })
    baseTools.setFolderResolver(useProject)
    const manager = new SessionManager({
      workspace: home,
      projectId: 'p1',
      provider: { name: 'mock', listModels: () => [], chat: async () => ({ content: 'ok', toolCalls: [] }) },
      tools: baseTools,
      bus,
      store,
      agentTypes,
      handoffManager: {} as never,
      identity: {} as never,
      context: { buildSystemPrompt: async () => 'System' } as never,
      backgroundTasks: { listTasks: () => [] } as never,
      events: {} as never,
      ownsFolder: id => id === a.id || id === b.id,
      ownsWorkdir: () => true,
      workdirLookup: ref => folders.lookupWorkdir(ref) ?? { node: 'missing' },
    })
    // Stub startChild so we test binding + bubbling deterministically without spawning a background LLM loop
    manager.startChild = async () => ({ status: 'admitted' } as never)
    try {
      await manager.buildSession('web:root', undefined, {
        folderId: a.id,
        workdir: localFolderWorkdirRef(a.id),
      })
      const subagentTool = new SubagentTool(bus, manager, agentTypes, {} as never)
      const tools = new SessionTools(baseTools, home)
      const res = await subagentTool.execute(
        { title: 'Inspect B', task: 'Check repo B', workspace: b.id },
        {
          projectId: 'p1',
          sessionId: 'web:root',
          physicalSessionId: 'web:root',
          channel: 'web',
          chatId: 'root',
          tools,
          signal: new AbortController().signal,
          toolCallName: 'subagent',
        } as unknown as ExecutionContext,
      )
      const parsed = JSON.parse(res) as { sessionId: string }
      const childState = manager.getSessionState(parsed.sessionId)
      assert.equal(childState?.folderId, b.id)
      assert.equal(childState?.workspaceRoot, 'web:root')
      const rootState = manager.getSessionState('web:root')
      assert.deepEqual(rootState?.touchedFolderIds, [b.id])
      assert.ok(changed.includes('web:root'))

      // Deduplication + foreign folder rejection
      const beforeCount = changed.filter(id => id === 'web:root').length
      await manager.recordTouchedFolder('web:root', b.id)
      await manager.recordTouchedFolder('web:root', 'foreign-folder')
      assert.deepEqual(manager.getSessionState('web:root')?.touchedFolderIds, [b.id])
      assert.equal(changed.filter(id => id === 'web:root').length, beforeCount)
    } finally {
      bus.stopAll()
    }
  })
})
