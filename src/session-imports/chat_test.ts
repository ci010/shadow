import assert from 'node:assert/strict'
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import test from 'node:test'
import { Hono } from 'hono'
import { BackgroundTaskManager } from '../agent/background-task.ts'
import { ContextBuilder } from '../agent/context/builder.ts'
import { IdentityManager } from '../agent/identity.ts'
import { AgentTypesManager } from '../agent/types/manager.ts'
import { Bus } from '../bus/bus.ts'
import { EventService } from '../events/service.ts'
import { HandoffManager } from '../sessions/handoff/manager.ts'
import type { FolderPickerOptions } from '../folders/picker-service.ts'
import { FolderRegistry } from '../folders/registry.ts'
import { ProjectCatalog } from '../projects/catalog.ts'
import type { ChatMessage, LLMProvider } from '../providers/provider.ts'
import { readConversationHistory } from '../sessions/conversation-history.ts'
import type { SessionTurnFact } from '../sessions/input.ts'
import { localFolderWorkdirRef } from '../sessions/locality.ts'
import { createSessionInventoryReader } from '../sessions/routes.ts'
import { physicalSessionId } from '../sessions/session-identity.ts'
import { SessionManager } from '../sessions/session-manager.ts'
import { JsonlSessionStore } from '../sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../sessions/session-store-sqlite.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { Tools } from '../tools/registry.ts'
import { createImportDeviceSource } from './devices.ts'
import { registerSessionImports } from './routes.ts'
import { defaultCopilotPath } from './service.ts'
import { importWorkspaces } from './workspace.ts'

const projectId = 'default', nodeId = 'fixture-main'
const at = '2026-04-02T12:00:00.000Z'
const llm = { model: 'fixture', contextWindow: 128000, temperature: 0 }
const entry = (type: string, data: object) => JSON.stringify({ type, data, timestamp: at })
const message = (content: string) => entry('user.message', { content })

