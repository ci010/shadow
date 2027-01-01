import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import * as Vue from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import ts from 'typescript'
import * as fileReferenceDrag from './file-reference-drag.ts'
const { startFileReferenceDrag } = fileReferenceDrag
import { readonlyHistorySnapshot } from '../../src/sessions/history-snapshot.ts'
import { HISTORY_INITIAL_WINDOW_SIZE, recentHistoryWindow } from '../../src/shared/history-wire.ts'
import { createLiveRefresh } from './live-refresh.ts'
import { createLiveClient, type LiveObserver } from './live-client.ts'
import { sessionActivity } from './session-activity.ts'
import { parseDiagnosisHistory } from './session-diagnosis.ts'
import { createProjectLiveState } from './project-live-state.ts'
import type { LiveClient } from './live-client.ts'
import { createResponseContext, type ResponseContext } from '../../src/sessions/response-context.ts'
import { imageAttachmentReference } from './chat-attachments.ts'
import type { OtioDraftBridge } from './otio-draft.ts'

const settle = () => new Promise(resolve => setTimeout(resolve, 10))
// Flush Vue + fetch continuations without advancing mocked history timers.
const flush = () => new Promise<void>(resolve => setImmediate(resolve))
async function flushHistory(t: TestContext) {
  t.mock.timers.tick(50) // direct history debounce
  await flush()
  t.mock.timers.tick(0) // resource engine dispatch
  await flush()
}
const root = 'web:chat-parent'
const task = 'web:chat-mode-task'
const graph = () => ({ nodes: [], sessions: [
  { sessionId: root, mode: 'session' },
  { sessionId: task, mode: 'task', parentSessionId: root, parentToolCallId: 'spawn', executionStatus: 'waiting', waitingForCall: false },
] })

function fixture(t: TestContext, canWrite = false, socketSnapshot = false,
  options: { mountHooks?: boolean; chatReady?: () => Promise<void>; chatClient?: LiveClient } = {}) {
  let refreshRequests = 0
  const subscriptions: Array<{ projectId: string; kind: string; observer: LiveObserver; closed: boolean }> = []
  const requests: Array<{ path: string; query: URLSearchParams; body: RequestInit['body']; signal: AbortSignal; finish: (value: unknown, status?: number) => void }> = []
  t.mock.method(globalThis, 'fetch', (url: URL, init: RequestInit) => new Promise<Response>(resolve => {
    const path = new URL(url).pathname
    // Independent Quick Actions inventory on mount is not a chat request.
    if (path.endsWith('/api/actions/runs') && (init.method ?? 'GET') === 'GET') return resolve(Response.json({ runs: [] }))
    requests.push({ path, query: new URL(url).searchParams, body: init.body, signal: init.signal!, finish: (value, status = 200) => resolve(Response.json(value, { status })) })
  }))
  const poolDisposers = new Set<() => void>()
  t.after(() => { for (const dispose of poolDisposers) dispose() })
  const pool = { onDispose: (dispose: () => void) => { poolDisposers.add(dispose); return () => { poolDisposers.delete(dispose) } },
    client: (): Pick<LiveClient, 'subscribe' | 'canOpenConversation'> => ({
    canOpenConversation: () => socketSnapshot,
    subscribe: (topic, observer) => {
      if (topic.kind === 'chat' && options.chatClient) return options.chatClient.subscribe(topic, observer)
      assert.notEqual(topic.kind, 'projects')
      const subscription = { projectId: topic.projectId!, kind: topic.kind, observer, closed: false }
      subscriptions.push(subscription)
      return { ready: topic.kind === 'chat' && options.chatReady ? options.chatReady : async () => {}, close: () => { subscription.closed = true },
        ...(socketSnapshot && (topic.kind === 'session-summary' || topic.kind === 'session-stages')
          ? { refreshProjection: () => true } : {}),
        refreshConversation: () => { if (socketSnapshot) refreshRequests++; return socketSnapshot } }
    },
  }) }
  const liveState = createProjectLiveState(pool, { delayMs: 0 })
  t.after(() => liveState.dispose())
  const url = new URL('./components/ChatTab.vue', import.meta.url)
  const { descriptor } = parse(readFileSync(url, 'utf8'))
  const script = compileScript(descriptor, { id: 'chat-session-live' })
  const module = { exports: {} as { default: Vue.Component & { render?: () => null } } }
  const require = createRequire(url)
  const previousVue = require.extensions['.vue']
  require.extensions['.vue'] = module => { module.exports = {} }
  t.after(() => { if (previousVue) require.extensions['.vue'] = previousVue; else delete require.extensions['.vue'] })
  const code = ts.transpileModule(script.content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  new Function('require', 'module', 'exports', 'window', 'document', code)((id: string) => {
    if (id === '../file-reference-drag.ts') return fileReferenceDrag
    if (id === 'vue') return options.mountHooks ? Vue : { ...Vue, onMounted: () => {} }
    if (id.endsWith('.vue')) return { default: {} }
    if (id === 'vue-router') return { useRoute: () => ({ name: 'chat', query: {}, params: {} }), useRouter: () => ({ replace() {} }) }
    if (id === '../composables/useInstallationContext.ts') return { useInstallationContext: () => Vue.ref({ mode: 'main', uiScopes: canWrite ? ['chat:write'] : [] }) }
    if (id === '../composables/useLiveClient.ts') return {
      liveProjectId: (base: string) => new URL(base).pathname.split('/').at(-1),
      useLiveClientPool: () => pool,
    }
    if (id === '../composables/useProjectLiveState.ts') return { useProjectLiveState: () => liveState }
    if (id === '../live-refresh.ts') return {
      createLiveRefresh: (options: Parameters<typeof createLiveRefresh>[0]) => createLiveRefresh({ ...options, delayMs: 0 }),
    }
    return require(id)
  }, module, module.exports, new EventTarget(), new EventTarget())
  module.exports.default.render = () => null
  const renderer = Vue.createRenderer<object, object>({
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}), insert() {}, remove() {},
    setText() {}, setElementText() {}, patchProp() {}, parentNode: () => null, nextSibling: () => null,
  })
  function mount(projectId: string, sessionId = root, initialFolder?: import('./folders-client.ts').FolderRecord) {
    const navigation: string[] = []
    const deleted: string[] = []
    const props = Vue.reactive({ apiBase: `http://fixture/projects/${projectId}`, projectId, managed: true, sessionId, visible: true })
    let instance: Vue.ComponentPublicInstance | null = null
    const app = renderer.createApp(Vue.defineComponent({
      setup: () => () => Vue.h(module.exports.default, {
        ...props, initialFolder,
        onPrepared: (id: string) => { props.sessionId = id },
        onDeleted: (id: string) => deleted.push(id),
        onNavigate: (id: string) => navigation.push(id),
        ref: (value: Vue.ComponentPublicInstance | null) => { instance = value },
      }),
    }))
    app.use(require('../stores/app.ts').createResourceStores())
    app.mount({})
    let mounted = true
    const unmount = () => { if (mounted) { mounted = false; app.unmount() } }
    t.after(unmount)
    const state = () => { assert.ok(instance); return Reflect.get(instance.$, 'setupState') }
    state().messages = [{ role: 'assistant', content: '', event: 'tool_call', toolCallId: 'spawn', toolCall: {
      name: 'subagent', arguments: { mode: 'task', description: 'Delegated task' },
    } }]
    state().inputText = 'Keep this exact unsent draft'
    return { props, state, unmount, navigation, deleted }
  }
  const invalidate = (projectId: string) => {
    for (const subscription of subscriptions) if (!subscription.closed && subscription.projectId === projectId) subscription.observer.reset('subscription')
  }
  async function waitForRequests(count: number) {
    for (let i = 0; i < 50 && requests.length < count; i++) await settle()
    assert.ok(requests.length >= count, `Expected ${count} dispatched requests, got ${requests.length}`)
  }
  return { mount, invalidate, requests, waitForRequests, subscriptions, refreshRequests: () => refreshRequests,
    disconnectSocket: () => { socketSnapshot = false } }
}

test('main composer answers the pending question, retains rejected drafts and never sends them as ordinary chat', async t => {
  const f = fixture(t, true)
  const view = f.mount('a')
  const state = view.state()
  state.sessionStages = { [root]: 'waiting' }
  const request = { kind: 'input', id: 'composer-input', sessionId: root, question: 'Which path?',
    recipient: { kind: 'user', sessionId: root }, origin: { physicalId: 'root-0' },
    createdAt: new Date().toISOString(), deadline: null }
  state.handleYieldRequest(request)
  assert.equal(state.answeringQuestion, true)
  const answers: unknown[][] = []
  state.yieldQuestion = { submitCustom: async (...args: unknown[]) => { answers.push(args); return false } }
  state.inputText = '/literal answer, not a slash command'
  await state.sendMessage()
  assert.deepEqual(answers, [[request.id, '/literal answer, not a slash command', []]])
  assert.equal(state.inputText, '/literal answer, not a slash command')
  assert.equal(f.requests.length, 0, 'Answering must not call chat/send')
  state.handleYieldRequest({ ...request, recipient: { kind: 'parent', sessionId: 'web:parent' } })
  assert.equal(state.answeringQuestion, false)
  state.handleYieldRequest(request)
  state.resetConversation()
  assert.equal(state.activeAsk, null)
})

test('OTIO chips keep text independent and queue exact anchors with the associated PNG', async t => {
  const f = fixture(t, true)
  const view = f.mount('a')
  const state = view.state()
  const base = view.props.apiBase
  const peer = 'web:chat-peer'
  state.allSessions = [{ sessionId: root, mode: 'session' }, { sessionId: peer, mode: 'session' }]
  state.loadingHistory = false
  state.streaming = true
  assert.equal(state.requestBusy, true)
  const bridge: OtioDraftBridge = state.otioDraft
  const initial = bridge.target(base)!
  const anchor = 'Review cut.otio · V1 / Shot 01 · frame 84'
  const image = new File(['Synthetic PNG'], 'marked-84.png', { type: 'image/png' })
  assert.equal(state.canAttachFiles, false)
  assert.equal(bridge.add(base, initial.key, { label: 'Frame 84', text: anchor, file: image }), false)
  assert.equal(state.inputText, 'Keep this exact unsent draft')
  assert.equal(bridge.add(base, initial.key, { label: 'Track · V1', text: 'Review cut.otio · V1' }), true)
  state.currentWorkdir = { kind: 'local', displayPath: '/fixture' }
  assert.equal(bridge.add(base, initial.key, { label: 'Frame 84', text: anchor, file: image }), true)
  assert.equal(state.pendingAttachments.length, 0)
  assert.deepEqual(state.otioReferences.map((item: { label: string }) => item.label), ['Track · V1', 'Frame 84'])
  assert.equal(bridge.add(base, initial.key, { label: 'Discard', text: 'Do not send this', file: image }), true)
  state.otioReferenceDraft.remove(state.composerKey, new Set([state.otioReferences[2].key]))
  const attachment = state.otioReferences[1].attachment
  assert.equal(attachment.file, image)
  assert.equal(attachment.kind, 'image')
  assert.equal(attachment.source, undefined)
  const reference = imageAttachmentReference(attachment)
  const body = `Keep this exact unsent draft\n\nReview cut.otio · V1\n\n${anchor}\n${reference}`
  assert.equal(state.inputText, 'Keep this exact unsent draft')
  state.inputText = ''
  assert.equal(state.canSend, true, 'chips can be sent without editable text')
  state.inputText = 'Keep this exact unsent draft'
  assert.ok(!f.requests.some(request => /\/(upload|send)$/.test(request.path)))

  const failed = state.sendMessage(undefined, { queue: true })
  await settle()
  f.requests.find(request => request.path.endsWith('/upload'))!.finish({ error: 'Unavailable' }, 503)
  await failed
  assert.equal(state.inputText, 'Keep this exact unsent draft')
  assert.equal(state.otioReferences[1].attachment.file, image, 'failed upload leaves the chip intact')

  const sending = state.sendMessage(undefined, { queue: true })
  await settle()
  const upload = f.requests.findLast(request => request.path.endsWith('/upload'))!
  assert.equal((upload.body as FormData).get('chatId'), root.slice(4))
  assert.equal((upload.body as FormData).get('file'), image)
  upload.finish({ path: '/fixture/uploads/marked-84.png' })
  await settle()
  const send = f.requests.find(request => request.path.endsWith('/send'))!
  const payload = JSON.parse(send.body as string)
  assert.equal(payload.delivery, 'queue')
  assert.equal(payload.chatId, root.slice(4))
  assert.deepEqual(payload.media, ['/fixture/uploads/marked-84.png'])
  assert.ok(payload.content.startsWith(`${body}\n\n`))
  assert.ok(payload.content.includes('/fixture/uploads/marked-84.png'))
  assert.ok(!payload.content.includes('Do not send this'))
  send.finish({ chatId: root.slice(4), requestId: 'queued-review' })
  await sending
  assert.equal(state.pendingAttachments.length, 0)
  assert.equal(state.otioReferences.length, 0)

  state.selectSession(peer, false)
  state.loadingHistory = false
  state.currentWorkdir = { kind: 'local', displayPath: '/fixture' }
  state.inputText = 'Do not change this other draft'
  const current = bridge.target(base)!
  assert.notEqual(current.key, initial.key)
  state.submittingMessage = true
  assert.equal(bridge.add(base, current.key, { label: 'Frame 84', text: anchor }), false)
  state.submittingMessage = false
  state.viewingPhysicalId = 'historic-segment'
  assert.equal(bridge.add(base, current.key, { label: 'Frame 84', text: anchor }), false)
  state.viewingPhysicalId = undefined
  assert.equal(bridge.add(base, initial.key, { label: 'Frame 84', text: anchor, file: image }), false)
  assert.equal(bridge.add(base, current.key, { label: 'Frame 84', text: anchor, file: new File(['not PNG'], 'marked.jpg', { type: 'image/jpeg' }) }), false)
  assert.equal(state.inputText, 'Do not change this other draft')
  assert.equal(state.pendingAttachments.length, 0)
})

