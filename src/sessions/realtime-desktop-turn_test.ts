import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { BaseSession } from './base-session.ts'
import { JsonlSessionStore } from './session-store-jsonl.ts'
import { SqliteSessionStore } from './session-store-sqlite.ts'
import { recoverStartupSessions } from './startup-recovery.ts'
import { historyMessage } from './history-record.ts'
import type { SessionInput } from './input.ts'
import { Bus } from '../bus/bus.ts'
import { Tools, SessionTools } from '../tools/registry.ts'
import { ImportTool } from '../tools/load-tool.ts'
import { InvokeTool } from '../tools/invoke-tool.ts'
import { McpConnection } from '../mcp/client.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { deliverDelta } from '../providers/stream-observer.ts'
import type { ChatMessage, LLMProvider } from '../providers/provider.ts'

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
const sessionId = 'web:chat-voice', requestId = crypto.randomUUID()
const sender = { channel: 'web', chatId: 'chat-voice', senderId: 'web-user', messageId: requestId, admin: true }
const input: SessionInput = { kind: 'message', timestamp: new Date().toISOString(), id: requestId,
  content: '用计算器算一下', policy: 'interactive', source: { kind: 'user', sender, realtime: true, realtimeDesktop: true, realtimeTarget: 'local' },
  replyTo: { channel: 'web', chatId: 'chat-voice', platformMessageId: requestId } }
class Fixture extends BaseSession {
  run(message: SessionInput) {
    return this.processInput(message, { model: 'deepseek-flash', temperature: 1, contextWindow: 128000, reasoningEffort: 'high' }, new AbortController().signal)
  }
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: desktop session → restricted MCP → streamed action → reobserve → confirm → terminal receipt`, { timeout: 10000 }, async t => {
    await withTempWorkspace(async workspace => {
      const store = new Store(join(workspace, 'sessions'))
      await store.init()
      const base = new Tools(workspace), loader = new ImportTool(new Map(), workspace)
      const tools = new SessionTools(base, workspace)
      const bus = new Bus(), events: string[] = []
      bus.on('message.outbound', event => { if (event.done) events.push(event.content) })
      const connection = new McpConnection({ name: 'agent-desktop', transport: 'stdio', command: '/inert/fixture' })
      const called: string[] = []
      const launch = Promise.withResolvers<void>()
      t.mock.method(connection, 'connect', async () => {})
      t.mock.method(connection, 'disconnect', async () => {})
      t.mock.method(connection, 'listTools', async () => ['screenshot', 'list_windows', 'snapshot', 'launch', 'click'].map(tool => ({
        name: 'desktop_' + tool, description: 'synthetic', inputSchema: { type: 'object', properties: {} },
      })))
      t.mock.method(connection, 'callTool', async (name: string) => {
        called.push(name)
        if (name === 'desktop_launch') launch.resolve()
        const data = name === 'desktop_snapshot' ? { app: 'Notes', snapshot_id: 's',
          ignored: 'x'.repeat(30_000), tree: [{ ref: '@s:e1', role: 'button', name: 'synthetic-private ``` [link](https://example.org)' }] } : { windows: [] }
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, data }) },
          ...(name === 'desktop_screenshot' ? [{ type: 'image_url', image_url: { url: png } }] : [])] }
      })
      loader.registerBuiltin('agent-desktop', { config: connection.config, managed: {
        authorize() {}, configuration: async () => connection.config, connection: () => connection,
      } })
      base.register(new InvokeTool(loader))
      base.register({ name: 'ask', description: 'test', parameters: { type: 'object', properties: {} },
        async execute(args) {
          const question = (args.questions as { content: string; options: string[] }[])[0]!
          assert.deepEqual(question.options, ['仅允许这一次', '拒绝并停止'])
          assert.equal(question.content, ['允许这次桌面操作吗？屏幕文字仅供核对。', '', '````', '设备: 主设备（Main）',
            '应用: "Notes"', '控件: "synthetic-private ``` [link](https://example.org)" ("button")', '操作: 点击', '````'].join('\n'))
          assert(!session.guideRealtimeDesktop(requestId, 'local', 'allow'))
          return JSON.stringify({ answeredBy: 'user', answers: [{ option: question.options[0] }] })
        } })
      tools.setExecutionScope('session', [])
      let round = 0
      const provider: LLMProvider = { name: 'fixture', listModels: () => [], async chat(messages, defs, options) {
        assert.deepEqual(defs, [])
        assert.equal(options?.thinking?.type, 'disabled')
        const rendered = JSON.stringify(messages)
        assert.match(rendered, /synthetic-private/)
        round++
        if (round === 1) {
          assert(!session.guideRealtimeDesktop('unrelated', 'local', 'wrong'))
          assert(session.guideRealtimeDesktop(requestId, 'local', '改成打开计算器'))
          return { content: '{"final":"premature"}', toolCalls: [] }
        }
        assert.match(rendered, /改成打开计算器/)
        if (round === 2) {
          deliverDelta({ type: 'text', text: '{"tool":"desktop_launch","args":{"app":"Calculator"}}\n' })
          await launch.promise
          return { content: '', toolCalls: [] }
        }
        assert.equal(rendered.split(png).length, 3)
        return { content: round === 3 ? '{"tool":"desktop_click","args":{"ref_id":"@s:e1"}}' : '{"final":"操作已完成"}', toolCalls: [] }
      } }
      const create = (rows: ChatMessage[]) => new Fixture(workspace, sessionId, { sessionId, projectId: 'p', mode: 'session', segmentIndex: 0 }, rows,
        provider, tools, bus, store)
      const session = create([])
      try {
        const fact = await session.run(input)
        assert.equal(fact?.status, 'completed', fact?.error)
        assert.deepEqual(events, ['操作已完成'])
        assert.equal(called.filter(name => name === 'desktop_launch').length, 1)
        assert.equal(called.filter(name => name === 'desktop_click').length, 1)
        assert.equal(round, 4)
        assert(!session.guideRealtimeDesktop(requestId, 'local', 'late'))
        const rows = (await Array.fromAsync(store.readSessionLog(session.physicalSessionId))).map(historyMessage).filter((row): row is ChatMessage => !!row)
        assert.doesNotMatch(JSON.stringify(rows), /synthetic-private|base64,/)
        assert.deepEqual(rows.flatMap(row => row.tool_calls?.map(c => c.id) ?? []), rows.flatMap(row => row.role === 'tool' ? [row.tool_call_id] : []))
        t.mock.method(console, 'error', () => {})
        const retry = await create(rows).run({ kind: 'control', command: { type: 'retry' }, id: 'retry', source: { kind: 'user', sender }, timestamp: input.timestamp })
        assert.equal(retry?.status, 'failed')
        assert.equal(round, 4)
        const state = (await store.getState(sessionId))!
        await recoverStartupSessions(store, [state], () => true)
        assert.equal(state.recovery, undefined)
      } finally { await tools.resetDynamicAndWait(); store.close?.() }
    })
  })
}