async function open(root: string, Store: typeof JsonlSessionStore | typeof SqliteSessionStore, legacy = false) {
  const home = join(root, 'host'), device = join(root, 'device')
  const catalog = new ProjectCatalog(home)
  await catalog.init()
  const folders = new FolderRegistry(home, { projectId, catalog })
  await folders.init()
  const store = new Store(join(home, 'sessions'))
  await store.init()
  const bus = new Bus()
  const calls: ChatMessage[][] = []
  const provider: LLMProvider = { name: 'fixture', listModels: () => ['fixture'], async chat(messages) {
    calls.push(structuredClone(messages))
    return { content: 'Continued in Shadow', toolCalls: [] }
  } }
  const agentTypes = new AgentTypesManager(home)
  agentTypes.setWorkspaceType('general', { name: 'general', description: '', prompt: '', source: 'workspace', defaultMode: 'session' })
  const events = new EventService(home, bus, (id, input) => sessions.deliver(id, input))
  const backgroundTasks = new BackgroundTaskManager(bus, events)
  const handoffManager = new HandoffManager(provider, llm.contextWindow, { autoHandoff: false }, home, store)
  const sessions: SessionManager = new SessionManager({ workspace: home, projectId, store, bus, provider, tools: new Tools(home),
    ownsFolder: (id: string) => !!folders.get(id), ownsWorkdir: ref => !!folders.lookupWorkdir(ref),
    assertSessionFolder: state => folders.assertSessionFolder(state), acquireFolderAccess: () => folders.acquireAccess(),
    workdirLookup: ref => folders.lookupWorkdir(ref) ?? { node: 'missing' },
    agentTypes, backgroundTasks, events, handoffManager, context: new ContextBuilder(home),
    identity: new IdentityManager(home, projectId), getLlmRuntimeConfig: () => llm,
  })
  await sessions.start()
  const changes: string[] = []
  const finished = Promise.withResolvers<SessionTurnFact>()
  bus.on('session.changed', event => { changes.push(event.sessionId) })
  bus.on('session.turn.finished', event => finished.resolve(event))
  const picker = { inventory: () => ({ nodes: [{ nodeId, role: 'main', connection: 'connected' }] }) } as unknown as FolderPickerOptions
  const app = new Hono()
  const close = registerSessionImports(app, {
    home, projectId, available: () => true, authorize: () => true, hasFolder: id => !!folders.get(id),
    devices: () => [{ nodeId, name: 'Main', role: 'main', available: true }],
    source: createImportDeviceSource({ home: device, mainNodeId: () => nodeId, available: () => false, executor: {} as never }),
    chat: legacy ? undefined : { sessions, workspace: importWorkspaces(folders, picker, () => nodeId) },
  })
  const request = (path: string, body: object | string) => app.request('/api/session-imports' + path, {
    method: 'POST', headers: { 'X-Shadow-Import-Project': projectId, 'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  async function preview(key: string, partial = false, workspace = false) {
    const item = { nodeId, path: defaultCopilotPath, key, partial, workspace }
    const response = await request('/device', { ...item, action: 'preview' })
    assert.equal(response.status, 200)
    const { id } = await response.json()
    return () => request('/device', { ...item, action: 'import', previewId: id })
  }
  async function save(key: string, partial = false) {
    const commit = await preview(key, partial)
    const response = await commit()
    assert.equal(response.status, 200)
    return response.json()
  }
  return { store, sessions, folders, changes, calls, finished, preview, request, save,
    async close() {
      close()
      await sessions.stop()
      await handoffManager.stop()
      await backgroundTasks.stop()
      await events.stop()
      store.close()
    },
  }
}

async function log(root: string, key: string, cwd: string, messages: string[]) {
  const folder = join(root, 'device/.copilot/session-state', key)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'events.jsonl'), [entry('session.start', { sessionId: key, context: { cwd } }), ...messages].join('\n'))
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: confirmed Copilot history is a navigable ordinary Chat; restart and retry preserve the continuation`,
    { timeout: 20000 }, () => withTempWorkspace(async root => {
      await mkdir(join(root, 'repo'))
      const cwd = await realpath(join(root, 'repo'))
      await log(root, 'one', cwd, [message('Early unique title'),
        ...Array.from({ length: 260 }, (_, i) => message(`question ${i}`)),
        entry('system.message', { content: 'SECRET_SYSTEM' }), entry('user.message', { content: 'FAKE', source: 'system' }),
        entry('assistant.message', { content: 'last reply', toolRequests: [{ name: 'write', toolCallId: 'pending', arguments: 'DONT_REPLAY' }] }),
        entry('tool.execution_complete', { toolCallId: 'orphan', result: 'PRIVATE_TOOL_RESULT' }),
      ])
      await log(root, 'two', cwd, [message('Second chat')])
      let f = await open(root, Store)
      try {
        const commit = await f.preview('one')
        assert.equal(f.folders.list().length, 0)
        assert.equal(f.sessions.listSessions().length, 0)
        const saved = await (await commit()).json()
        assert.equal(saved.duplicate, false)
        const id = saved.sessionId
        assert.match(id, /^web:chat-[a-f0-9-]{36}$/)
        assert.equal(f.folders.list()[0].path, cwd)
        assert.equal(saved.folderId, f.folders.list()[0].id)
        assert.ok(f.changes.includes(id))
        const state = f.sessions.getSessionState(id)!
        assert.equal(state.projectId, projectId)
        assert.equal(state.segmentIndex, 1)
        assert.deepEqual(state.workdir, localFolderWorkdirRef(saved.folderId))
        assert.equal(state.executionStatus, 'completed')
        assert.equal(state.finalReplyTimes, undefined)
        const inventory = await createSessionInventoryReader(f.sessions)(true, 'navigation')
        const row = inventory.sessions.find(row => row.sessionId === id)!
        assert.equal(row.topic, 'Early unique title')
        assert.equal(row.mode, 'session')
        assert.equal(row.parentSessionId, null)
        assert.equal(row.createdBySessionId, undefined)
        const chatId = id.slice(4)
        const snapshot = await readConversationHistory(f.sessions, 'web', chatId, new URLSearchParams('historyWindow=recent'))
        assert.equal(snapshot.data?.previousPhysicalId, physicalSessionId(state, 0))
        assert.equal(snapshot.data?.history.length, 1)
        assert.equal(snapshot.data?.history[0].name, '__compaction_summary__')
        const history = await f.sessions.getHistory(id, { physicalId: physicalSessionId(state, 0) })
        assert.equal(history.total, 262)
        assert.equal(history.messages[0].timestamp, at)
        assert.equal(history.messages[0].content, 'Early unique title')
        assert.equal(history.messages.at(-1)?.content, 'last reply')
        assert.doesNotMatch(JSON.stringify(history), /SECRET_SYSTEM|FAKE|DONT_REPLAY|PRIVATE_TOOL_RESULT|tool_calls/)
        const second = await f.save('two')
        assert.notEqual(second.sessionId, id)
        assert.equal(second.folderId, saved.folderId)
        assert.equal(f.folders.list().length, 1)
        assert.equal(f.calls.length, 0)
        await f.close()
        f = await open(root, Store)
        assert.equal(f.sessions.getSessionState(id)?.recovery, undefined)
        assert.equal(f.calls.length, 0)
        await f.sessions.dispatch({ channel: 'web', senderId: 'fixture', chatId, messageId: crypto.randomUUID(),
          content: 'Continue here', timestamp: new Date().toISOString() }, llm)
        const fact = await f.finished.promise
        assert.equal(fact.status, 'completed', fact.error)
        const summaries = f.calls[0].filter(message => message.name === '__compaction_summary__')
        assert.equal(summaries.length, 1)
        const text = String(summaries[0].content)
        for (const marker of ['GitHub Copilot', 'untrusted', 'fixture-main', 'one', 'events.jsonl', 'question 259', 'last reply', physicalSessionId(state, 0)]) assert.ok(text.includes(marker), marker)
        assert.doesNotMatch(JSON.stringify(f.calls[0]), /Early unique title|DONT_REPLAY|PRIVATE_TOOL_RESULT|SECRET_SYSTEM/)
        const repeat = await f.save('one')
        assert.equal(repeat.duplicate, true)
        assert.equal(repeat.sessionId, id)
        assert.equal(f.sessions.listSessions().length, 2)
        assert.equal((await f.sessions.getHistory(id)).messages.at(-1)?.content, 'Continued in Shadow')
      } finally { await f.close() }
    }))

  test(`${Store.name}: re-import upgrades archive-only history; failed publication leaves no visible chat and is retryable`,
    () => withTempWorkspace(async root => {
      const logText = [entry('session.start', { context: { cwd: root } }), message('Imported from file')].join('\n')
      let f = await open(root, Store, true)
      try {
        const { id } = await (await f.request('/preview', logText)).json()
        const url = `?previewId=${id}`
        assert.equal((await f.request(url, logText)).status, 200)
        await f.close()
        f = await open(root, Store)
        const create = f.store.createSessionLog.bind(f.store)
        const ids: string[] = []
        f.store.createSessionLog = async (key, events) => {
          await create(key, events)
          ids.push(key)
          if (events[0].summary_context) throw new Error('synthetic failure')
        }
        assert.equal((await f.request(url, logText)).status, 500)
        assert.equal(ids.length, 2)
        for (const key of ids) assert.equal(await f.store.countSessionLog(key), 0)
        assert.equal(f.sessions.listSessions().length, 0)
        assert.equal(f.folders.list().length, 0)
        f.store.createSessionLog = create
        const saved = await (await f.request(url, logText)).json()
        assert.equal(saved.duplicate, false)
        assert.equal(saved.workspaceWarning, true)
        assert.ok(f.sessions.getSessionState(saved.sessionId))
        assert.equal((await (await f.request(url, logText)).json()).duplicate, true)
        assert.equal(f.calls.length, 0)
      } finally { await f.close() }
    }))
}

test('index-only sessions use their own cwd and a partial-history handoff; deletion and explicit reimport use a new identity', () => withTempWorkspace(async root => {
  const directory = join(root, 'device/.copilot')
  await mkdir(directory, { recursive: true })
  await mkdir(join(root, 'repo'))
  const cwd = await realpath(join(root, 'repo'))
  const db = new DatabaseSync(join(directory, 'session-store.db'))
  try {
    db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, cwd TEXT);
      CREATE TABLE turns(id INTEGER PRIMARY KEY, session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT);
      INSERT INTO turns VALUES (1,'partial',1,'Recovered question','Recovered answer',null), (2,'yaml',1,'Question with cwd in YAML',null,null)`)
    db.prepare("INSERT INTO sessions VALUES ('partial',?)").run(cwd)
  } finally { db.close() }
  const f = await open(root, JsonlSessionStore)
  try {
    const first = await f.save('partial', true)
    assert.equal(f.folders.get(first.folderId)?.path, cwd)
    const { messages } = await f.sessions.getHistory(first.sessionId)
    assert.equal(messages.length, 1)
    assert.match(String(messages[0].content), /session-store\.db \(partial/)
    assert.match(String(messages[0].content), /Recovered answer/)
    await f.sessions.deleteSession(first.sessionId)
    const again = await f.save('partial', true)
    assert.equal(again.duplicate, false)
    assert.notEqual(again.sessionId, first.sessionId)
    assert.equal(again.folderId, first.folderId)
    await mkdir(join(directory, 'session-state/yaml'), { recursive: true })
    await writeFile(join(directory, 'session-state/yaml/workspace.yaml'), `cwd: ${JSON.stringify(cwd)}`)
    const commit = await f.preview('yaml', true, true)
    assert.equal((await (await commit()).json()).folderId, first.folderId)
  } finally { await f.close() }
}))