test('composer attachment-only answers upload once and preserve the attachment after a rejected reply', async t => {
  const f = fixture(t, true)
  const state = f.mount('a').state()
  state.sessionStages = { [root]: 'waiting' }
  const request = { kind: 'input', id: 'attachment-answer', sessionId: root, question: 'Send the file',
    recipient: { kind: 'user', sessionId: root }, origin: { physicalId: 'root-0' },
    createdAt: new Date().toISOString(), deadline: null }
  state.handleYieldRequest(request)
  const answers: unknown[][] = []
  state.yieldQuestion = { submitCustom: async (...args: unknown[]) => { answers.push(args); return false } }
  state.inputText = ''
  state.pendingAttachments = [{ key: 'file', file: new File(['Exact attachment'], 'notes.txt'), kind: 'file' }]
  const sending = state.sendMessage()
  await settle()
  assert.match(f.requests[0].path, /api\/chat\/upload$/)
  assert.equal(state.submittingMessage, true)
  f.requests[0].finish({ path: 'C:\\fixture\\uploads\\notes.txt' })
  await sending
  assert.deepEqual(answers, [[request.id, 'See attached files.', ['C:\\fixture\\uploads\\notes.txt']]])
  assert.equal(state.pendingAttachments.length, 1)
  assert.equal(state.submittingMessage, false)
  assert.equal(f.requests.filter(request => request.path.endsWith('/upload')).length, 1)
  assert.equal(f.requests.some(request => request.path.endsWith('/send')), false)
})

for (const source of [
  { kind: 'session', sessionId: 'web:peer' },
  { kind: 'event', eventId: 'completed', type: 'background-task-complete', source: 'background-task' },
  { kind: 'event', eventId: 'failed', type: 'subagent-failed', source: 'worker' },
] as const) test(`${source.kind}: response provenance survives streaming and history without determining presentation`, async t => {
  const f = fixture(t)
  const view = f.mount('a')
  const state = view.state()
  state.messages = []
  const context = createResponseContext('turn', source, 'session', 'web')!
  const stream = { accumulated: '' }
  state.applyStreamPayload({ event: 'response', content: 'Partial', responseContext: context }, stream)
  assert.deepEqual(state.streamResponseContext, context)
  assert.equal(state.streamResponseContext.userInvolved, false)
  state.applyStreamPayload({ event: 'response', content: ' reply', media: ['result.txt'], responseContext: context }, stream)
  state.applyStreamPayload({ event: 'tool_call', toolCall: { name: 'read', arguments: {} }, toolCallId: 'read' }, stream)
  assert.equal(state.messages[0].content, 'Partial reply')
  assert.deepEqual(state.messages[0].responseContext, context)
  assert.deepEqual(state.messages[0].media, ['result.txt'])
  const next: ResponseContext = { ...context, responseId: 'turn:1', userInvolved: true }
  state.applyStreamPayload({ event: 'response', content: 'User answer', done: true, responseContext: next }, stream)
  assert.deepEqual(state.messages.at(-1).responseContext, next)
  assert.equal(state.streamResponseContext, undefined)
  assert.deepEqual(state.streamMedia, [])
  const history = [
    { role: 'assistant', content: 'Partial reply\nMEDIA:result.txt', responseContext: context },
    { role: 'assistant', content: 'User answer', responseContext: next },
    { role: 'assistant', content: 'Older event reply with no provenance' },
  ]
  state.messages = state.collapseHistory(history)
  assert.deepEqual(state.messages.map((message: { responseContext?: ResponseContext }) => message.responseContext), [context, next, undefined])
  assert.equal(state.inputText, 'Keep this exact unsent draft')
})

test('Web responses and history preserve MEDIA placement between Markdown sections', t => {
  const state = fixture(t).mount('a').state()
  state.messages = []
  const mediaSource = '## Settings\n\nMEDIA:/a b.png\n\nNext\nMEDIA:b.png\nEnd\nOPTION: Continue'
  state.applyStreamPayload({ event: 'response', content: '## Settings\n\n\n\nNext\n\nEnd\nOPTION: Continue',
    mediaSource, media: ['/a b.png', 'b.png'], done: true }, { accumulated: '' })
  const history = state.collapseHistory([{ role: 'assistant', content: mediaSource }])
  for (const msg of [state.messages[0], history[0]]) {
    assert.deepEqual(msg.attachmentBody.parts, [
      { text: '## Settings', paths: ['/a b.png'] }, { text: 'Next', paths: ['b.png'] }, { text: 'End', paths: [] },
    ])
    assert.deepEqual(msg.options, ['Continue'])
    assert.equal(msg.content, '## Settings\n\n\n\nNext\n\nEnd')
  }
})

test('media-only event-triggered responses and invalid display metadata never lose the body or attachments', async t => {
  const f = fixture(t)
  const state = f.mount('a').state()
  state.messages = []
  const context = createResponseContext('turn', { kind: 'event', eventId: 'event', type: 'tick', source: 'system' }, 'session', 'web')!
  state.applyStreamPayload({ event: 'response', media: ['image.png'], done: true, responseContext: context }, { accumulated: '' })
  assert.deepEqual(state.messages[0].media, ['image.png'])
  assert.deepEqual(state.messages[0].responseContext, context)
  const warnings = t.mock.method(console, 'warn', () => {})
  state.applyStreamPayload({ event: 'response', content: 'Keep this response', done: true,
    responseContext: { ...context, userInvolved: 'false' } }, { accumulated: '' })
  assert.equal(state.messages[1].content, 'Keep this response')
  assert.equal(state.messages[1].responseContext, undefined)
  assert.equal(warnings.mock.calls.length, 1)
  state.applyStreamPayload({ event: 'response', content: '', done: true, responseContext: context }, { accumulated: '' })
  assert.equal(state.messages.length, 2, 'An empty final does not create an empty message')
})

test('chat keeps outgoing message actions outside generic tools and routes recipient navigation through the current pane', async t => {
  const f = fixture(t)
  const view = f.mount('a')
  view.state().messages = [
    { role: 'assistant', event: 'tool_call', content: '', toolCallId: 'message-1',
      toolCall: { name: 'message', arguments: { sessionId: 'web:peer', content: 'Review this' } } },
    { role: 'tool', event: 'tool_result', toolCallId: 'message-1', content: 'Message sent to web:peer. Queued.' },
    { role: 'assistant', event: 'tool_call', content: '', toolCallId: 'read-1',
      toolCall: { name: 'read', arguments: { path: 'file.ts' } } },
  ]
  await Vue.nextTick()
  assert.equal(view.state().messageActions.entries.get(0).sessionId, 'web:peer')
  assert.equal(view.state().messageActions.entries.get(0).status, 'queued')
  assert.deepEqual([...view.state().toolActivity.keys()], [2])
  view.state().inspectExecution('web:peer')
  assert.deepEqual(view.navigation, ['web:peer'])
  assert.equal(view.state().inputText, 'Keep this exact unsent draft')
})

test('live and restored tool images stay attached to the tool result rather than becoming user messages', async t => {
  const f = fixture(t)
  const view = f.mount('a')
  const state = view.state()
  const image = 'data:image/png;base64,aW1hZ2U='
  const call = { id: 'image-read', type: 'function', function: { name: 'read', arguments: '{"path":"image.png"}' } }
  const raw = [
    { role: 'assistant', content: null, tool_calls: [call] },
    { role: 'tool', name: 'read', tool_call_id: call.id, content: [
      { type: 'text', text: 'Image from image.png' }, { type: 'image_url', image_url: { url: image } },
    ] },
  ]
  const restored = state.collapseHistory(raw)
  const projected = [{ role: 'assistant', tool_calls: [call] }, raw[1]]
  assert.deepEqual(state.collapseHistory(projected), restored, 'omitted assistant content renders the identical tool call/result')
  state.messages = state.collapseHistory(projected)
  await Vue.nextTick()
  assert.equal(state.messages[0].event, 'tool_call')
  assert.equal(state.toolActivity.get(0).entries[0].name, 'read')
  assert.equal(restored.length, 2)
  assert.equal(restored[1].event, 'tool_result')
  assert.equal(restored[1].toolCallId, call.id)
  assert.deepEqual(restored[1].media, [image])
  assert(!restored.some((message: { role: string }) => message.role === 'user'))
  state.messages = []
  state.applyStreamPayload({ event: 'tool_call', content: 'read', toolCallId: call.id, toolCall: { name: 'read', arguments: { path: 'image.png' } } }, { accumulated: '' })
  state.applyStreamPayload({ event: 'tool_result', content: 'Image from image.png', toolCallId: call.id, media: [image] }, { accumulated: '' })
  await Vue.nextTick()
  assert.deepEqual(state.toolActivity.get(0).entries[0].images, [image])
})

test('image preview survives message updates but closes when its conversation or pane is no longer visible', async t => {
  const f = fixture(t)
  const view = f.mount('a')
  const image = { src: 'https://example.invalid/image.png', name: 'Screenshot' }
  view.state().openImagePreview(image)
  view.state().messages = [...view.state().messages, { role: 'assistant', content: 'More content' }]
  await Vue.nextTick()
  assert.equal(view.state().imagePreview.src, image.src)
  view.props.visible = false
  await Vue.nextTick()
  assert.equal(view.state().imagePreview, undefined)
  view.props.visible = true
  await Vue.nextTick()
  view.state().openImagePreview(image)
  view.state().viewingPhysicalId = 'older-segment'
  await Vue.nextTick()
  assert.equal(view.state().imagePreview, undefined)
  view.state().openImagePreview(image)
  view.state().diagnosisOpen = true
  await Vue.nextTick()
  assert.equal(view.state().imagePreview, undefined)
  view.state().openImagePreview(image)
  view.props.sessionId = task
  await Vue.nextTick()
  assert.equal(view.state().imagePreview, undefined)
  assert.equal(view.state().inputText, 'Keep this exact unsent draft')
})

test('sessions invalidation refreshes mounted chat graph and metadata-only call waits without reloading or crossing projects', async t => {
  const f = fixture(t)
  const a = f.mount('a')
  const b = f.mount('b')
  f.invalidate('a')
  f.invalidate('b')
  await f.waitForRequests(4)
  assert.equal(f.requests.length, 4)
  for (const request of f.requests) request.finish(request.path.endsWith('/summary') ? graph()
    : { activity: { [root]: { stage: 'idle' }, [task]: { stage: 'waiting' } } })
  await settle()
  const stage = (view: typeof a) => sessionActivity(view.state().inlineExecutions.entries.get(0).stage).label
  assert.equal(stage(a), 'Waiting for a response')
  assert.equal(stage(b), 'Waiting for a response')
  f.invalidate('a')
  await f.waitForRequests(6)
  assert.equal(f.requests.length, 6)
  assert.match(f.requests[4].path, /^\/projects\/a\/api\/sessions\/summary$/)
  f.requests[4].finish(graph())
  await settle()
  f.requests[5].finish({ activity: { [root]: { stage: 'idle' }, [task]: { stage: 'waiting', waitingForCall: true } } })
  await settle()
  assert.equal(stage(a), 'Waiting for call', 'The same mounted reducer observes a metadata-only change')
  assert.equal(stage(b), 'Waiting for a response')
  assert.equal(a.state().inputText, 'Keep this exact unsent draft')
  const poll = a.state().refreshSessionActivity()
  await f.waitForRequests(7)
  f.requests[6].finish({ activity: { [root]: { stage: 'idle' }, [task]: { stage: 'waiting' } } })
  await poll
  assert.equal(stage(a), 'Waiting for a response', 'Clearing call-wait metadata cannot retain a stale graph flag')
  f.invalidate('a')
  await f.waitForRequests(9)
  a.props.projectId = 'c'
  a.props.apiBase = 'http://fixture/projects/c'
  await Vue.nextTick()
  assert.equal(f.requests[7].signal.aborted, true)
  assert.equal(f.subscriptions[0].closed, true)
  const stale = graph()
  stale.sessions[1]!.waitingForCall = true
  f.requests[7].finish(stale)
  await settle()
  assert.equal(stage(a), 'Status unavailable', 'Switching Projects clears the old graph instead of showing foreign execution metadata')
  assert.deepEqual(a.state().allSessions, [])
  await f.waitForRequests(11)
  f.requests[9].finish(graph())
  await settle()
  const state = a.state()
  a.unmount()
  assert.equal(f.requests[10].signal.aborted, true)
  f.requests[10].finish({ activity: { [task]: { stage: 'waiting', waitingForCall: true } } })
  await settle()
  assert.equal(state.allSessions.find((session: { sessionId: string }) => session.sessionId === task).waitingForCall, false)
  b.props.visible = false
  await Vue.nextTick()
  assert.ok(f.subscriptions.every(subscription => subscription.closed))
})

test('admin uses the ordinary writable chat and live-discovered topics navigate independently', async t => {
  const f = fixture(t)
  const a = f.mount('a', 'web:chat-admin')
  const b = f.mount('b', 'web:chat-admin')
  assert.equal(f.requests.length, 0, 'Mounting a admin does not ensure or send a turn')
  assert.equal(a.state().isDirectChat, true)
  f.invalidate('a')
  await f.waitForRequests(2)
  f.requests[0]!.finish({ nodes: [], sessions: [
    { sessionId: 'web:chat-admin', mode: 'session', parentSessionId: null },
    { sessionId: 'web:chat-topic', sessionKind: 'topic', mode: 'session', parentSessionId: null,
      createdBySessionId: 'web:chat-admin', topic: 'Installer' },
  ] })
  await settle()
  f.requests[1]!.finish({ activity: {} })
  await settle()
  assert.equal(a.state().allSessions[1].label, 'Installer')
  assert.equal(b.state().allSessions.length, 0, 'Same admin ID never shares Project graph state')
  a.state().requestSession('web:chat-topic')
  assert.deepEqual(a.navigation, ['web:chat-topic'])
  assert.equal(a.state().inputText, 'Keep this exact unsent draft')
  assert.equal(f.requests.some(request => /chat-admin$/.test(request.path)), false)
})