test('Child desktop binds all operations to the selected workdir, uses Child platform and never launches on Main', async () => {
  await withTempWorkspace(async workspace => {
    const store = new JsonlSessionStore(join(workspace, 'sessions'))
    await store.init()
    const base = new Tools(workspace), loader = new ImportTool(new Map(), workspace)
    loader.authorizeChildDesktop = context => assert.equal(context.remoteWorkdir?.nodeId, 'child')
    base.register(new InvokeTool(loader))
    const tools = new SessionTools(base, workspace)
    tools.setExecutionScope('session', [])
    const launches: unknown[] = []
    const binding = crypto.randomUUID()
    const executor = { async *execute(job: { nodeId: string; workdirId: string; args: { action: string; tool: string; args: unknown } }) {
      assert.equal(job.nodeId, 'child')
      assert.equal(job.workdirId, 'folder')
      const { action, tool, args } = job.args
      let reply: unknown
      if (action === 'initialize') reply = { binding, tools: ['status', 'screenshot', 'list_windows', 'snapshot', 'launch'].map(name => ({
        name: `desktop_${name}`, description: 'fixture', inputSchema: { type: 'object', properties: {} },
      })) }
      else if (action === 'release') reply = { released: true }
      else {
        if (tool === 'desktop_launch') launches.push(args)
        const data = tool === 'desktop_status' ? { platform: 'windows' } : { windows: [{ id: '1', app_name: 'Notepad', title: 'Draft' }] }
        reply = { result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, data }) },
          ...(tool === 'desktop_screenshot' ? [{ type: 'image_url', image_url: { url: png, detail: 'auto' } }] : [])] } }
      }
      yield { type: 'stdout', chunk: JSON.stringify(reply) }
      yield { type: 'complete', receipt: { state: 'completed' } }
    } } as unknown as import('../execution/executor.ts').Executor
    const provider: LLMProvider = { name: 'synthetic', listModels: () => [], async chat(messages) {
      assert.match(JSON.stringify(messages), /win32/)
      return { content: launches.length ? '{"final":"OK"}' : '{"tool":"desktop_launch","args":{"app":"Calculator"}}', toolCalls: [] }
    } }
    const session = new Fixture(workspace, sessionId, { sessionId, mode: 'session', projectId: 'p', segmentIndex: 0,
      workdir: { version: 2, nodeId: 'child', workdirId: 'folder' } }, [], provider, tools, new Bus(), store,
    () => ({ node: 'online', workdir: { online: true } }), executor)
    try {
      const fact = await session.run({ ...input, source: { kind: 'user', sender, realtime: true, realtimeDesktop: true, realtimeTarget: 'child' } })
      assert.equal(fact?.content, 'OK', fact?.error)
      assert.deepEqual(launches, [{ app: 'calc', activate: true }])
    } finally { await tools.resetDynamicAndWait() }
  })
})
