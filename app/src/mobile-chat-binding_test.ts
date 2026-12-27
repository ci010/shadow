import assert from 'node:assert/strict'
import test from 'node:test'
import { effectScope, nextTick, ref, shallowReactive, shallowRef } from 'vue'
import { bindMobileCatalog, bindMobileCompose, bindMobileDirectory, mobileLines, mobileScratchKey, useMobileDraft } from './mobile-chat-binding.ts'
import type { ComposeTarget } from './compose-first.ts'
import type { MobileOffline } from './mobile-offline.ts'
import type { ProjectLiveState } from './project-live-state.ts'
import type { SidebarSession } from './folders-sidebar.ts'

test('cache only confirmed recent visible history, not transport or reasoning fields', () => {
  const history = [
    ...Array.from({ length: 42 }, (_, i) => ({ role: 'user', content: String(i) })),
    { role: 'assistant', content: 'answer', reasoningContent: 'hidden', media: ['secret'] },
    { role: 'user', content: 'queued', requestId: 'q' },
    { role: 'assistant', content: 'result', event: 'tool_result' },
    { role: 'user', content: 'event', isSystemEvent: true },
    { role: 'assistant', content: 'data:image/png;base64,payload' },
    { role: 'assistant', content: 'live', liveView: 'stream' },
  ]
  const lines = mobileLines(history, new Set(['q']))
  assert.equal(lines.length, 40)
  assert.equal(lines[0].text, '3')
  assert.deepEqual(lines.at(-1), { role: 'assistant', text: 'answer' })
  assert.deepEqual(mobileLines(history.slice(-5), undefined), [])
})

test('native drafts isolate context, restore after unlock and never erase next input at admission', t => {
  const scope = effectScope()
  t.after(() => scope.stop())
  const saved = new Map<string, string>([['a:id', 'old'], ['b:id', 'other']])
  const ready = ref(false)
  const cache = { ready, draft: (p, k) => saved.get(`${p}:${k}`) || '',
    rememberDraft(p, k, v) { assert.ok(ready.value); saved.set(`${p}:${k}`, v) } } as MobileOffline
  const project = ref('a'), key = ref('id')
  const draft = scope.run(() => useMobileDraft(cache, () => project.value, () => key.value, () => true))!
  assert.equal(draft.text.value, '')
  draft.text.value = 'new'
  ready.value = true
  assert.equal(saved.get('a:id'), 'new')
  const admitted = draft.clearSubmitting()
  assert.equal(saved.get('a:id'), 'new')
  draft.text.value = 'next'
  admitted()
  assert.equal(saved.get('a:id'), 'next')
  project.value = 'b'
  assert.equal(draft.text.value, 'other')
  draft.clearSubmitting()()
  assert.equal(saved.get('b:id'), '')
  project.value = 'a'
  assert.equal(draft.text.value, 'next')
  key.value = mobileScratchKey('', 'folder', 'node', '1')
  draft.text.value = 'scratch'
  key.value = mobileScratchKey('', 'folder', 'node', '2')
  assert.equal(draft.text.value, '')
  key.value = mobileScratchKey('', 'folder', 'node', '1')
  assert.equal(draft.text.value, 'scratch')
  const scratch = key.value
  const accepted = draft.clearSubmitting()
  draft.text.value = 'next during prepare'
  draft.promote('new-session', 'scratch')
  key.value = 'new-session'
  accepted()
  assert.equal(draft.text.value, 'next during prepare')
  assert.equal(saved.get('a:new-session'), 'next during prepare')
  assert.equal(saved.get('a:' + scratch), '')
  key.value = scratch
  draft.text.value = 'retry me'
  draft.clearSubmitting()
  draft.promote('failed', 'retry me')
  key.value = 'failed'
  draft.restoreUnsent('failed', 'retry me')
  assert.equal(saved.get('a:failed'), 'retry me')
  assert.equal(saved.get('a:' + scratch), '')
})