for (const kind of ['native-video', 'qq-delivery', 'session-notes', 'team']) test(`host ${kind} events stay in raw history but not in chat snapshots or live rows`, async t => {
  const f = fixture(t, false, true)
  const state = f.mount('a').state()
  const tag = `<event type="runtime-context-${kind}" source="runtime-context" event-id="12345678-1234-4123-8123-123456789abc" />`
  const parts = (text: string) => [{ type: 'text', text }, { type: 'text', text: 'video receipt' }]
  const legacy = { role: 'user', name: 'runtime-context', content: parts(tag) }
  const visible = [
    { ...legacy, name: 'human' }, { ...legacy, content: `${tag}quoted` },
    ...[`${tag}quoted`, tag.replace(kind, 'provider-failure'), tag.replace('12345678', 'bad'),
      tag.replace('source="runtime-context"', 'source="other"')].map(text => ({ ...legacy, content: parts(text) })),
    { role: 'user', content: parts('<sender id="human" />').concat(parts(tag)) },
  ]
  assert.equal(state.collapseHistory(visible).length, visible.length)
  const initial = state.loadDirectChat()
  const sub = f.subscriptions.find(item => item.kind === 'chat' && !item.closed)!
  const chat = { chatId: root.slice(4), currentPhysicalId: 'segment', historyStart: 7, history: [legacy] }
  sub.observer.conversationSnapshot!({ chat, inputDelivery: [] })
  await initial
  assert.equal(state.currentHistoryStart, 7)
  assert.equal(state.messages.length, 0)
  assert.equal(parseDiagnosisHistory({ messages: chat.history }).events[0].rawContent, `${tag}\nvideo receipt`)
  const payload = { event: 'session_message', message: legacy }
  const stream = { accumulated: 'pending answer' }
  assert.equal(state.isStreamPayload(payload), true)
  assert.equal(state.applyStreamPayload(payload, stream), false)
  assert.equal(stream.accumulated, 'pending answer')
  assert.equal(state.messages.length, 0)
  sub.observer.conversationSnapshot!({ chat: { ...chat, history: [legacy, { role: 'assistant', content: 'answer' }] }, inputDelivery: [] })
  await settle()
  assert.deepEqual(state.messages.map((message: { content: string }) => message.content), ['answer'])
})

test('live process completions deduplicate by event ID and project like restored history', t => {
  const state = fixture(t).mount('a').state()
  state.messages = []
  const events = ['completed', 'failed: exit 1'].map((status, index) => ({
    role: 'user', timestamp: '2026-09-20T00:00:00Z', content: [
      { type: 'text', text: `<event type="background-task-complete" source="background-task" kind="process" title="exec: test" status="${status}" event-id="bg-${index}" />` },
      { type: 'text', text: `output ${index}` },
    ],
  }))
  const stream = { accumulated: '' }
  for (const message of [...events, events[1]]) state.applyStreamPayload({ event: 'session_message', message }, stream)
  assert.equal(state.messages.length, 2)
  assert.equal(state.historyRows.length, 1)
  const live = state.toolActivity.get(0)
  assert.equal(live.entries[1].failed, true)
  assert.equal(live.entries[0].result, 'output 0')
  state.messages = state.collapseHistory(events)
  assert.equal(state.historyRows.length, 1)
  assert.deepEqual(state.toolActivity.get(0), live)
})

test('live peer messages render like persisted history without becoming human prompts or assistant output', async t => {
  const f = fixture(t)
  const view = f.mount('a')
  for (const intent of ['progress', 'request', 'question', 'handoff', 'acknowledgement']) {
    const message = {
      role: 'user', timestamp: '2026-09-20T00:00:00Z',
      content: [
        { type: 'text', text: `<sender id="web:peer" name="A &amp; B" source="session" intent="${intent}" />` },
        { type: 'text', text: '**Initial** peer message' },
      ],
    }
    const payload = { event: 'session_message', message, media: ['media:fixture.png'] }
    const state = view.state()
    assert.equal(state.isStreamPayload(payload), true)
    state.messages = []
    const stream = { accumulated: 'Existing assistant output', timestamp: '2026-09-19T23:59:00Z' }
    assert.equal(state.applyStreamPayload(payload, stream), false)
    const [assistant, peer] = state.messages
    assert.equal(assistant.content, 'Existing assistant output')
    assert.equal(peer.role, 'user')
    assert.equal(peer.content, '**Initial** peer message')
    assert.deepEqual(peer.sessionSource, { id: 'web:peer', name: 'A & B', intent })
    assert.equal(peer.isSystemEvent, undefined)
    assert.deepEqual(peer.media, ['media:fixture.png'])
    const [marker] = state.historyMarkers
    assert.equal(state.historyMarkers.length, 1)
    assert.equal(marker.kind, 'session')
    assert.equal(marker.sourceId, 'web:peer')
    assert.equal(marker.source, 'A & B')
    assert.equal(marker.preview, peer.content)
    assert.equal(marker.groupable, ['progress', 'acknowledgement'].includes(intent))
    assert.equal(state.canResend, false)
    assert.equal(stream.accumulated, '')
    const restored = state.collapseHistory([message])[0]
    assert.equal(restored.content, peer.content)
    assert.deepEqual(restored.sessionSource, peer.sessionSource)
    assert.equal(restored.timestamp, peer.timestamp)
  }
  assert.equal(view.state().isStreamPayload({ event: 'session_message', message: { role: 'assistant', content: 'Not an envelope' } }), false)
})

test('history navigation cancels queued bottom jumps and resumes following only after returning to the bottom', async t => {
  const state = fixture(t).mount('a').state()
  state.loadingHistory = false
  const container = { scrollTop: 1500, scrollHeight: 2000, clientHeight: 500 }
  state.messagesContainer = container
  state.scrollToBottom()
  state.browseHistory()
  state.trackHistoryScroll()
  await Vue.nextTick()
  assert.equal(container.scrollTop, 1500, 'The initial bottom position cannot cancel a smooth history jump')
  container.scrollTop = 100
  state.trackHistoryScroll()
  state.scrollToBottom()
  await Vue.nextTick()
  assert.equal(container.scrollTop, 100, 'New output and refreshed history must not pull the reader away')
  container.scrollTop = 1500
  state.trackHistoryScroll()
  state.scrollToBottom()
  await Vue.nextTick()
  assert.equal(container.scrollTop, 2000)
})

test('an upward gesture at the top during a refresh queues only one page and rechecks the current position', async t => {
  const state = fixture(t).mount('a').state()
  const container = { scrollTop: 900, scrollHeight: 2000, clientHeight: 500 }
  state.messagesContainer = container
  state.currentHistoryStart = 80
  state.loadingHistory = true
  state.takeOverReading()
  state.trackHistoryScroll()
  container.scrollTop = 0
  state.trackHistoryScroll()
  assert.equal(state.pendingNearbyPage, true)
  container.scrollTop = 900
  state.trackHistoryScroll()
  assert.equal(state.pendingNearbyPage, false)
  container.scrollTop = 0
  state.trackHistoryScroll()
  await Vue.nextTick()
  state.loadingHistory = false
  await Vue.nextTick()
  await Vue.nextTick()
  assert.equal(state.pendingNearbyPage, false)
  assert.equal(state.loadingHistory, true, 'queued page starts without another scroll event')
})

test('fast reading leads the edge without paging on a single jump, compensation or an already served gesture', async t => {
  const state = fixture(t).mount('a').state()
  const container = { scrollTop: 2500, scrollHeight: 3000, clientHeight: 500 }
  state.messagesContainer = container
  state.currentHistoryStart = 120
  state.loadingHistory = true
  state.takeOverReading()
  state.trackHistoryScroll()
  let time = 100
  t.mock.method(performance, 'now', () => time)
  container.scrollTop = 1500
  state.trackHistoryScroll()
  assert.equal(state.pendingNearbyPage, false)
  time += 16
  container.scrollTop -= 120
  state.trackHistoryScroll()
  assert.equal(state.pendingNearbyPage, true)
  state.currentHistoryStart -= 40
  assert.equal(state.pendingNearbyPage, false, 'the prepend served this gesture')
  await Vue.nextTick()
  await Vue.nextTick()
  state.resizeHistory()
  container.scrollTop = 200 // virtua writes after emitting resize, before nextTick
  await Vue.nextTick()
  state.trackHistoryScroll()
  assert.equal(state.pendingNearbyPage, false)
  state.searchOpen = true
  container.scrollTop = 80
  state.trackHistoryScroll()
  assert.equal(state.pendingNearbyPage, false)
  state.searchOpen = false
  state.pageVisible = false
  container.scrollTop = 0
  state.trackHistoryScroll()
  assert.equal(state.pendingNearbyPage, false)
})

test('while older history loads a pending downward scroll wins over refresh and bottom callbacks', async t => {
  const state = fixture(t).mount('a').state()
  state.loadingHistory = true
  state.takeOverReading()
  state.browseHistory()
  const container = { scrollTop: 100, scrollHeight: 2000, clientHeight: 500 }
  state.messagesContainer = container
  state.trackHistoryScroll()
  container.scrollTop = 700
  state.acceptPendingScroll()
  assert.equal(state.retainedHistoryScrollTop, 700)
  state.scrollToBottom()
  await Vue.nextTick()
  assert.equal(container.scrollTop, 700)
  container.scrollTop = 1500
  state.trackHistoryScroll()
  assert.equal(state.historyBrowsing, false)
})

test('composer file drops preserve drafts, deduplicate mixed batches and allow remote images but reject mixed and read-only attachments', async t => {
  const f = fixture(t)
  const state = f.mount('a').state()
  state.currentWorkdir = { kind: 'local', displayPath: 'C:\\synthetic' }
  const files = [
    new File(['notes'], 'notes.txt', { type: 'text/plain', lastModified: 1 }),
    new File(['image'], 'photo.png', { type: 'image/png', lastModified: 2 }),
  ]
  let prevented = 0
  const event = { dataTransfer: { types: ['Files'], files, dropEffect: 'none' },
    preventDefault: () => { prevented++ }, stopPropagation: () => {} }
  state.handleAttachmentDragOver(event)
  assert.equal(state.attachmentDropTarget, true)
  assert.equal(event.dataTransfer.dropEffect, 'copy')
  state.handleAttachmentDrop(event)
  state.handleAttachmentDrop(event)
  assert.equal(prevented, 3)
  assert.equal(state.attachmentDropTarget, false)
  assert.deepEqual(state.pendingAttachments.map((item: { file: File; kind: string }) => [item.file.name, item.kind]),
    [['notes.txt', 'file'], ['photo.png', 'image']])
  assert.equal(state.inputText, 'Keep this exact unsent draft')
  assert.equal(f.requests.length, 0, 'A drop must not upload or send')
  await Vue.nextTick()
  const image = state.pendingAttachments[1]
  state.openImagePreview({src: image.previewUrl, name: image.file.name})
  assert.equal(state.imagePreview.attachmentKey, image.key)
  assert.equal(state.imagePreview.localFile, image.file)
  const marked = new File(['marked'], 'photo-marked.png', { type: 'image/png' })
  state.handleDraftImageContext({ contextKey: state.fileContextKey, sourceKey: image.key, file: marked })
  await Vue.nextTick()
  assert.equal(state.pendingAttachments.length, 2)
  assert.equal(state.pendingAttachments[1].file, marked)
  assert.equal(state.imagePreview.localFile, image.file, 'Stable original prevents reloading the canvas after export')
  state.handleDraftImageContext({ contextKey: state.fileContextKey, sourceKey: image.key, file: null })
  assert.equal(state.pendingAttachments[1].file, image.file, 'Clear restores rather than removes the pasted image')
  state.clearPendingAttachments()
  await Vue.nextTick()
  assert.equal(state.imagePreview, undefined, 'Removing draft attachments closes previews before their blob URLs can remain stale')
  state.currentWorkdir = { kind: 'remote', displayPath: 'C:\\synthetic' }
  state.handleAttachmentDragOver(event)
  assert.equal(state.attachmentDropTarget, true)
  assert.equal(event.dataTransfer.dropEffect, 'copy')
  for (const batch of [files, [files[0]]]) {
    state.handleAttachmentDrop({ ...event, dataTransfer: { ...event.dataTransfer, files: batch } })
    assert.equal(state.pendingAttachments.length, 0)
    assert.match(state.composerError, /audio and video only/)
  }
  state.handleAttachmentDrop({ ...event, dataTransfer: { ...event.dataTransfer, files: [files[1]] } })
  assert.equal(state.pendingAttachments.length, 1)
  assert.equal(state.pendingAttachments[0].kind, 'image')
  state.clearPendingAttachments()
  state.currentWorkdir = { kind: 'local', displayPath: 'C:\\synthetic' }
  state.selectedMode = 'task'
  state.handleAttachmentDragOver(event)
  assert.equal(state.attachmentDropTarget, false)
  assert.equal(event.dataTransfer.dropEffect, 'none')
  state.handleAttachmentDrop(event)
  assert.equal(state.pendingAttachments.length, 0)
  assert.match(state.composerError, /cannot receive file attachments/)
})

test('filetree drops add deduplicated references without upload or draft changes and reject expired/cross-project tokens', t => {
  const f = fixture(t)
  const state = f.mount('a').state()
  state.currentWorkdir = { kind: 'local', displayPath: 'C:\\repo' }
  const data = new Map<string, string>()
  const transfer = { get types() { return [...data.keys()] }, effectAllowed: 'none', dropEffect: 'none',
    setData(type: string, value: string) { data.set(type, value) }, getData(type: string) { return data.get(type) ?? '' } }
  const event = { dataTransfer: transfer, preventDefault() {}, stopPropagation() {} }
  const release = startFileReferenceDrag(transfer, 'http://fixture/projects/a', state.currentWorkdir, 'notes.txt', 'file')!
  state.handleAttachmentDragOver(event)
  assert.equal(state.attachmentDropTarget, true)
  state.handleAttachmentDrop(event)
  state.handleAttachmentDrop(event)
  assert.deepEqual(state.contextItems, [{ kind: 'file', path: 'C:\\repo\\notes.txt' }])
  assert.equal(state.pendingAttachments.length, 0)
  assert.equal(state.inputText, 'Keep this exact unsent draft')
  assert.equal(f.requests.length, 0)
  release()
  state.handleAttachmentDrop(event)
  assert.match(state.composerError, /file tree again/)
  const other = startFileReferenceDrag(transfer, 'http://fixture/projects/b', state.currentWorkdir, 'other.txt', 'file')!
  state.handleAttachmentDrop(event)
  assert.equal(state.contextItems.length, 1)
  assert.match(state.composerError, /file tree again/)
  other()
})