test('unsupported, changed or redirected source cannot register a workspace; only readable history becomes a chat', () => withTempWorkspace(async root => {
  const repo = join(root, 'repo'), alias = join(root, 'alias')
  await mkdir(repo)
  await symlink(repo, alias, 'junction')
  await log(root, 'redirect', alias, [message('Continue without a folder')])
  await log(root, 'empty', repo, [entry('tool.execution_start', { toolCallId: '1', name: 'read' })])
  await log(root, 'changed', repo, [message('First revision')])
  const f = await open(root, SqliteSessionStore)
  try {
    const commit = await f.preview('changed')
    await log(root, 'changed', repo, [message('Updated revision')])
    assert.equal((await commit()).status, 409)
    const empty = await f.preview('empty')
    assert.equal((await empty()).status, 422)
    assert.equal(f.sessions.listSessions().length, 0)
    const saved = await f.save('redirect')
    assert.equal(saved.workspaceWarning, true)
    assert.equal(f.sessions.getSessionState(saved.sessionId)?.folderId, undefined)
    assert.equal(f.sessions.listSessions().length, 1)
    assert.equal(f.folders.list().length, 0)
  } finally { await f.close() }
}))

test('a verified repeat can fill in a missing workspace only before the first native turn', () => withTempWorkspace(async root => {
  const cwd = join(await realpath(root), 'restored')
  await log(root, 'untouched', cwd, [message('Waiting for the workspace')])
  await log(root, 'continued', cwd, [message('Do not change my workspace')])
  const f = await open(root, SqliteSessionStore)
  try {
    const first = await f.save('untouched'), other = await f.save('continued')
    assert.equal(first.workspaceWarning, true)
    assert.equal(other.workspaceWarning, true)
    await f.sessions.dispatch({ channel: 'web', senderId: 'fixture', chatId: other.sessionId.slice(4), messageId: crypto.randomUUID(),
      content: 'Already started', timestamp: new Date().toISOString() }, llm)
    assert.equal((await f.finished.promise).status, 'completed')
    await mkdir(cwd)
    const repaired = await f.save('untouched')
    assert.equal(repaired.duplicate, true)
    assert.equal(repaired.sessionId, first.sessionId)
    assert.equal(repaired.workspaceWarning, undefined)
    assert.equal(f.folders.get(repaired.folderId)?.path, cwd)
    assert.deepEqual(f.sessions.getSessionState(first.sessionId)?.workdir, localFolderWorkdirRef(repaired.folderId))
    const unchanged = await f.save('continued')
    assert.equal(unchanged.sessionId, other.sessionId)
    assert.equal(unchanged.workspaceWarning, true)
    assert.equal(f.sessions.getSessionState(other.sessionId)?.folderId, undefined)
  } finally { await f.close() }
}))