test('only settled authorized inventories prune, and stale summaries cannot undo deletion', async t => {
  const scope = effectScope()
  t.after(() => scope.stop())
  const ready = ref(false)
  const calls: string[][] = []
  const cache = { ready, rememberList: (p, rows) => calls.push([p, ...rows.map(row => row.id)]),
    forgetChat: (p, id) => calls.push(['drop', p, id]), forgetProject: p => calls.push(['forbidden', p]) } as MobileOffline
  const rows = ['web:chat-a', 'web:chat-task', 'web:chat-other'].map((sessionId, i) => ({ sessionId, isDirectChat: true,
    projectId: i === 2 ? 'other' : 'p', mode: i === 1 ? 'task' : 'session', title: 'title' })) as SidebarSession[]
  const state = shallowReactive({ status: 'ready', value: rows })
  const live = { acquireProject: () => ({ sessions: { state }, release() {} }) } as unknown as ProjectLiveState
  const directory = scope.run(() => bindMobileDirectory(cache, live, () => '', () => ['p']))!
  assert.deepEqual(calls, [])
  ready.value = true
  await nextTick()
  assert.deepEqual(calls, [['p', 'web:chat-a']])
  assert.equal(directory.title('p', 'web:chat-a'), 'title')
  state.status = 'loading'
  state.value = []
  await nextTick()
  assert.equal(calls.length, 1)
  directory.forget('p', 'web:chat-a')
  state.value = rows
  state.status = 'ready'
  await nextTick()
  assert.equal(directory.title('p', 'web:chat-a'), undefined)
  assert.deepEqual(calls.slice(1), [['drop', 'p', 'web:chat-a'], ['p']])
  state.status = 'forbidden'
  await nextTick()
  assert.deepEqual(calls.at(-1), ['forbidden', 'p'])
})

test('cold catalog reconciles on late cache unlock, including settled empty but not loading or failed reads', async t => {
  const calls: string[][] = []
  const ready = ref(false)
  const state = shallowReactive({ status: 'ready', value: [{ id: 'a' }], loading: false, error: '' })
  const stop = bindMobileCatalog({ ready, reconcileProjects(ids) { calls.push([...ids]) } } as MobileOffline,
    state as Parameters<typeof bindMobileCatalog>[1])
  t.after(stop)
  assert.deepEqual(calls, [])
  ready.value = true
  await nextTick()
  assert.deepEqual(calls, [['a']])
  state.loading = true
  state.value = []
  await nextTick()
  state.loading = false
  state.status = 'error'
  state.error = 'unavailable'
  await nextTick()
  assert.deepEqual(calls, [['a']])
  state.error = ''
  state.status = 'ready'
  await nextTick()
  assert.deepEqual(calls, [['a'], []])
})

for (const initial of ['', 'a']) test(`failed send picker restores source and files, not the destination draft (owner: ${initial || 'none'})`, async t => {
  const scope = effectScope()
  t.after(() => scope.stop())
  const saved = new Map<string, string>()
  const cache = { ready: ref(true), draft: (p, k) => saved.get(`${p}:${k}`) ?? (p === 'b' ? 'destination' : ''),
    rememberDraft(p, k, v) { saved.set(`${p}:${k}`, v) } } as MobileOffline
  const target = shallowRef<ComposeTarget>()
  const projects = ref(['a', 'b'].map(id => ({ id, name: id, createdAt: '' })))
  const selected = ref(initial), busy = ref(false), files = shallowRef<File[]>([])
  const draft = scope.run(() => bindMobileCompose(cache, target, projects, selected, busy, files, () => true))!
  draft.text.value = 'send this'
  const upload = new File(['content'], 'source.txt')
  files.value = [upload]
  // A deliberate destination edit (not submit) switches text and files together.
  target.value = { projectId: 'b' }
  await nextTick()
  assert.equal(draft.text.value, 'destination')
  assert.deepEqual(files.value, [])
  target.value = undefined
  await nextTick()
  assert.equal(draft.text.value, 'send this')
  assert.equal(files.value[0], upload)
  // Same turn as ComposeFirst.choose: update the target, then submit it.
  target.value = { projectId: 'b' }
  draft.retainSource()
  busy.value = true
  selected.value = 'b'
  await nextTick()
  busy.value = false
  await nextTick()
  assert.equal(target.value, undefined)
  assert.equal(draft.text.value, 'send this')
  assert.deepEqual(files.value, [upload])
  assert.deepEqual([...saved.values()], initial ? ['send this'] : [])
  // Retry succeeds. Only the source clears; ordinary selection now restores B.
  target.value = { projectId: 'b' }
  draft.retainSource()
  busy.value = true
  await nextTick()
  draft.text.value = ''
  files.value = []
  busy.value = false
  await nextTick()
  assert.deepEqual([...saved.values()], initial ? [''] : [])
  target.value = { projectId: 'b' }
  await nextTick()
  assert.equal(draft.text.value, 'destination')
  assert.deepEqual(files.value, [])
})