test('text after two live tool calls is presented without waiting for either result', t => {
  const state = fixture(t).mount('a').state()
  state.messages = []
  const stream = { accumulated: '' }
  for (const id of ['first', 'second']) state.applyStreamPayload({ event: 'tool_call', toolCallId: id,
    toolCall: { name: 'read', arguments: {} }, content: 'read' }, stream)
  state.applyStreamPayload({ event: 'response', content: 'Third output text', done: false }, stream)
  assert.equal(state.streamContent, 'Third output text')
  assert.deepEqual(state.messages.map((message: { event?: string }) => message.event), ['tool_call', 'tool_call'])
  state.applyStreamPayload({ event: 'tool_result', toolCallId: 'first', content: 'result' }, stream)
  assert.equal(state.streamContent, 'Third output text', 'a tool result must not suppress the live text')
})


test('first history load ignores layout scroll events and opens at the latest message', async t => {
  const f = fixture(t)
  const state = f.mount('a').state()
  const container = { scrollTop: 0, scrollHeight: 2400, clientHeight: 500 }
  state.messagesContainer = container
  const loading = state.loadDirectChat()
  // Wait for the readiness gate's actual GET, not a particular scheduler delay.
  const requestAt = async (path: string) => {
    const deadline = Date.now() + 2000
    while (!f.requests.some(request => request.path === path) && Date.now() < deadline) await settle()
    return f.requests.find(request => request.path === path)
  }
  const history = await requestAt('/projects/a/api/chat/session')
  assert.ok(history)
  history.finish({ revision: 'a'.repeat(64), historyRevision: 'b'.repeat(64),
    metadataVersions: Object.fromEntries(['systemPrompt', 'tools', 'commandResults', 'decisionRecords'].map(field => [field, 'c'.repeat(64)])),
    data: { chatId: root.slice(4), currentPhysicalId: 'current-segment', segmentIndex: 0, historyStart: 0,
      history: [{ role: 'assistant', content: 'Latest message' }], previousPhysicalId: 'previous-segment',
      systemPrompt: '', tools: [], commandResults: [], decisionRecords: [] } })
  await settle()
  const delivery = await requestAt(`/projects/a/api/sessions/${encodeURIComponent(root)}/input-delivery`)
  assert.ok(delivery)
  // Layout scroll events during the initial read must not eagerly fetch an archive.
  state.trackHistoryScroll()
  delivery.finish([])
  await loading
  assert.ok(!f.requests.some(request => request.path.endsWith('/previous-segment')))
  assert.ok(!f.requests.some(request => request.path.endsWith('/context')))
  // Inline navigation metadata must not require another session GET.
  const segment = f.requests.find(request => request.path === `/projects/a/api/sessions/${encodeURIComponent(root)}`)!
  assert.equal(segment, undefined)
  assert.equal(state.previousPhysicalId, 'previous-segment')
  await loading
  await Vue.nextTick()
  assert.equal(container.scrollTop, 2400)
})

test('paging older history while a live tool finishes keeps one call and one result', async t => {
  const f = fixture(t)
  const state = f.mount('a').state()
  const metadataVersions = Object.fromEntries(['systemPrompt', 'tools', 'commandResults', 'decisionRecords'].map(field => [field, 'c'.repeat(64)]))
  const call = { role: 'assistant', tool_calls: [{ id: 'tool-paging', type: 'function', function: { name: 'read', arguments: '{}' } }] }
  const body = (historyStart: number, history: unknown[]) => ({ revision: (historyStart ? 'a' : 'd').repeat(64), historyRevision: 'b'.repeat(64), metadataVersions,
    data: { chatId: root.slice(4), currentPhysicalId: 'current-segment', previousPhysicalId: null, segmentIndex: 0, historyStart, history,
      systemPrompt: '', tools: [], commandResults: [], decisionRecords: [] } })
  const findRead = async (suffix: string, count: number) => {
    const deadline = Date.now() + 2000
    const matching = () => f.requests.filter(request => request.path.endsWith(suffix))
    while (matching().length < count && Date.now() < deadline) await settle()
    const request = matching()[count - 1]
    assert.ok(request, suffix)
    return request
  }
  const load = state.loadDirectChat()
  ;(await findRead('/chat/session', 1)).finish(body(1, [call]))
  ;(await findRead('/input-delivery', 1)).finish([])
  await load
  const prepend = state.prependOlderSegment()
  ;(await findRead('/chat/session', 2)).finish(body(0, [{ role: 'user', content: 'Earlier page' }, call]))
  const delivery = await findRead('/input-delivery', 2)
  const subscription = f.subscriptions.find(item => item.kind === 'chat' && !item.closed)!
  subscription.observer.event({ type: 'event', version: 1, cursor: 'fixture:1', topic: { kind: 'chat', projectId: 'a', sessionId: root },
    payload: { event: 'tool_result', toolCallId: 'tool-paging', toolName: 'read', content: 'Live result' } })
  delivery.finish([])
  await prepend
  assert.deepEqual(state.messages.map((message: { event?: string; content: string }) => message.event ?? message.content),
    ['Earlier page', 'tool_call', 'tool_result'])
  assert.equal(state.messages.at(-1)?.content, 'Live result')
})

test('history loaded in a hidden conversation follows the bottom when opened without resetting a browsing position', async t => {
  const view = fixture(t).mount('a')
  const state = view.state()
  // This fixture skips mount/fetch; only a loaded timeline accepts user scrolls.
  state.loadingHistory = false
  const container = { scrollTop: 0, scrollHeight: 2400, clientHeight: 500, isConnected: true }
  state.messagesContainer = container
  view.props.visible = false
  await Vue.nextTick()
  state.scrollToBottom()
  await Vue.nextTick()
  assert.equal(container.scrollTop, 0)
  view.props.visible = true
  await Vue.nextTick()
  await Vue.nextTick()
  assert.equal(container.scrollTop, 2400)
  container.scrollTop = 100
  state.browseHistory()
  state.trackHistoryScroll()
  view.props.visible = false
  await Vue.nextTick()
  view.props.visible = true
  await Vue.nextTick()
  await Vue.nextTick()
  assert.equal(container.scrollTop, 100)
})


test('missing/deleted direct conversation recovers to a blank draft without loading foreign context', async t => {
  const f = fixture(t)
  const view = f.mount('a')
  const state = view.state()
  const loading = state.loadDirectChat()
  await settle()
  f.requests.find(request => request.path.endsWith('/api/chat/session'))!.finish({ error: 'session_not_found' }, 404)
  await loading
  assert.equal(state.activeSessionId, '')
  assert.equal(state.composerError, '')
  assert.deepEqual(state.messages, [])
  assert.deepEqual(view.deleted, [root])
  assert.ok(view.navigation.includes(''))
  assert.equal(f.requests.some(request => request.path.endsWith('/context')), false)
  const before = f.requests.length
  await state.loadCurrentSession()
  assert.equal(f.requests.length, before, 'an unsent draft must not request persisted session context')
  const other = f.mount('b', '')
  await other.state().loadCurrentSession()
  assert.equal(other.state().activeSessionId, '')
  assert.equal(f.requests.length, before, 'a new Project must not recover the old Project session')
})

test('deleting the current last conversation clears its active identity and navigates to a draft', async t => {
  const f = fixture(t)
  const view = f.mount('a')
  const state = view.state()
  state.loadSessionList = async () => {}
  const deleting = state.sessionsDeleted([root])
  await settle()
  for (const request of f.requests) request.finish({ nodes: [], sessions: [] })
  await deleting
  assert.equal(state.activeSessionId, '')
  assert.deepEqual(state.messages, [])
  assert.ok(view.navigation.includes(''))
})

test('scratch draft status reads wait for persistence, not ID allocation or failed first sends', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(t, true)
  const view = f.mount('a', '')
  const state = view.state()
  assert.equal(state.sessionReadable, false)
  assert.equal(f.requests.length, 0)
  const first = state.sendMessage()
  await flush()
  const id = state.activeSessionId
  assert.match(id, /^web:chat-/)
  assert.equal(state.sessionReadable, false, 'a prepared ID is not a backend session')
  const send = f.requests.find(request => request.path.endsWith('/send'))!
  assert.ok(send)
  send.finish({ error: 'synthetic rejection' }, 503)
  await first
  assert.equal(state.activeSessionId, id, 'retry keeps the allocated identity')
  assert.equal(state.sessionReadable, false, 'rejection cannot enable persisted-session consumers')
  assert.equal(state.inputText, 'Keep this exact unsent draft')
  const reading = state.loadCurrentSession()
  await flushHistory(t)
  assert.equal(f.requests.some(request => request.path.endsWith('/chat/session')), false)
  await reading
  const retry = state.sendMessage()
  await flush()
  const sends = f.requests.filter(request => request.path.endsWith('/send'))
  assert.equal(sends.length, 2)
  sends[1].finish({ chatId: id.slice(4), requestId: 'first-turn' })
  await retry
  assert.equal(state.activeSessionId, id)
  assert.equal(state.sessionReadable, true, 'Main prepares the session before confirming admission, including on retry')
  await flushHistory(t)
  assert.equal(f.requests.filter(request => request.path.endsWith('/chat/session')).length, 1, 'revalidate even before graph discovery')
  const graph = f.requests.find(request => request.path.endsWith('/summary'))!
  assert.ok(graph)
  graph.finish({ sessions: [{ sessionId: id, mode: 'session' }], nodes: [] })
  await flush()
  assert.equal(state.sessionReadable, true)
  // Discovery is monotonic. A later missing session must reach the readers.
  state.allSessions = []
  await Vue.nextTick()
  assert.equal(state.sessionReadable, true)
  const source = readFileSync(new URL('./components/ChatTab.vue', import.meta.url), 'utf8')
  assert.match(source, /SessionWorkStatus v-if="sessionReadable /)
  assert.match(source, /SessionWorkControls v-if="sessionReadable /)
})


test('navigation selection callback ensures shared snapshots while explicit reload still forces refresh', async t => {
  const f = fixture(t)
  const view = f.mount('a')
  await f.waitForRequests(2)
  const graphRead = f.requests.find(request => request.path.endsWith('/summary'))!
  const stagesRead = f.requests.find(request => request.path.endsWith('/stages'))!
  graphRead.finish(graph())
  stagesRead.finish({ activity: { [root]: { stage: 'idle' }, [task]: { stage: 'idle' } } })
  await settle()
  const count = (suffix: string) => f.requests.filter(request => request.path.endsWith(suffix)).length
  assert.equal(count('/summary'), 1)
  assert.equal(count('/stages'), 1)
  // Exercise the real useConversationNavigation callback configured by ChatTab,
  // rather than only testing the lease's ensure API in isolation.
  view.state().selectSession(root, false)
  await settle()
  view.state().selectSession(task, false)
  await settle()
  assert.equal(count('/summary'), 1, 'selection must not force a graph refresh')
  assert.equal(count('/stages'), 1, 'initial chat reset and selection reuse activity')
  const reload = view.state().loadSessionList()
  for (let i = 0; i < 50 && (count('/summary') < 2 || count('/stages') < 2); i++) await settle()
  assert.equal(count('/summary'), 2, 'explicit reload retains force semantics')
  assert.equal(count('/stages'), 2)
  f.requests.filter(request => request.path.endsWith('/summary')).at(-1)!.finish(graph())
  f.requests.filter(request => request.path.endsWith('/stages')).at(-1)!.finish({ activity: {} })
  await reload
})

for (const draft of [false, true]) test(`remote ${draft ? 'draft' : 'existing session'} paste invokes real composer and uploads before send`, async t => {
  const f = fixture(t, true)
  const state = f.mount('a', draft ? '' : root).state()
  if (draft) state.selectExecutionLocation({ kind: 'node', node: { nodeId: 'fixture-child', nodeName: 'Fixture', displayName: 'From scratch', available: true } })
  else state.currentWorkdir = { kind: 'remote', displayPath: 'Z:\\fixture' }
  assert.equal(state.remoteConversation, true)
  assert.equal(state.canAttachFiles, true)
  const image = new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'photo.png', { type: 'image/png' })
  const text = new File(['synthetic text'], 'notes.txt', { type: 'text/plain' })
  let prevented = 0
  const paste = (files: File[]) => state.handleComposerPaste({
    clipboardData: { files, getData: () => '' }, preventDefault: () => { prevented++ },
  })
  t.mock.method(console, 'warn', () => {})
  for (const files of [[text], [image, text]]) {
    await paste(files)
    assert.equal(state.pendingAttachments.length, 0)
    assert.match(state.composerError, /audio and video only/)
  }
  await paste([image])
  assert.equal(prevented, 5)
  assert.equal(state.pendingAttachments.length, 1)
  assert.equal(state.pendingAttachments[0].file, image)
  assert.equal(state.pendingAttachments[0].kind, 'image')
  assert.equal(state.composerError, '')
  assert.equal(f.requests.length, 0, 'Pasting must not prepare, upload or send')
  const transferData = new Map<string, string>()
  const transfer = { get types() { return [...transferData.keys()] }, effectAllowed: 'none', dropEffect: 'none',
    setData(type: string, value: string) { transferData.set(type, value) }, getData(type: string) { return transferData.get(type) ?? '' } }
  const release = startFileReferenceDrag(transfer, 'http://fixture/projects/a', { kind: 'local', displayPath: '/fixture' }, 'notes.txt', 'file')!
  state.handleAttachmentDrop({ dataTransfer: transfer, preventDefault() {}, stopPropagation() {} })
  release()
  assert.equal(state.contextItems.length, 0)
  assert.match(state.composerError, /File and folder context is unavailable/)
  assert.equal(state.pendingAttachments.length, 1)
  await paste([new File(['sound'], 'sound.WAV'), new File(['video'], 'clip.mp4')])
  assert.equal(state.pendingAttachments.length, 3)
  const sending = state.sendMessage()
  await settle()
  if (draft) {
    assert.deepEqual(f.requests.filter(request => /\/(remote|upload|send)$/.test(request.path)).map(request => request.path), ['/projects/a/api/sessions/remote'])
    f.requests[0].finish({ sessionId: 'web:chat-prepared-remote', chatId: 'chat-prepared-remote', workdir: { version: 2, nodeId: 'fixture-child', workdirId: 'opaque' } })
    await settle()
  }
  const upload = f.requests.find(request => request.path.endsWith('/upload'))!
  assert.ok(upload)
  assert.equal(f.requests.some(request => request.path.endsWith('/send')), false, 'Send waits for completed Main upload')
  assert.equal(upload.body, image, 'large original is the stream body, not a multipart field')
  const paths = ['/fixture/main/uploads/clipboard.png', '/fixture/main/uploads/sound.WAV', '/fixture/main/uploads/clip.mp4']
  // The upload pool starts two files at a time. Let a worker pick up the third.
  for (const [index, path] of paths.entries()) {
    const next = f.requests.filter(request => request.path.endsWith('/upload'))[index]
    assert.ok(next)
    if (index > 0) assert.equal((next.body as FormData).get('chatId'), draft ? 'chat-prepared-remote' : root.slice(4))
    next.finish({ path })
    await flush()
  }
  await settle()
  const send = f.requests.find(request => request.path.endsWith('/send'))!
  assert.ok(send)
  assert.deepEqual(JSON.parse(send.body as string).media, paths)
  send.finish({ chatId: draft ? 'chat-prepared-remote' : root.slice(4), requestId: 'fixture-send' })
  await sending
  assert.equal(state.pendingAttachments.length, 0)
})


test('workflow references are captured as independent send JSON, rejected drafts retain them, and retries never drift', async t => {
  const f = fixture(t, true)
  const state = f.mount('a', '').state()
  const item = { label: 'Historic flow · source · r2', reference: { kind: 'workflow', projectId: 'a', workflowId: 'flow', revision: 2, runId: 'old-run', selector: { kind: 'source' } } }
  assert.equal(state.appendInputReference(item), 'added')
  assert.equal(state.appendInputReference(item), 'duplicate')
  assert.equal(state.appendInputReference({ ...item, reference: { ...item.reference, projectId: 'b' } }), 'unavailable')
  state.inputText = ''
  assert.equal(state.canSend, true, 'reference-only ordinary sends are enabled')
  const sending = state.sendMessage(undefined, { queue: true })
  await settle()
  const send = f.requests.find(request => request.path.endsWith('/send'))!
  assert.ok(send)
  const payload = JSON.parse(send.body as string)
  assert.deepEqual(payload.references, [item.reference])
  assert.equal(payload.delivery, 'queue')
  assert.equal(payload.media, undefined)
  assert.equal(payload.content, '')
  item.reference.revision = 8
  assert.equal(payload.references[0].revision, 2, 'selection edits cannot mutate a captured wire reference')
  send.finish({ error: 'invalid_reference' }, 409)
  await sending
  assert.equal(state.inputReferences.length, 1, 'server resolution failure retains the chip')
  assert.match(state.composerError, /Could not send/)
  const again = state.sendMessage()
  await settle()
  const second = f.requests.filter(request => request.path.endsWith('/send'))[1]!
  assert.equal(JSON.parse(second.body as string).references[0].revision, 2)
  second.finish({ chatId: state.activeSessionId.slice(4), requestId: 'refs-admitted' })
  await again
  assert.equal(state.inputReferences.length, 0)
  state.appendInputReference({ ...item, reference: { ...item.reference, revision: 9 } })
  state.requestControls.clear()
  state.streaming = false
  const retrying = state.sendMessage(undefined, { retry: true, retryContent: 'frozen fallback' })
  await settle()
  const third = f.requests.filter(request => request.path.endsWith('/send'))[2]!
  assert.ok(third)
  assert.equal(JSON.parse(third.body as string).references, undefined)
  third.finish({ chatId: state.activeSessionId.slice(4), requestId: 'retry-admitted' })
  await retrying
  assert.equal(state.inputReferences.length, 1, 'ordinary retry leaves the next draft untouched')
})

test('commands and question answers cannot silently drop workflow references', async t => {
  const f = fixture(t, true), state = f.mount('a').state()
  state.appendInputReference({ label: 'Flow', reference: { kind: 'workflow', projectId: 'a', workflowId: 'flow', revision: 1 } })
  state.inputText = '/help'
  await state.sendMessage()
  assert.match(state.composerError, /Remove workflow references/)
  assert.equal(f.requests.length, 0)
  state.sessionStages = { [root]: 'waiting' }
  state.handleYieldRequest({ kind: 'input', id: 'ref-answer', sessionId: root, question: 'Which?', recipient: { kind: 'user', sessionId: root }, origin: { physicalId: 'root-0' }, createdAt: new Date().toISOString(), deadline: null })
  state.inputText = 'answer'
  await state.sendMessage()
  assert.match(state.composerError, /Remove workflow references/)
  assert.equal(f.requests.length, 0)
  assert.equal(state.inputReferences.length, 1)
})


test('sidebar tab replacement uses live idle state and preserves unsent composer content and waits', t => {
  const f = fixture(t, true)
  const state = f.mount('a', root).state()
  assert.equal(state.canReplaceSidebarTab(), false, 'unknown activity stays open')
  state.inputText = ''
  state.sessionStages = { [root]: 'idle' }
  assert.equal(state.canReplaceSidebarTab(), true)
  state.inputText = 'unsent draft'
  assert.equal(state.canReplaceSidebarTab(), false)
  state.inputText = ''
  state.contextItems = [{ path: '/fixture', name: 'fixture', kind: 'file' }]
  assert.equal(state.canReplaceSidebarTab(), false)
  state.contextItems = []
  state.inputReferences = [{ reference: { kind: 'workflow', projectId: 'a', workflowId: 'fixture' } }]
  assert.equal(state.canReplaceSidebarTab(), false)
  state.inputReferences = []
  for (const stage of ['waiting', 'waiting-for-call', 'llm', 'pending', 'rate-limit']) {
    state.sessionStages = { [root]: stage }
    assert.equal(state.canReplaceSidebarTab(), false, stage)
  }
})


for (const sessionId of [root, task]) test(`generation stays out of ${sessionId} history and request state`, async t => {
  const f = fixture(t, false, true)
  const state = f.mount('a', sessionId).state()
  state.allSessions = graph().sessions
  const load = sessionId === root ? state.loadDirectChat() : state.loadReadonlySession()
  const sub = f.subscriptions.find(item => item.kind === 'chat' && !item.closed)!
  const preview = { turnId: 'turn', responseId: 'turn:0', attemptId: 'first', sequence: 1, startedAt: 1000, text: 'Partial', summary: '', tools: [] }
  const topic = { kind: 'chat', projectId: 'a', sessionId } as const
  const snapshot = { chat: { chatId: sessionId.slice(4), currentPhysicalId: 'segment', history: [{ role: 'user', content: 'Prompt' }] }, inputDelivery: [], generation: preview }
  sub.observer.conversationSnapshot!(snapshot)
  await load
  const before = state.currentRequest
  const refreshes = f.refreshRequests()
  const event = (payload: Record<string, unknown>) => sub.observer.event({ type: 'event', version: 1, cursor: 'fixture:1', topic, payload })
  const container = { scrollTop: 100, scrollHeight: 2400, clientHeight: 500, querySelectorAll: () => [] }
  state.messagesContainer = container
  state.browseHistory()
  event({ event: 'generation', kind: 'reset' })
  assert.equal(state.generationFeed.current.value, null)
  event({ event: 'generation', kind: 'snapshot', preview })
  event({ event: 'generation', kind: 'delta', preview: { ...preview, sequence: 2, text: ' draft' } })
  sub.observer.conversationSnapshot!({ ...snapshot, generation: null }, -1)
  await Vue.nextTick()
  await Vue.nextTick()
  assert.equal(container.scrollTop, 100)
  assert.equal(state.generationFeed.current.value.text, 'Partial draft')
  assert.equal(f.refreshRequests(), refreshes)
  assert.equal(state.currentRequest, before)
  assert.equal(state.streamContent, '')
  assert.equal(state.inputText, 'Keep this exact unsent draft')
  assert.deepEqual(state.messages.map((message: { content: string }) => message.content), ['Prompt'])
  const key = state.allPresentationRows.at(-1).msg.timelineKey
  event({ event: 'generation', kind: 'clear', sequence: 3, committed: true, attemptId: preview.attemptId, responseId: preview.responseId })
  await Vue.nextTick()
  assert.equal(state.allPresentationRows.at(-1).msg.liveView, 'draft')
  event({ event: 'response', content: 'Authoritative', done: true })
  if (sessionId === task) {
    assert.equal(state.generationFeed.current.value.text, 'Partial draft')
    sub.observer.conversationSnapshot!({ ...snapshot, generation: null, chat: { ...snapshot.chat,
      history: [...snapshot.chat.history, { role: 'assistant', content: 'Authoritative' }] } })
    await settle()
  } else assert.equal(state.allPresentationRows.at(-1).msg.timelineKey, key)
  assert.equal(state.generationFeed.current.value, null)
  assert.deepEqual(state.messages.map((message: { content: string }) => message.content), ['Prompt', 'Authoritative'])
  state.disconnectEventStream()
  sub.observer.conversationSnapshot!(snapshot)
  event({ event: 'generation', kind: 'snapshot', preview })
  assert.equal(state.generationFeed.current.value, null)
})

test('terminal event replaces transient output with persisted socket history without a resend', async t => {
  const f = fixture(t, false, true)
  const state = f.mount('a').state()
  const load = state.loadDirectChat()
  const sub = f.subscriptions.find(item => item.kind === 'chat' && !item.closed)!
  const user = { role: 'user', content: 'Synthetic question' }
  const snapshot = (...history: unknown[]) => sub.observer.conversationSnapshot!({
    chat: { chatId: root.slice(4), currentPhysicalId: 'segment', history }, inputDelivery: [],
  })
  snapshot(user)
  await load
  assert.equal(state.canResend, true)
  const topic = { kind: 'chat', projectId: 'a', sessionId: root } as const
  sub.observer.event({ type: 'event', version: 1, cursor: 'fixture:1', topic, requestId: 'synthetic-request',
    payload: { event: 'response', content: 'Transient output' } })
  sub.observer.event({ type: 'event', version: 1, cursor: 'fixture:2', topic, requestId: 'synthetic-request',
    payload: { event: 'turn_finished', done: true, status: 'completed', turnId: 'turn' } })
  assert.equal(f.refreshRequests(), 1)
  snapshot(user, { role: 'assistant', content: 'Persisted answer' })
  await settle()
  assert.deepEqual(state.messages.map((message: { content: string }) => message.content), ['Synthetic question', 'Persisted answer'])
  assert.equal(state.canResend, false)
  assert.equal(f.requests.filter(request => /\/(chat\/session|input-delivery)$/.test(request.path)).length, 0)
})


test('socket ACK queued during older HTTP paging applies after that page without losing its prefix', async t => {
  const f = fixture(t, false, true)
  const state = f.mount('a').state()
  const initialLoad = state.loadDirectChat()
  const sub = f.subscriptions.find(item => item.kind === 'chat' && !item.closed)!
  const older = { role: 'user', content: 'Earlier page' }
  const prompt = { role: 'user', content: 'Synthetic question' }
  const answer = { role: 'assistant', content: 'Persisted during paging' }
  const body = (historyStart: number, history: unknown[]) => ({
    chatId: root.slice(4), currentPhysicalId: 'segment', previousPhysicalId: null, segmentIndex: 0, historyStart, history,
    systemPrompt: '', tools: [], commandResults: [], decisionRecords: [],
  })
  sub.observer.conversationSnapshot!({ chat: body(1, [prompt]), inputDelivery: [] })
  await initialLoad
  const prepend = state.prependOlderSegment()
  const findRead = async (suffix: string, index = 0) => {
    const deadline = Date.now() + 2000
    const match = () => f.requests.filter(request => request.path.endsWith(suffix))[index]
    while (!match() && Date.now() < deadline) await settle()
    const request = match()
    assert.ok(request, suffix)
    return request
  }
  const page = await findRead('/chat/session')
  const revision = (tag: string, history: unknown[]) => ({ revision: tag.repeat(64), historyRevision: tag.repeat(64),
    metadataVersions: Object.fromEntries(['systemPrompt', 'tools', 'commandResults', 'decisionRecords'].map(field => [field, 'c'.repeat(64)])),
    data: body(0, history),
  })
  sub.observer.conversationSnapshot!({ chat: body(0, [older, prompt, answer]), inputDelivery: [] })
  sub.observer.event({ type: 'event', version: 1, cursor: 'fixture:1', topic: { kind: 'chat', projectId: 'a', sessionId: root },
    payload: { event: 'conversation_history_changed' } })
  assert.equal(f.refreshRequests(), 1, 'An ACK queued behind paging cannot cover a later invalidation')
  assert.equal(state.messages.some((message: { content: string }) => message.content === answer.content), false)
  page.finish(revision('a', [older, prompt]))
  assert.equal(f.requests.filter(request => request.path.endsWith('/input-delivery')).length, 0, 'Paging reuses the independent ordered delivery snapshot')
  await prepend
  assert.deepEqual(state.messages.map((message: { content: string }) => message.content), [older.content, prompt.content, answer.content])
  assert.equal(state.canResend, false)
  assert.equal(f.requests.filter(request => request.path.endsWith('/chat/session')).length, 1)

  // A refresh error falls back once through the same HTTP window, rather
  // than bouncing through reset and immediately reopening the socket read.
  sub.observer.conversationRefreshFailed!()
  const fallback = await findRead('/chat/session', 1)
  const corrected = { role: 'assistant', content: 'Recovered from HTTP' }
  fallback.finish(revision('d', [older, prompt, corrected]))
  ;(await findRead('/input-delivery')).finish([])
  await settle()
  assert.deepEqual(state.messages.map((message: { content: string }) => message.content), [older.content, prompt.content, corrected.content])
  assert.equal(f.requests.filter(request => request.path.endsWith('/chat/session')).length, 2)
  assert.equal(f.refreshRequests(), 1)
})


test('background direct refresh reopens the existing socket instead of immediately reading HTTP', async t => {
  const f = fixture(t, false, true)
  const state = f.mount('a').state()
  const initial = state.loadDirectChat()
  const sub = f.subscriptions.find(item => item.kind === 'chat' && !item.closed)!
  const snapshot = (content: string) => sub.observer.conversationSnapshot!({
    chat: { chatId: root.slice(4), currentPhysicalId: 'segment', historyStart: 0,
      history: [{ role: 'assistant', content }] }, inputDelivery: [],
  })
  snapshot('Initial')
  await initial
  const refreshed = state.loadDirectChat(true)
  await settle()
  assert.equal(f.refreshRequests(), 1)
  assert.equal(f.requests.filter(request => /\/(chat\/session|input-delivery)$/.test(request.path)).length, 0)
  snapshot('Socket refresh')
  await refreshed
  assert.deepEqual(state.messages.map((message: { content: string }) => message.content), ['Socket refresh'])
  assert.equal(f.requests.filter(request => /\/(chat\/session|input-delivery)$/.test(request.path)).length, 0)
})

test('expanded socket history retains HTTP window but reuses socket input delivery', async t => {
  const f = fixture(t, false, true)
  const state = f.mount('a').state()
  const initial = state.loadDirectChat()
  const sub = f.subscriptions.find(item => item.kind === 'chat' && !item.closed)!
  const body = (historyStart: number, contents: string[]) => ({ chatId: root.slice(4), currentPhysicalId: 'segment',
    previousPhysicalId: null, segmentIndex: 0, systemPrompt: '', tools: [], commandResults: [], decisionRecords: [],
    historyStart, history: contents.map(content => ({ role: 'assistant', content })) })
  sub.observer.conversationSnapshot!({ chat: body(0, ['Earlier', 'Recent']), inputDelivery: [] })
  await initial
  sub.observer.conversationSnapshot!({ chat: body(1, ['Updated tail']), inputDelivery: [] })
  const deadline = Date.now() + 2000
  while (!f.requests.some(request => request.path.endsWith('/chat/session')) && Date.now() < deadline) await settle()
  const read = f.requests.find(request => request.path.endsWith('/chat/session'))
  assert.ok(read)
  read.finish({ revision: 'a'.repeat(64), historyRevision: 'b'.repeat(64),
    metadataVersions: Object.fromEntries(['systemPrompt', 'tools', 'commandResults', 'decisionRecords'].map(field => [field, 'c'.repeat(64)])),
    data: body(0, ['Earlier', 'Updated tail']) })
  await settle()
  assert.deepEqual(state.messages.map((message: { content: string }) => message.content), ['Earlier', 'Updated tail'])
  assert.equal(f.requests.filter(request => request.path.endsWith('/input-delivery')).length, 0)
})

test('older paging during a disconnected socket revalidates independent delivery over HTTP', async t => {
  const f = fixture(t, false, true)
  const state = f.mount('a').state()
  const initial = state.loadDirectChat()
  const sub = f.subscriptions.find(item => item.kind === 'chat' && !item.closed)!
  const body = (historyStart: number) => ({ chatId: root.slice(4), currentPhysicalId: 'segment', previousPhysicalId: null,
    segmentIndex: 0, systemPrompt: '', tools: [], commandResults: [], decisionRecords: [], historyStart,
    history: [{ role: 'assistant', content: 'History' }] })
  sub.observer.conversationSnapshot!({ chat: body(1), inputDelivery: [] })
  await initial
  f.disconnectSocket()
  const paging = state.prependOlderSegment()
  await settle()
  f.requests.find(request => request.path.endsWith('/chat/session'))!.finish({
    revision: 'd'.repeat(64), historyRevision: 'd'.repeat(64),
    metadataVersions: Object.fromEntries(['systemPrompt', 'tools', 'commandResults', 'decisionRecords'].map(field => [field, 'c'.repeat(64)])),
    data: body(0),
  })
  await settle()
  const delivery = f.requests.find(request => request.path.endsWith('/input-delivery'))
  assert.ok(delivery, 'Disconnected WS cannot vouch for a cached delivery snapshot')
  delivery.finish([])
  await paging
  assert.equal(state.messages[0]?.content, 'History')
})

test('local draft send and socket snapshot populate currentWorkdir so image paste succeeds without stale remote error', async t => {
  const f = fixture(t, true, true)
  const draftState = f.mount('a', '').state()
  const sending = draftState.sendMessage()
  await settle()
  assert.equal(draftState.currentWorkdir?.kind, 'local')
  assert.equal(draftState.canAttachFiles, true)
  f.requests.find(request => request.path.endsWith('/send'))!.finish({
    chatId: draftState.activeSessionId.slice(4), requestId: 'draft-send',
  })
  await sending
  const image = new File(['synthetic image'], 'screenshot.png', { type: 'image/png' })
  await draftState.handleComposerPaste({ clipboardData: { files: [image], getData: () => '' }, preventDefault() {} })
  assert.equal(draftState.pendingAttachments.length, 1)
  assert.equal(draftState.composerError, '')

  const existing = f.mount('a').state()
  assert.equal(existing.canAttachFiles, false)
  await existing.handleComposerPaste({ clipboardData: { files: [image], getData: () => '' }, preventDefault() {} })
  assert.match(existing.composerError, /cannot receive file attachments/)
  assert.doesNotMatch(existing.composerError, /remote workspace/)
  const load = existing.loadDirectChat()
  const sub = f.subscriptions.findLast(item => item.kind === 'chat' && !item.closed)!
  sub.observer.conversationSnapshot!({
    chat: { chatId: root.slice(4), currentPhysicalId: 'segment', historyStart: 0, history: [] },
    inputDelivery: [],
    details: {
      sessionId: root, name: 'Fixture', usage: null, usageScope: 'session',
      workdir: { kind: 'local', displayPath: 'C:\\fixture' },
      context: { usedTokens: null, windowTokens: null },
    },
  })
  await load
  assert.equal(existing.currentWorkdir?.kind, 'local')
  assert.equal(existing.canAttachFiles, true)
  await existing.handleComposerPaste({ clipboardData: { files: [image], getData: () => '' }, preventDefault() {} })
  assert.equal(existing.pendingAttachments.length, 1)
  assert.equal(existing.composerError, '')
})

test('WS activity push settles requestBusy after stop even when turn_finished was missed', async t => {
  const f = fixture(t, true, true)
  const state = f.mount('a').state()
  const summarySub = f.subscriptions.find(item => item.kind === 'session-summary' && !item.closed)!
  const stagesSub = f.subscriptions.find(item => item.kind === 'session-stages' && !item.closed)!
  const sessionsSub = f.subscriptions.find(item => item.kind === 'sessions' && !item.closed)!

  // Seed initial WS projections (no HTTP readRevision increments).
  summarySub.observer.projectionSnapshot!({ event: 'snapshot', revision: 's1', data: graph() })
  stagesSub.observer.projectionSnapshot!({
    event: 'snapshot', revision: 'a1',
    data: { activity: { [root]: { stage: 'idle', waitingForCall: false, activeRequestId: null, recovery: null } } },
  })
  await settle()

  // User sends a message; server admits it and starts working.
  state.inputText = 'Oops wrong message'
  const sending = state.sendMessage()
  await settle()
  const sendReq = f.requests.find(request => request.path.endsWith('/send'))!
  sendReq.finish({ chatId: root.slice(4), requestId: 'req-stop-1' })
  await sending
  assert.equal(state.requestBusy, true)

  // WS pushes working activity for this request.
  sessionsSub.observer.event({
    type: 'event', version: 1, cursor: 'fixture:1', topic: { kind: 'sessions', projectId: 'a' },
    payload: { event: 'activity', sessionId: root, activity: { stage: 'llm', waitingForCall: false, activeRequestId: 'req-stop-1', recovery: null } },
  })
  await settle()
  assert.equal(state.requestBusy, true)

  // User clicks Stop; server acknowledges cancel as 'requested'.
  const stopping = state.stopCurrentRequest()
  await settle()
  const cancelReq = f.requests.find(request => request.path.endsWith('/cancel'))!
  cancelReq.finish({ sessionId: root, status: 'requested' })
  await settle()

  // Turn aborts on Main and WS pushes settled activity + recovery, but chat
  // turn_finished is missed (or arrives out of order / dropped).
  const settledSnapshot = {
    event: 'snapshot', revision: 'a2',
    data: { activity: { [root]: {
      stage: 'idle', waitingForCall: false, activeRequestId: null,
      recovery: { id: 'turn-stopped', reason: 'stopped', userInvolved: true, pendingToolCalls: 0 },
    } } },
  }
  stagesSub.observer.projectionSnapshot!(settledSnapshot)
  await stopping
  await settle()

  assert.equal(state.requestBusy, false, 'composer must leave busy state after WS settled activity')
  assert.equal(state.streaming, false)
  assert.equal(state.currentRequest?.state.phase, 'finished')
  assert.equal(state.currentRecovery?.reason, 'stopped')
})

test('stop during fast cancel settles requestBusy when WS stages refresh confirms idle without prior working stage', async t => {
  const f = fixture(t, true, true)
  const state = f.mount('a').state()
  const summarySub = f.subscriptions.find(item => item.kind === 'session-summary' && !item.closed)!
  const stagesSub = f.subscriptions.find(item => item.kind === 'session-stages' && !item.closed)!

  summarySub.observer.projectionSnapshot!({ event: 'snapshot', revision: 's1', data: graph() })
  stagesSub.observer.projectionSnapshot!({
    event: 'snapshot', revision: 'a1',
    data: { activity: { [root]: { stage: 'idle', waitingForCall: false, activeRequestId: null, recovery: null } } },
  })
  await settle()

  state.inputText = 'Fast stop message'
  const sending = state.sendMessage()
  await settle()
  f.requests.find(request => request.path.endsWith('/send'))!.finish({ chatId: root.slice(4), requestId: 'req-stop-fast' })
  await sending
  assert.equal(state.requestBusy, true)

  // Click Stop before any working activity event reached the client.
  // Cancel returns 409 because the turn already stopped (or race with unwind);
  // stopCurrentRequest() then triggers refreshSessionActivity() over WS.
  const stopping = state.stopCurrentRequest()
  await settle()
  f.requests.find(request => request.path.endsWith('/cancel'))!.finish({ error: 'request_not_active' }, 409)
  await settle()
  assert.equal(state.currentRequest?.state.stopping, false)
  assert.equal(state.requestBusy, true)

  // WS projection refresh returns the authoritative settled idle snapshot.
  stagesSub.observer.projectionSnapshot!({
    event: 'snapshot', revision: 'a2',
    data: { activity: { [root]: { stage: 'idle', waitingForCall: false, activeRequestId: null, recovery: null } } },
  })
  await stopping
  await settle()

  assert.equal(state.requestBusy, false, 'WS activity refresh after stop must settle busy state')
  assert.equal(state.streaming, false)
  assert.equal(state.currentRequest?.state.phase, 'finished')
})

for (const kind of ['scratch', 'folder']) test(`${kind} draft survives delayed mount and socket readiness, then reconciles only post-admission history`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ready = Promise.withResolvers<void>()
  const f = fixture(t, true, true, { mountHooks: true, chatReady: () => ready.promise })
  const folder = kind === 'folder' ? { id: 'local', name: 'Local', path: '/fixture', createdAt: '2026-01-01T00:00:00Z' } : undefined
  const view = f.mount('a', '', folder)
  const state = view.state()
  state.messages = []
  const content = state.inputText = `First ${kind} message`
  const sending = state.sendMessage()
  if (folder) {
    const prepare = f.requests.find(request => request.path.endsWith('/folders/local/sessions'))
    assert.ok(prepare)
    prepare.finish({ chatId: 'chat-folder', sessionId: 'web:chat-folder' })
  }
  await flush()
  const id = state.activeSessionId
  assert.match(id, /^web:chat-/)
  assert.equal(view.props.sessionId, id, 'prepared promoted the managed draft in place')
  const chat = f.subscriptions.find(item => item.kind === 'chat' && !item.closed)!
  assert.ok(chat)
  const reads = () => f.requests.filter(request => request.path.endsWith('/chat/session'))
  const sends = () => f.requests.filter(request => request.path.endsWith('/chat/send'))
  const snapshot = (history: unknown[]) => chat.observer.conversationSnapshot!({
    chat: { chatId: id.slice(4), currentPhysicalId: 'segment', historyStart: 0, history }, inputDelivery: [],
  })
  // Completing the initial mount read must not re-select the promoted prop.
  f.subscriptions.find(item => item.kind === 'session-summary')!.observer.projectionSnapshot!({
    event: 'snapshot', revision: 'initial', data: { sessions: folder ? [{ sessionId: id, mode: 'session' }] : [] },
  })
  await flush()
  assert.equal(state.mounted, true)
  assert.equal(chat.closed, false)
  assert.equal(state.submittingMessage, true)
  assert.equal(sends().length, 0)
  if (folder) snapshot([])
  else chat.observer.conversationRefreshFailed!()
  ready.resolve()
  await flush()
  await flushHistory(t)
  assert.equal(reads().length, 0, 'no pre-admission fallback to a potentially missing session')
  assert.deepEqual(view.deleted, [])
  assert.equal(sends().length, 1)
  const send = sends()[0]!
  assert.equal(send.signal.aborted, false)
  assert.equal(JSON.parse(send.body as string).content, content)
  send.finish({ chatId: id.slice(4), requestId: 'first' })
  await sending
  await flushHistory(t)
  assert.equal(state.activeSessionId, id)
  assert.equal(state.sessionReadable, true)
  assert.equal(state.messages.length, 1)
  assert.equal(state.messages[0].requestId, 'first', 'the pre-admission snapshot cannot erase the optimistic prompt')
  if (folder) {
    assert.equal(reads().length, 0)
    assert.equal(f.refreshRequests(), 1, 'request a fresh snapshot instead of consuming the empty folder')
    snapshot([{ role: 'user', content }, { role: 'assistant', content: 'Saved answer' }])
    await flush()
    assert.deepEqual(state.messages.map((m: { content: string }) => m.content), [content, 'Saved answer'])
    assert.deepEqual(view.deleted, [])
  } else {
    assert.equal(reads().length, 1, 'drain the deferred fallback after admission')
    reads()[0]!.finish({ error: 'session_not_found' }, 404)
    await flush()
    assert.deepEqual(view.deleted, [id], 'a real post-admission deletion must still release the tab')
    assert.equal(state.activeSessionId, '')
  }
  assert.equal(sends().length, 1)
})

test('failed socket readiness keeps the unsent scratch composer and retries the same ID once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let online = false
  const f = fixture(t, true, true, { chatReady: async () => { if (!online) throw new Error('Offline') } })
  const view = f.mount('a', '')
  const state = view.state()
  await state.sendMessage()
  const id = state.activeSessionId
  assert.match(id, /^web:chat-/)
  assert.equal(state.inputText, 'Keep this exact unsent draft')
  assert.equal(state.composerError, 'Offline')
  assert.equal(state.requestBusy, false)
  t.mock.timers.tick(10_000) // bounded initial snapshot timeout
  await flushHistory(t)
  assert.equal(f.requests.some(request => /\/chat\/(send|session)$/.test(request.path)), false)
  online = true
  const retry = state.sendMessage()
  await flush()
  const sends = f.requests.filter(request => request.path.endsWith('/send'))
  assert.equal(sends.length, 1)
  assert.equal(JSON.parse(sends[0]!.body as string).chatId, id.slice(4))
  sends[0]!.finish({ chatId: id.slice(4), requestId: 'retry' })
  await retry
  await flushHistory(t)
  assert.equal(state.sessionReadable, true)
  assert.equal(f.refreshRequests(), 1)
  assert.deepEqual(view.deleted, [])
})

test('a failed scratch send keeps deferred fallback until session discovery, even after reactivation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(t, true, true, { mountHooks: true })
  const view = f.mount('a', '')
  const state = view.state()
  const summary = f.subscriptions.find(item => item.kind === 'session-summary')!.observer
  summary.projectionSnapshot!({ event: 'snapshot', revision: 'before', data: graph() })
  await flush()
  const sending = state.sendMessage()
  await flush()
  const id = state.activeSessionId
  f.subscriptions.find(item => item.kind === 'chat')!.observer.conversationRefreshFailed!()
  f.requests.find(request => request.path.endsWith('/send'))!.finish({ error: 'rejected' }, 503)
  await sending
  await flushHistory(t)
  const reads = () => f.requests.filter(request => request.path.endsWith('/chat/session'))
  assert.equal(reads().length, 0)
  assert.equal(state.sessionReadable, false)
  assert.equal(state.inputText, 'Keep this exact unsent draft')
  view.props.visible = false
  await Vue.nextTick()
  view.props.visible = true
  await Vue.nextTick()
  f.subscriptions.find(item => item.kind === 'chat' && !item.closed)!.observer.conversationRefreshFailed!()
  await flushHistory(t)
  assert.equal(reads().length, 0)
  assert.deepEqual(view.deleted, [])
  // Main can prepare the session and then reject admission. Once the graph
  // confirms that, even this failed send must not hide a subsequent deletion.
  f.subscriptions.find(item => item.kind === 'session-summary' && !item.closed)!.observer.projectionSnapshot!({
    event: 'snapshot', revision: 'after', data: { sessions: [{ sessionId: id, mode: 'session' }] },
  })
  await flushHistory(t)
  assert.equal(state.sessionReadable, true)
  assert.equal(reads().length, 1)
  reads()[0]!.finish({ error: 'session_not_found' }, 404)
  await flush()
  assert.deepEqual(view.deleted, [id])
})

test('a real history 404 is not swallowed by a concurrent existing-session send', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(t, true)
  const view = f.mount('a')
  const state = view.state()
  const sending = state.sendMessage()
  await flush()
  const send = f.requests.find(request => request.path.endsWith('/send'))!
  assert.equal(send.signal.aborted, false)
  const loading = state.loadCurrentSession()
  await flushHistory(t)
  f.requests.find(request => request.path.endsWith('/chat/session'))!.finish({ error: 'session_not_found' }, 404)
  await loading
  assert.deepEqual(view.deleted, [root])
  assert.equal(state.activeSessionId, '')
  assert.equal(send.signal.aborted, true)
  send.finish({ error: 'gone' }, 404)
  await sending
  assert.equal(state.activeSessionId, '')
})

for (const submission of ['rejected send', 'question answer', 'inline answer']) test(`${submission} drains one deferred history fallback on settlement`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(t, true, true)
  const state = f.mount('a').state()
  state.connectEventStream(root.slice(4))
  const chat = f.subscriptions.find(item => item.kind === 'chat')!.observer
  const answer = Promise.withResolvers<boolean>()
  if (submission !== 'rejected send') {
    state.sessionStages = { [root]: 'waiting' }
    state.handleYieldRequest({ kind: 'input', id: 'question', sessionId: root, question: 'Which path?',
      recipient: { kind: 'user', sessionId: root }, origin: { physicalId: 'root-0', toolCallId: 'ask' },
      ...(submission === 'inline answer' ? { questions: [{ content: 'Which path?', options: ['A', 'B'] }] } : {}),
      createdAt: new Date().toISOString(), deadline: null })
    state.yieldQuestion = submission === 'inline answer' ? { submitRound: () => answer.promise } : { submitCustom: () => answer.promise }
  }
  state.inputText = 'My answer'
  const sending = state.sendMessage()
  await flush()
  assert.equal(state.submittingMessage, true)
  chat.conversationRefreshFailed!()
  chat.event({ type: 'event', cursor: 'fixture:1', topic: { kind: 'chat', projectId: 'a', sessionId: root },
    payload: { event: 'conversation_history_changed' } })
  const reads = () => f.requests.filter(request => request.path.endsWith('/chat/session'))
  await flushHistory(t)
  assert.equal(reads().length, 0)
  if (submission === 'rejected send') f.requests.find(request => request.path.endsWith('/send'))!.finish({ error: 'rejected' }, 503)
  else answer.resolve(submission === 'question answer')
  await sending
  await flushHistory(t)
  assert.equal(reads().length, 1)
  assert.equal(state.submittingMessage, false)
  if (submission !== 'question answer') assert.equal(state.inputText, 'My answer')
  reads()[0]!.finish({ revision: 'a'.repeat(64), historyRevision: 'b'.repeat(64),
    metadataVersions: Object.fromEntries(['systemPrompt', 'tools', 'commandResults', 'decisionRecords'].map(field => [field, 'c'.repeat(64)])),
    data: { chatId: root.slice(4), currentPhysicalId: 'segment', previousPhysicalId: null, segmentIndex: 0, historyStart: 0,
      history: [{ role: 'assistant', content: 'Recovered history' }], systemPrompt: '', tools: [], commandResults: [], decisionRecords: [] },
  })
  await flush()
  f.requests.find(request => request.path.endsWith('/input-delivery'))!.finish([])
  await flushHistory(t)
  assert.equal(state.messages[0].content, 'Recovered history')
  assert.equal(reads().length, 1)
  assert.equal(f.requests.filter(request => request.path.endsWith('/send')).length, submission === 'rejected send' ? 1 : 0)
})

// Exercise actual live-client dispatch/ACK ordering. Only the transport and
// unrelated project projections are stubbed; the chat subscription stays live.
async function openHistory(t: TestContext, sessionId = root, cold = false) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const topic = { kind: 'chat', projectId: 'a', sessionId } as const
  const sent: Array<{ type: string; id: number; conversations?: unknown[] }> = []
  const socket = Object.assign(new EventTarget(), {
    send(text: string) { sent.push(JSON.parse(text)) }, close() {},
  })
  const chatClient = createLiveClient('http://fixture/projects/a', { socket: () => socket, ticket: async () => [] })
  t.after(() => chatClient.dispose())
  let sequence = 0
  const frame = (value: object) => socket.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({ cursor: `00000000-0000-4000-8000-000000000000:${++sequence}`, ...value }),
  }))
  if (!cold) {
    const ready = chatClient.subscribe({ kind: 'projects' }, { event() {}, reset() {} }).ready()
    t.mock.timers.tick(0)
    await flush()
    socket.dispatchEvent(new Event('open'))
    frame({ type: 'subscribed', id: sent.shift()!.id, conversationOpen: true,
      added: [{ topic: { kind: 'projects' }, reason: 'initial' }], removed: [], rejected: [] })
    await ready
  }
  const f = fixture(t, true, !cold, { chatClient })
  const state = f.mount('a', sessionId).state()
  state.allSessions = graph().sessions
  const load = sessionId === root ? state.loadDirectChat() : state.loadReadonlySession()
  t.mock.timers.tick(0)
  if (cold) { await flush(); socket.dispatchEvent(new Event('open')) }
  const ack = (index: number, history: unknown[], inputDelivery: unknown[] = [], historyStart = 0) => {
    const command = sent[index]
    assert.equal(command?.type, 'openConversation')
    assert.deepEqual(command.conversations, [topic])
    frame({ type: 'subscribed', id: command.id, conversationOpen: true,
      added: index ? [] : [{ topic, reason: 'initial' }], removed: [], rejected: [],
      conversations: [{ topic, data: { inputDelivery,
        chat: { chatId: sessionId.replace(/^web:/, ''), currentPhysicalId: 'segment', historyStart, history } } }],
    })
  }
  const invalidate = () => frame({ type: 'event', topic, payload: { event: 'conversation_history_changed' } })
  return { ...f, state, sent, ack, invalidate, chatClient, topic, frame, load }
}

async function openGroup(t: TestContext, start = 3, visible = HISTORY_INITIAL_WINDOW_SIZE) {
  const id = 'qq:group-synthetic'
  const f = await openHistory(t, id)
  f.state.allSessions = [{ sessionId: id, mode: 'session' }]
  const history = Array.from({ length: visible + start }, (_, i) => ({ role: 'user', content: `row-${i}` }))
  const reads = () => f.requests.filter(request => request.path.endsWith(`/sessions/${encodeURIComponent(id)}`))
  const result = (index: number, messages = history, physical = 'segment', commandResults: unknown[] = []) => {
    const { query } = reads()[index]!
    assert.equal(query.get('historyWindow'), 'recent')
    assert.equal(query.get('shallow'), 'true')
    const window = recentHistoryWindow(messages, query, physical)
    return readonlyHistorySnapshot({ key: id, currentPhysicalId: physical, segmentIndex: physical === 'segment' ? 0 : 1,
      previousPhysicalId: physical === 'segment' ? null : 'segment', total: messages.length, historyStart: window.start,
      messages: window.messages, commandResults, decisionRecords: [] }, query)
  }
  f.ack(0, history.slice(start), [], start)
  await f.load
  assert.equal(f.state.currentHistoryStart, start)
  assert.equal(f.state.isDirectChat, false)
  assert.equal(reads().length, 0)
  return { ...f, history, reads, result }
}

test('full readonly tail at zero: bursts use one pinned HTTP flight and one validated trailing delta, no socket reopen', async t => {
  const { state, sent, invalidate, history, reads, result } = await openGroup(t, 0)
  const firstKey = state.messages[0].timelineKey
  history.push({ role: 'user', content: 'first append' })
  invalidate(); invalidate()
  await flushHistory(t)
  assert.equal(sent.length, 1)
  assert.equal(reads().length, 1)
  const first = reads()[0]!
  assert.equal(first.query.get('historyFrom'), '0')
  assert.equal(first.query.get('historyPhysicalId'), 'segment')
  assert.equal(first.query.get('snapshot'), '') // WS has no HTTP validators
  const base = result(0)
  history.push({ role: 'user', content: 'newer append' })
  invalidate(); invalidate(); invalidate()
  await flushHistory(t)
  assert.equal(reads().length, 1)
  assert.equal(first.signal.aborted, false)
  first.finish(base)
  await flushHistory(t)
  assert.equal(reads().length, 2)
  const receipt = { id: 'receipt', command: 'QQ', failed: true, timestamp: '2026-01-01T00:00:00Z', output: 'quota' }
  const delta = result(1, history, 'segment', [receipt])
  assert.equal(reads()[1]!.query.get('snapshot'), base.revision)
  assert.deepEqual(delta.delta?.messages, history.slice(-1))
  reads()[1]!.finish(delta)
  await flushHistory(t)
  assert.equal(state.messages[0].timelineKey, firstKey)
  assert.deepEqual(state.messages.map((m: { content: string }) => m.content), [...history.map(m => m.content), receipt.output])
  assert.equal(state.messages.at(-1).role, 'command')
  assert.equal(reads().length, 2)
  assert.equal(sent.length, 1)
})

test('a pinned append supersedes an earlier recovery ACK and hands off a committed preview with the HTTP rows', async t => {
  const { state, sent, invalidate, history, reads, result, frame, topic, ack } = await openGroup(t)
  state.historySnapshot.reconnected()
  await flushHistory(t)
  assert.equal(sent.length, 2, 'recovery still requests a socket snapshot')
  const old = history.slice(3)
  const preview = { turnId: 'turn', responseId: 'turn:0', attemptId: 'first', sequence: 1, startedAt: 1000, text: 'Draft', summary: '', tools: [] }
  frame({ type: 'event', topic, payload: { event: 'generation', kind: 'snapshot', preview } })
  frame({ type: 'event', topic, payload: { event: 'generation', kind: 'clear', committed: true, sequence: 2,
    responseId: preview.responseId, attemptId: preview.attemptId } })
  history.push({ role: 'assistant', content: 'Confirmed' })
  invalidate()
  await flushHistory(t)
  assert.equal(state.generationFeed.current.value.text, 'Draft')
  assert.equal(reads().length, 1)
  assert.equal(reads()[0]!.query.get('historyFrom'), '3')
  reads()[0]!.finish(result(0))
  await flushHistory(t)
  assert.equal(state.generationFeed.current.value, null)
  assert.equal(state.messages.at(-1).content, 'Confirmed')
  ack(1, old, [], 3)
  await flushHistory(t)
  assert.equal(state.messages.at(-1).content, 'Confirmed')
  assert.equal(reads().length, 1)
  assert.equal(sent.length, 2)
})

test('readonly paging retains the expanded prefix and an event during paging; rollover restores the short socket path', async t => {
  // Model a byte-limited first tail, then expand to zero below the row limit.
  const { state, sent, invalidate, history, reads, result } = await openGroup(t, 3, 2)
  const paging = state.prependOlderSegment()
  await flushHistory(t)
  const page = result(0)
  history.push({ role: 'user', content: 'during prepend' })
  invalidate()
  reads()[0]!.finish(page)
  await paging
  await flushHistory(t)
  assert.equal(sent.length, 1)
  assert.equal(reads().length, 2)
  assert.equal(reads()[1]!.query.get('historyFrom'), '0')
  reads()[1]!.finish(result(1))
  await flushHistory(t)
  assert.equal(state.messages.length, history.length)
  assert.equal(state.messages[0].content, 'row-0')
  assert.equal(state.messages.at(-1).content, 'during prepend')
  const refresh = state.loadReadonlySession(true)
  await flushHistory(t)
  assert.equal(sent.length, 1, 'activity refresh also skips an unusable socket tail')
  const rollover = result(2, [{ role: 'user', content: 'new segment' }], 'next')
  assert.ok(rollover.data)
  reads()[2]!.finish(rollover)
  await refresh
  assert.equal(state.currentTimelinePhysicalId, 'next')
  assert.equal(state.messages.at(-1).content, 'new segment')
  invalidate()
  await flushHistory(t)
  assert.equal(sent.length, 2)
  assert.equal(reads().length, 3)
  assert.equal(sent[1]!.type, 'openConversation')
})

for (const status of [401, 403]) test(`pinned HTTP ${status} discards queued refreshes until explicit recovery`, async t => {
  const { state, sent, invalidate, history, reads, result, ack, frame, topic } = await openGroup(t)
  history.push({ role: 'user', content: 'after authorization' })
  invalidate()
  await flushHistory(t)
  // A pre-denial open can either queue an ACK now or fail after the denial.
  state.historySnapshot.reconnected()
  await flushHistory(t)
  if (status === 403) ack(1, history.slice(4), [], 4)
  invalidate()
  reads()[0]!.finish({ error: 'denied' }, status)
  await flushHistory(t)
  assert.equal(reads().length, 1, 'finally must not drain stale work after denial')
  assert.ok(state.composerError)
  if (status === 401) {
    frame({ type: 'subscribed', id: sent[1]!.id, conversationOpen: true, added: [], removed: [], rejected: [],
      conversations: [{ topic, error: 'conversation_changed' }] })
    await flushHistory(t)
    assert.equal(reads().length, 1, 'an old fallback cannot authorize a retry')
  }
  invalidate()
  await state.loadReadonlySession(true)
  await flushHistory(t)
  assert.equal(reads().length, 1)
  assert.equal(sent.length, 2)
  assert.notEqual(state.messages.at(-1).content, 'after authorization')
  const reopening = status === 401 ? state.loadReadonlySession() : state.historySnapshot.reconnected()
  await flushHistory(t)
  assert.equal(sent.length, 3)
  ack(2, history.slice(4), [], 4)
  await flushHistory(t)
  assert.equal(reads().length, 2)
  assert.equal(reads()[1]!.query.get('historyFrom'), '3')
  reads()[1]!.finish(result(1))
  await reopening
  await flushHistory(t)
  assert.equal(state.messages.at(-1).content, 'after authorization')
  assert.equal(state.composerError, '')
  assert.equal(reads().length, 2)
})

test('a retained hidden readonly subscription drains one dirty pin when reactivated', async t => {
  const { state, sent, invalidate, history, reads, result, topic } = await openGroup(t)
  // The fixture opens history explicitly rather than running the mount hook.
  state.mounted = true
  state.requestControls.set(topic.sessionId, { state: { phase: 'active' } })
  const stream = state.eventStream
  state.activated = false
  assert.equal(state.paneActive, false)
  history.push({ role: 'user', content: 'while hidden' })
  invalidate(); invalidate()
  await flushHistory(t)
  assert.equal(state.eventStream, stream)
  assert.equal(reads().length, 0)
  state.activated = true
  await flushHistory(t)
  assert.equal(state.eventStream, stream)
  assert.equal(reads().length, 1)
  reads()[0]!.finish(result(0))
  await flushHistory(t)
  assert.equal(state.messages.at(-1).content, 'while hidden')
  state.activated = false
  state.activated = true
  await flushHistory(t)
  assert.equal(reads().length, 1, 'reactivation without pending events has nothing to drain')
  assert.equal(sent.length, 1)
})

test('closing a pinned readonly subscription drops its background request and coalesced invalidations', async t => {
  const { state, sent, invalidate, history, reads, result } = await openGroup(t)
  history.push({ role: 'user', content: 'late' })
  invalidate()
  await flushHistory(t)
  invalidate()
  state.disconnectEventStream()
  await flushHistory(t)
  assert.equal(reads()[0]!.signal.aborted, true)
  reads()[0]!.finish(result(0))
  await flushHistory(t)
  assert.notEqual(state.messages.at(-1).content, 'late')
  assert.equal(reads().length, 1)
  assert.equal(sent.filter(command => command.type === 'openConversation').length, 1)
})

test('withholding a readonly topic cancels its pin and dirty queue; restore reacquires the socket before revalidating the pin', async t => {
  const { state, sent, invalidate, history, reads, result, frame, topic, ack } = await openGroup(t)
  invalidate()
  await flushHistory(t)
  const old = reads()[0]!
  assert.equal(old.query.get('historyFrom'), '3')
  invalidate()
  frame({ type: 'topic-reset', reason: 'project-removed', topics: [topic], unavailable: [topic] })
  await flushHistory(t)
  assert.equal(old.signal.aborted, true)
  old.finish(result(0, [{ role: 'user', content: 'obsolete' }], 'obsolete'))
  await state.loadReadonlySession(true)
  await flushHistory(t)
  assert.equal(state.currentTimelinePhysicalId, 'segment')
  assert.equal(reads().length, 1)
  assert.equal(sent.length, 1)
  frame({ type: 'topic-reset', reason: 'project-restored', topics: [topic], unavailable: [] })
  await flushHistory(t)
  assert.equal(reads().length, 1)
  history.push({ role: 'user', content: 'after restore' })
  ack(1, history.slice(4), [], 4)
  await flushHistory(t)
  assert.equal(reads().length, 2)
  assert.equal(reads()[1]!.query.get('historyFrom'), '3')
  reads()[1]!.finish({ error: 'denied' }, 403)
  await flushHistory(t)
  assert.ok(state.composerError)
  assert.notEqual(state.messages.at(-1).content, 'after restore')
  assert.equal(sent.length, 2)
})

for (const [id, cold] of [[root, true], [root, false], [task, false]] as const) {
  test(`restored snapshot releases ${id} before ${cold ? 750 : 10000}ms fallback`, async t => {
    const { sent, frame, topic, ack, state, load, requests } = await openHistory(t, id, cold)
    let loaded = false
    void load.then(() => { loaded = true })
    frame({ type: 'subscribed', id: sent[0]!.id, conversationOpen: true,
      added: [{ topic, unavailable: true }], removed: [], rejected: [] })
    await flush()
    assert.equal(loaded, false)
    frame({ type: 'topic-reset', reason: 'project-restored', topics: [topic], unavailable: [] })
    await flush()
    assert.equal(loaded, false)
    ack(1, [{ role: 'user', content: 'Restored' }])
    await flush()
    assert.equal(loaded, true)
    assert.equal(state.messages[0]?.content, 'Restored')
    t.mock.timers.tick(10000)
    await flushHistory(t)
    assert.equal(sent.length, 2)
    assert.deepEqual(requests.map(r => r.path).filter(path => path.endsWith('/chat/session') || path.endsWith(`/sessions/${encodeURIComponent(id)}`)), [])
  })
}

for (const id of [root, task]) test(`failed authorized restore of ${id} falls back once before the history deadline`, async t => {
  const { sent, frame, topic, requests } = await openHistory(t, id)
  const reads = () => requests.filter(r => r.path.endsWith('/chat/session') || r.path.endsWith(`/sessions/${encodeURIComponent(id)}`))
  frame({ type: 'subscribed', id: sent[0]!.id, conversationOpen: true,
    added: [{ topic, unavailable: true }], removed: [], rejected: [] })
  await flushHistory(t)
  assert.equal(reads().length, 0)
  frame({ type: 'topic-reset', reason: 'project-restored', topics: [topic], unavailable: [] })
  await flushHistory(t)
  assert.equal(reads().length, 0)
  frame({ type: 'subscribed', id: sent[1]!.id, conversationOpen: true,
    added: [], removed: [], rejected: [], conversations: [{ topic, error: 'conversation_changed' }] })
  await flushHistory(t)
  assert.equal(reads().length, 1)
  t.mock.timers.tick(10000)
  await flushHistory(t)
  assert.equal(reads().length, 1)
  assert.equal(sent.length, 2)
})

test('image delivery retry submits the selected original uploads as a new input without consuming the draft', async t => {
  const { state, ack, load, requests } = await openHistory(t)
  const media = ['a.png', 'notes.txt', 'b.jpg', 'c.webp'].map(name => `/fixture/uploads/${name}`)
  const failed = { requestId: 'old', status: 'failed', timestamp: new Date().toISOString(), content: 'Compare',
    media, imageFailure: { index: 3, reason: 'convert' } }
  ack(0, [], [failed, { ...failed, requestId: 'other', content: 'Other', media: media.slice(1) }])
  await load
  const row = state.displayMessages[0]
  assert.deepEqual(row.imageFailure, failed.imageFailure)
  assert.equal(state.canResend, false, 'the image retry action belongs to its own bubble')
  state.inputText = 'Next draft'
  const file = new File(['new'], 'next.png', { type: 'image/png' })
  state.pendingAttachments = [{ key: 'next', kind: 'image', file }]
  const sending = state.retryDelivery(row)
  state.retryDelivery(row)
  await flush()
  assert.deepEqual(requests.map(request => request.path), ['/projects/a/api/chat/send'])
  const payload = JSON.parse(String(requests[0].body))
  assert.equal(payload.retry, undefined)
  assert.equal(payload.content, failed.content)
  assert.deepEqual(payload.media, media)
  requests[0].finish({ chatId: root.slice(4), requestId: 'new' })
  await sending
  assert.equal(state.messages[0].requestId, 'new')
  assert.equal(state.messages[0].imageFailure, undefined)
  assert.equal(state.messages[1].requestId, 'other')
  assert.equal(state.inputText, 'Next draft')
  assert.equal(state.pendingAttachments[0].file, file)
})

async function pendingHistoryRefresh(t: TestContext) {
  const f = await openHistory(t)
  const { state, sent, ack, invalidate, load } = f
  ack(0, [])
  await load
  invalidate()
  t.mock.timers.tick(0)
  assert.equal(sent.length, 2, 'refresh dispatched before submission')
  const content = state.inputText = 'A new prompt'
  const submit = async () => {
    const sending = state.sendMessage()
    await flush()
    const post = f.requests.find(request => request.path.endsWith('/chat/send'))!
    assert.ok(post)
    return { post, sending }
  }
  return { ...f, content, submit }
}

test('a history invalidation newer than a queued ACK survives POST rejection', async t => {
  const f = await pendingHistoryRefresh(t)
  const { post, sending } = await f.submit()
  f.ack(1, [])
  f.invalidate()
  post.finish({ error: 'rejected' }, 503)
  await sending
  await flushHistory(t)
  assert.equal(f.sent.length, 3, 'the old ACK must not consume the pending invalidation')
  f.ack(2, [{ role: 'assistant', content: 'Newer history' }])
  await flushHistory(t)
  assert.equal(f.state.messages[0].content, 'Newer history')
  assert.equal(f.state.messages[1].delivery, 'failed')
  assert.match(f.state.composerError, /Could not send message/)
  assert.equal(f.state.inputText, f.content)
  assert.equal(f.sent.length, 3)
  assert.equal(f.requests.filter(r => r.path.endsWith('/chat/send')).length, 1)
})

for (const order of ['before', 'after']) test(`pre-send empty ACK ${order} debounce cannot reconcile an admitted prompt`, async t => {
  const f = await pendingHistoryRefresh(t)
  const { post, sending } = await f.submit()
  post.finish({ chatId: root.slice(4), requestId: 'admitted' })
  await sending
  if (order === 'after') await flushHistory(t)
  assert.equal(f.sent.length, 2, 'live client serializes opens behind the prior ACK')
  f.ack(1, [])
  await flush()
  assert.equal(f.state.messages[0]?.requestId, 'admitted')
  await flushHistory(t)
  assert.equal(f.sent.length, 3, 'one post-admission open survives the old ACK')
  f.ack(2, [{ role: 'user', content: f.content }, { role: 'assistant', content: 'Saved' }])
  await flushHistory(t)
  assert.deepEqual(f.state.messages.map((m: { content: string }) => m.content), [f.content, 'Saved'])
  assert.equal(f.sent.length, 3)
  assert.equal(f.requests.some(r => /\/(chat\/session|input-delivery)$/.test(r.path)), false)
})

test('coalesced open dispatched after admission captures each pane generation at dispatch', async t => {
  const f = await pendingHistoryRefresh(t)
  let peerGeneration = 10
  const received: Array<number | undefined> = []
  f.chatClient.subscribe(f.topic, { event() {}, reset() {}, conversationGeneration: () => peerGeneration,
    conversationSnapshot: (_, generation) => received.push(generation) })
  f.invalidate()
  f.invalidate()
  t.mock.timers.tick(0)
  assert.equal(f.sent.length, 2, 'coalesce changes behind the in-flight open')
  const { post, sending } = await f.submit()
  post.finish({ chatId: root.slice(4), requestId: 'admitted' })
  await sending
  peerGeneration++
  f.ack(1, []) // dispatches the queued open on the same socket
  await flush()
  assert.equal(f.state.messages[0]?.requestId, 'admitted')
  assert.equal(f.sent.length, 3)
  peerGeneration++
  f.ack(2, [{ role: 'user', content: f.content }, { role: 'assistant', content: 'Fresh' }])
  await flushHistory(t)
  assert.deepEqual(received, [11])
  assert.equal(f.state.messages[1]?.content, 'Fresh')
  assert.equal(f.sent.length, 3, 'fresh shared ACK also satisfies the admission refresh')
})
