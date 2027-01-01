import type { LiveObserver } from './live-client.ts'
import { createResourceStores } from './stores/app.ts'
﻿import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { createRenderer, defineComponent, h, nextTick, reactive, type Component } from 'vue'
import * as Vue from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import ts from 'typescript'

interface ElementNode {
  tag: string
  text: string
  props: Record<string, unknown>
  children: ElementNode[]
  style: Record<string, string>
  contains: (node: unknown) => boolean
  parent?: ElementNode
}
const element = (tag: string, text = ''): ElementNode => ({ tag, text, props: {}, children: [], style: {}, contains(node: unknown) { return node === this || this.children.some(child => child.contains(node)) } })
const settle = async () => { await new Promise(resolve => setTimeout(resolve, 15)); await nextTick() }

function mount(t: TestContext, filename: string, props: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  const popover = defineComponent({
    setup: (_, { slots }) => () => h('div', slots.default?.({ triggerProps: {} })),
  })
  function load(filename: string): Component {
    const url = new URL(`./components/${filename}`, import.meta.url)
    const { descriptor } = parse(readFileSync(url, 'utf8'))
    const source = compileScript(descriptor, { id: filename, inlineTemplate: true }).content
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
    const module = { exports: {} as { default: Component } }
    const require = createRequire(url)
    new Function('require', 'module', 'exports', outputText)(
      (id: string) => {
        if (id in overrides) return overrides[id]
        if (id === 'vue' && ['ProjectGroup.vue', 'FoldersSidebar.vue'].includes(filename)) {
          return { ...Vue, onMounted() {}, onActivated() {}, onUnmounted() {} }
        }
        if (id === './FoldersSidebar.vue') return { default: load(id.slice(2)) }
        return id.endsWith('.vue') ? { default: popover } : require(id)
      }, module, module.exports,
    )
    return module.exports.default
  }
  const component = load(filename)
  const renderer = createRenderer<ElementNode, ElementNode>({
    createElement: element, createText: text => element('#text', text), createComment: text => element('#comment', text),
    insert(node, parent, anchor) {
      if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1)
      node.parent = parent
      const index = anchor ? parent.children.indexOf(anchor) : -1
      if (index === -1) parent.children.push(node)
      else parent.children.splice(index, 0, node)
    },
    remove(node) { if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1) },
    setText: (node, text) => { node.text = text },
    setElementText: (node, text) => { node.text = text; node.children = [] },
    patchProp: (node, key, _previous, value) => { node.props[key] = value },
    parentNode: node => node.parent ?? null,
    nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
    querySelector: () => element('body'),
  })
  const root = element('root')
  const state = reactive(props)
  const app = renderer.createApp(defineComponent({ setup: () => () => h(component, state) }))
  app.component('RouterLink', defineComponent({ setup: (_, { slots }) => () => h('a', slots.default?.()) }))
  const disposers: Array<() => void> = []
  let observer: LiveObserver | undefined
  app.provide(Symbol.for('shadow.live-client-pool'), {
    client: () => ({ subscribe: (_topic: unknown, listener: LiveObserver) => { observer = listener; return { ready: async () => {}, close() {} } } }),
    observeHost: (_base: string, listener: (status: unknown) => void) => { listener({ phase: 'live' }); return () => {} },
    onDispose: (callback: () => void) => { disposers.push(callback); return () => {} },
  })
  app.use(createResourceStores())
  app.mount(root)
  t.after(() => { app.unmount(); for (const dispose of disposers) dispose() })
  const nodes = (): ElementNode[] => {
    const visit = (node: ElementNode): ElementNode[] => [node, ...node.children.flatMap(visit)]
    return visit(root)
  }
  return { state, nodes, reconnect: () => observer?.reconnected(), unmount: () => app.unmount(),
    text: () => nodes().filter(node => node.tag !== '#comment').map(node => node.text).join(' '),
    button: (label?: string) => {
      const button = nodes().find(node => node.tag === 'button' && (!label || node.text === label || node.props['aria-label'] === label))!
      return { props: button.props, click: () => (button.props.onClick as () => Promise<void>)() }
    },
  }
}


function environment(t: TestContext, gestureDenied = false) {
  let feed: ((samples: Float32Array, rate: number) => void) | undefined
  const originalWindow = globalThis.window, originalDocument = globalThis.document, originalFetch = globalThis.fetch
  const storage = new Map<string, string>()
  const win = Object.assign(new EventTarget(), { localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, v: string) => storage.set(key, v) } }), doc = Object.assign(new EventTarget(), { hasFocus: () => true, hidden: false })
  Object.assign(globalThis, { window: win, document: doc })
  let reservations = 0, releasedReservations = 0, claimedReservations = 0
  let statusReads = 0
  let statusReply: (() => Response) | undefined, transcriptionReply: (() => Promise<Response>) | undefined
  let ready = true, starts = 0, stops = 0, cancels = 0, uploads = 0, transcripts = 0, requests = 0, text = 'recognized', draft = '', pending = false
  let resolveCapture: ((v: unknown) => void) | undefined
  let audio = new Blob(['fixture']), signalError = false
  const recording = () => ({ cancel: () => { cancels++ }, stop: async () => { stops++; if (signalError) throw new actual.NoAudioSignalError(); return audio } })
  let uploadHeaders: Headers | undefined, autoSent = false
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/libfvad.wasm')) return new Response(readFileSync(new URL('./libfvad.wasm', import.meta.url)))
    if (String(url).endsWith('/transcribe')) { uploads++; uploadHeaders = new Headers(init?.headers); return transcriptionReply ? transcriptionReply() : Response.json({ text }) }
    statusReads++; return statusReply ? statusReply() : Response.json({ asr: { ready, route: 'local' }, tts: { ready: true, route: 'local' } })
  }

  const actual = createRequire(import.meta.url)('./audio-input.ts') as typeof import('./audio-input.ts')
  const view = mount(t, 'AudioSetupButton.vue', { disabled: false, apiBase: 'http://localhost/a/', draftKey: 'a', onTranscript: (v: string, send: boolean) => { transcripts++; draft = v; autoSent = send }, onRequest: () => { requests++ } }, {
    '../audio-input': { ...actual, prepareMicrophone: () => { reservations++; return { cancel() { releasedReservations++ } } }, recordMicrophone: (_signal: unknown, options: import('./audio-input.ts').CaptureOptions, prepared: unknown) => {
      if (gestureDenied) throw new TypeError('Microphone requires a trusted composer gesture')
      feed = options.onSamples
      if (prepared) claimedReservations++; starts++; return pending ? new Promise(resolve => { resolveCapture = resolve }) : Promise.resolve(recording()) } },
  })
  t.after(() => Object.assign(globalThis, { window: originalWindow, document: originalDocument, fetch: originalFetch }))
  function event(type: string, values: Record<string, unknown> = {}) { const e = new Event(type, { cancelable: true }); Object.assign(e, values); win.dispatchEvent(e); return e.defaultPrevented }
  function key(type: string, key: string, values: Record<string, unknown> = {}) { event(type, { key, ctrlKey: true, shiftKey: true, ...values }) }
  const wait = async () => { await new Promise(resolve => setTimeout(resolve, 330)); await settle() }
  async function waitForStatusReads(count: number) {
    for (let i = 0; i < 30 && statusReads < count; i++) await settle()
    assert.equal(statusReads, count)
    await settle()
  }
  return { view, event, key, wait, waitForStatusReads, doc, feed: (samples: Float32Array) => feed!(samples, 16000),
    upload: () => ({ token: uploadHeaders?.get('X-Shadow-ASR-Route'), autoSent }),
    overrideStatus: (reply: () => Response) => { statusReply = reply },
    overrideTranscription: (reply: () => Promise<Response>) => { transcriptionReply = reply }, stats: () => ({ statusReads, reservations, releasedReservations, claimedReservations, starts, stops, cancels, uploads, draft, transcripts, requests }), draft: (v: string) => { draft = v }, noSignal: () => { signalError = true }, zeroAudio: () => { audio = actual.pcmWav(new Float32Array(1600), 16000) }, ready: (v: boolean) => { ready = v }, text: (v: string) => { text = v }, pending: () => { pending = true }, resolve: () => resolveCapture?.(recording()) }
}
test('direct clicks, visible phases, empty text and setup guidance', async t => {
  const e = environment(t); await settle()
  assert.equal(e.stats().starts, 0)
  await e.view.button().click(); await settle(); assert.match(e.view.text(), /Recording/)
  await e.view.button().click(); await settle(); assert.equal(e.stats().draft, 'recognized'); assert.equal(e.stats().uploads, 1)
  e.text('  '); await e.view.button().click(); await settle(); await e.view.button().click(); await settle()
  assert.match(e.view.text(), /No speech recognized/)
  e.ready(false); e.view.state.apiBase = 'http://localhost/b/'; await e.waitForStatusReads(2)
  await e.view.button().click(); await settle()
  assert.match(e.view.text(), /App settings/)
  assert.equal(e.stats().starts, 2)
})
test('pointer hold releases outside, pending acquisition release transcribes, cancellation discards', async t => {
  const e = environment(t); await settle(); e.pending()
  const down = () => (e.view.button().props.onPointerdown as (e: unknown) => void)({ button: 0, pointerId: 1 })
  down(); await e.wait(); assert.match(e.view.text(), /Waiting for microphone/)
  e.event('pointerup', { pointerId: 1 }); await e.view.button().click(); e.resolve(); await settle(); assert.equal(e.stats().uploads, 1)
  assert.equal(e.stats().starts, 1, 'hold-generated click suppressed')
  down(); await e.wait(); e.event('pointercancel'); e.resolve(); await settle()
  assert.equal(e.stats().cancels, 1); assert.equal(e.stats().uploads, 1)
})
test('modifier delay, repeats, release either modifier and shortcut conflicts', async t => {
  const e = environment(t); await settle()
  e.key('keydown', 'Shift'); e.key('keyup', 'Shift'); await e.wait(); assert.equal(e.stats().starts, 0)
  e.key('keydown', 'Shift'); e.key('keydown', 'P'); await e.wait(); assert.equal(e.stats().starts, 0)
  e.key('keyup', 'Control'); e.key('keydown', 'Shift', { isComposing: true }); await e.wait(); assert.equal(e.stats().starts, 0)
  e.key('keyup', 'Shift'); e.key('keydown', 'Control'); e.key('keydown', 'Control', { repeat: true }); await e.wait()
  assert.equal(e.stats().starts, 1); e.key('keyup', 'Control'); await settle(); assert.equal(e.stats().uploads, 1)
  e.key('keydown', 'Shift'); await e.wait(); e.key('keyup', 'Shift'); await settle(); assert.equal(e.stats().uploads, 2)
})
test('Esc, blur, visibility, navigation, disabled and unmount clean up without uploading', async t => {
  const e = environment(t); await settle()
  for (const action of [() => e.key('keydown', 'Escape'), () => e.event('blur'), () => { e.doc.hidden = true; e.doc.dispatchEvent(new Event('visibilitychange')); e.doc.hidden = false }, () => { e.view.state.draftKey = 'b' }, () => { e.view.state.disabled = true }]) {
    await e.view.button().click(); await settle(); action(); await settle()
  }
  assert.equal(e.stats().uploads, 0); assert.equal(e.stats().cancels, 5)
  e.key('keydown', 'Shift'); await e.wait(); assert.equal(e.stats().starts, 5)
  e.view.state.disabled = false; await settle(); await e.view.button().click(); await settle(); e.view.unmount()
  assert.equal(e.stats().cancels, 6)
})
test('App settings reads the selected Project, refreshes, and keeps auto send per Project', async t => {
  const e = environment(t); await settle()
  e.view.state.apiBase = 'http://localhost/projects/a/'; await settle()
  const settings = mount(t, 'AudioInputSettings.vue', { apiBase: 'http://localhost', projects: [{ id: 'b', name: 'B' }, { id: 'a', name: 'A' }], currentProjectId: 'a' })
  await settle()
  assert.match(settings.text(), /project-audio configure-remote/)
  assert.match(settings.text(), /Local transcription/)
  const checkbox = () => settings.nodes().find(n => n.tag === 'input')!
  assert.equal(checkbox().props.checked, false)
  ;(checkbox().props.onChange as (event: unknown) => void)({ target: { checked: true } }); await settle()
  assert.equal(e.view.button().props['aria-label'], 'Record and send')
  settings.state.currentProjectId = 'b'; await settle(); assert.equal(checkbox().props.checked, false)
  settings.state.currentProjectId = 'a'; await settle(); assert.equal(checkbox().props.checked, true)
  e.ready(false); await settings.button('Refresh audio status').click(); await settle()
  assert.match(settings.text(), /transcription still needs setup/)
  assert.equal(e.stats().starts, 0)
  assert.equal(e.stats().uploads, 0)
})

test('Composer audio does not depend on message submission state', async t => {
  const e = environment(t); await settle()
  await e.view.button().click(); await settle(); await e.view.button().click(); await settle()
  assert.equal(e.stats().draft, 'recognized'); assert.equal(e.stats().uploads, 1)
  const source = readFileSync(new URL('./components/ChatTab.vue', import.meta.url), 'utf8')
  const binding = source.match(/<MessageComposer[\s\S]*?:audio-disabled="[^"]+"/)![0]
  assert.doesNotMatch(binding, /setup-disabled|@request=/)
  assert.doesNotMatch(binding.match(/:audio-disabled="[^"]+/)![0], /requestBusy|submissionBusy|inputText/)
})


test('short pointer click, keyboard ownership, processing exclusion and status failure', async t => {
  const e = environment(t); await settle()
  ;(e.view.button().props.onPointerdown as (v: unknown) => void)({ button: 0, pointerId: 7 })
  e.event('pointerup', { pointerId: 7 }); await e.view.button().click(); await settle()
  e.key('keyup', 'Shift'); await settle(); assert.equal(e.stats().stops, 0, 'modifier release must not stop click recording')
  let finish: ((r: Response) => void) | undefined
  e.overrideTranscription(() => new Promise<Response>(resolve => { finish = resolve }))
  const stopping = e.view.button().click(); await settle()
  assert.match(e.view.text(), /Processing audio/); assert.equal(e.view.button().props.disabled, true)
  assert.match(String(e.view.nodes().find(n => n.props['data-audio-phase'] === 'processing')?.props.class), /audio-mic-processing/)
  e.key('keydown', 'Shift'); await e.wait(); assert.equal(e.stats().starts, 1)
  finish!(Response.json({ error: 'Fixture inference failure' }, { status: 500 })); await stopping; await settle()
  assert.match(e.view.text(), /Fixture inference failure/)
  e.overrideStatus(() => new Response('{}', { status: 503 }))
  e.view.state.apiBase = 'http://localhost/failed/'; await e.waitForStatusReads(2)
  assert.match(e.view.text(), /Unable to read Project audio status/); assert.doesNotMatch(e.view.text(), /Local · configure/)
})

test('inactive panes and unfocused window never arm; losing pane visibility cancels', async t => {
  const e = environment(t); await settle()
  e.view.state.keyboardActive = false; await settle(); e.key('keydown', 'Shift'); await e.wait(); assert.equal(e.stats().starts, 0)
  e.view.state.keyboardActive = true; e.doc.hasFocus = () => false; await settle(); e.key('keydown', 'Shift'); await e.wait(); assert.equal(e.stats().starts, 0)
  e.doc.hasFocus = () => true; e.key('keydown', 'Shift'); await e.wait(); assert.equal(e.stats().starts, 1)
  e.view.state.visible = false; await settle(); assert.equal(e.stats().cancels, 1); assert.equal(e.stats().uploads, 0)
})

test('no-speech ASR artifacts preserve the existing draft and never emit for click, hold or chord', async t => {
  const e = environment(t); await settle(); e.draft('existing unsent draft'); e.zeroAudio()
  const artifacts = ['', ' \t\n\u3000', '.', '。', '...!?', '，！？【】…']
  for (const [index, text] of artifacts.entries()) {
    e.text(text)
    if (index % 3 === 0) {
      await e.view.button().click(); await settle(); await e.view.button().click()
    } else if (index % 3 === 1) {
      ;(e.view.button().props.onPointerdown as (v: unknown) => void)({ button: 0, pointerId: 9 })
      await e.wait(); e.event('pointerup', { pointerId: 9 })
    } else {
      e.key('keydown', 'Shift'); await e.wait(); e.key('keyup', 'Shift')
    }
    await settle()
    assert.match(e.view.text(), /No speech recognized/)
    assert.equal(e.stats().draft, 'existing unsent draft')
    assert.equal(e.stats().transcripts, 0)
    assert.equal(e.stats().requests, 0)
  }
  for (const text of ['你好。', 'Hello!', '123', '+ 🎵']) {
    e.text(text); await e.view.button().click(); await settle(); await e.view.button().click(); await settle()
    assert.equal(e.stats().draft, text)
    assert.doesNotMatch(e.view.text(), /No speech recognized/)
  }
  assert.equal(e.stats().transcripts, 4)
  assert.equal(e.stats().requests, 0)
})

test('recording indicator stays at mic with visible state and reduced-motion ring', async t => {
  const e = environment(t); await settle(); e.pending()
  const indicator = () => e.view.nodes().find(n => n.props['data-audio-phase'])!
  assert.equal(indicator().props['data-audio-phase'], 'idle')
  await e.view.button().click(); await settle()
  assert.match(String(indicator().props.class), /audio-mic-acquiring/)
  e.resolve(); await settle()
  assert.match(String(indicator().props.class), /audio-mic-recording/)
  const state = e.view.nodes().find(n => n.tag === 'strong')!
  assert.equal(state.props.role, 'status'); assert.equal(state.props['aria-live'], 'polite')
  assert.match(state.text, /Recording/)
  assert.equal(e.view.button().props['aria-label'], 'Stop and transcribe')
  assert.equal(e.view.nodes().filter(n => n.tag === 'button').length, 1)
  assert.match(e.view.text(), /0:00/)
  const source = readFileSync(new URL('./components/AudioSetupButton.vue', import.meta.url), 'utf8')
  assert.match(source, /animation: input-breathe 9s ease-in-out infinite/)
  assert.doesNotMatch(source, /--c-red|#dc2626|audio-recording-pulse/)
  assert.match(source, /@media \(prefers-reduced-motion: reduce\)[^\n]*animation: none/)
  await e.view.button().click(); await settle()
  assert.equal(indicator().props['data-audio-phase'], 'idle')
})


test('touch swipe cancels held and tapped recordings without adding controls or restarting on click', async t => {
  const e = environment(t); await settle()
  for (const hold of [true, false]) {
    if (!hold) { await e.view.button().click(); await settle() }
    const props = e.view.button().props
    ;(props.onPointerdown as (event: unknown) => void)({ button: 0, pointerType: 'touch', pointerId: 3, clientY: 100 })
    if (hold) await e.wait()
    ;(props.onPointermove as (event: unknown) => void)({ pointerId: 3, clientY: 30 }); await settle()
    assert.match(e.view.text(), /Release to cancel/)
    e.event('pointerup', { pointerId: 3 }); await e.view.button().click(); await settle()
    assert.doesNotMatch(e.view.text(), /Recording/)
  }
  assert.equal(e.stats().starts, 2); assert.equal(e.stats().cancels, 2); assert.equal(e.stats().uploads, 0)
})

test('microphone is immediately before Send and shares the composer theme breathing', () => {
  for (const host of ['ChatTab', 'ComposeFirst']) {
    const source = readFileSync(new URL(`./components/${host}.vue`, import.meta.url), 'utf8')
    assert.match(source, /<MessageComposer[\s\S]*?<template #send>/)
    assert.doesNotMatch(source, /<AudioSetupButton|<ReferenceComposer/)
  }
  const composer = readFileSync(new URL('./components/MessageComposer.vue', import.meta.url), 'utf8')
  assert.match(composer, /<AudioSetupButton[\s\S]*@transcript="[^"]+"[^>]*\/>\s*<slot name="send"/)
  const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8')
  assert.match(css, /@keyframes input-breathe/); assert.match(css, /var\(--c-blue\)/); assert.match(css, /var\(--c-purple\)/)
})


test('stream preview stays distinct, final appends to current manually edited draft, cancellation never inserts', async t => {
  const originalWindow = globalThis.window, originalDocument = globalThis.document, originalFetch = globalThis.fetch
  const win = new EventTarget()
  Object.assign(globalThis, { window: win, document: Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true }) })
  globalThis.fetch = async () => Response.json({ asr: { ready: true, route: 'local' }, tts: { ready: false, route: 'local' } })
  const actual = createRequire(import.meta.url)('./audio-input.ts') as typeof import('./audio-input.ts')
  let partial: ((text: string) => void) | undefined, final: ((text: string) => void) | undefined
  let draft = 'original draft', inserts = 0, cancelled = 0
  const view = mount(t, 'AudioSetupButton.vue', { disabled: false, apiBase: 'http://localhost/', draftKey: 'a', sessionId: 'web:fixture', onTranscript(text: string) { inserts++; draft = [draft, text].filter(Boolean).join('\n') } }, {
    '../audio-input': { ...actual, prepareMicrophone: () => ({ cancel() {} }), recordMicrophone: async (_signal: AbortSignal, options: any) => {
      options.onLevel(.65)
      options.onSamples(Float32Array.from({ length: 3200 }, (_, i) => .01 * Math.sin(i / 10)), 16000)
      return { cancel() {}, stop: async () => actual.pcmWav(new Float32Array(3200), 16000) }
    } },
    '../audio-stream.ts': { openAudioStream: async (_base: string, _id: string, _signal: AbortSignal, preview: (text: string) => void) => {
      partial = preview
      return { push() {}, cancel() { cancelled++ }, finish: () => new Promise<string>(resolve => { final = resolve }) }
    } },
  })
  t.after(() => Object.assign(globalThis, { window: originalWindow, document: originalDocument, fetch: originalFetch }))
  await settle(); await view.button().click(); await settle()
  partial!('first provisional snapshot'); await settle()
  assert.match(view.text(), /Provisional · buffered local transcription/)
  assert.match(view.text(), /first provisional snapshot/); assert.equal(draft, 'original draft'); assert.equal(inserts, 0)
  const indicator = view.nodes().find(n => n.props['data-audio-phase'] === 'recording')!
  assert.equal((indicator.props.style as Record<string, unknown>)['--audio-level'], .65)
  draft = 'manual edits while recording'
  await view.button().click(); await settle()
  partial!('second revised snapshot'); await settle(); assert.equal(draft, 'manual edits while recording')
  final!('corrected final'); await settle()
  assert.equal(draft, 'manual edits while recording\ncorrected final'); assert.equal(inserts, 1)
  assert.doesNotMatch(view.text(), /snapshot/)
  await view.button().click(); await settle(); partial!('discard me'); await settle()
  win.dispatchEvent(new Event('blur')); await settle(); partial!('late partial'); await settle()
  assert.equal(inserts, 1); assert.doesNotMatch(view.text(), /discard me|late partial/); assert.ok(cancelled >= 2)
})

test('audio-side rough silence gate suppresses uploads in click, pointer hold and shortcut modes', async t => {
  const e = environment(t); await settle(); e.noSignal(); e.draft('keep manual draft')
  await e.view.button().click(); await settle(); await e.view.button().click(); await settle()
  ;(e.view.button().props.onPointerdown as (v: unknown) => void)({ button: 0, pointerId: 10 })
  await e.wait(); e.event('pointerup', { pointerId: 10 }); await settle()
  e.key('keydown', 'Shift'); await e.wait(); e.key('keyup', 'Shift'); await settle()
  assert.equal(e.stats().uploads, 0); assert.equal(e.stats().transcripts, 0)
  assert.equal(e.stats().draft, 'keep manual draft'); assert.equal(e.stats().stops, 3); assert.match(e.view.text(), /No speech recognized/)
})


test('hold/chord reserve in the original gesture before threshold; short/conflicting gestures revoke without recording', async t => {
  const e = environment(t); await settle()
  const down = () => (e.view.button().props.onPointerdown as (e: unknown) => void)({ button: 0, pointerId: 9 })
  down()
  assert.equal(e.stats().reservations, 1); assert.equal(e.stats().starts, 0)
  e.event('pointerup', { pointerId: 9 }); await settle()
  assert.equal(e.stats().releasedReservations, 1); assert.equal(e.stats().starts, 0)
  e.key('keydown', 'Shift')
  assert.equal(e.stats().reservations, 2); assert.equal(e.stats().starts, 0)
  e.key('keydown', 'P'); await e.wait()
  assert.equal(e.stats().releasedReservations, 2); assert.equal(e.stats().starts, 0)
  e.key('keyup', 'Shift'); e.key('keydown', 'Control')
  assert.equal(e.stats().reservations, 3)
  await e.wait(); assert.equal(e.stats().claimedReservations, 1)
  e.key('keyup', 'Shift'); await settle()
  down(); await e.wait(); assert.equal(e.stats().claimedReservations, 2)
  e.event('pointerup', { pointerId: 9 }); await settle()
})


test('audio capability shares the visible owner across sessions and releases it on hide', async t => {
  const e = environment(t)
  await e.waitForStatusReads(1)
  for (const id of ['web:second', 'web:third', 'web:first']) {
    e.view.state.sessionId = id; e.view.state.draftKey = id
    await settle()
  }
  assert.equal(e.stats().statusReads, 1, 'draft/session changes do not acquire another capability owner')
  e.view.state.visible = false; await settle()
  assert.equal(e.stats().statusReads, 1, 'hidden views do not fetch')
  e.view.state.visible = true
  await e.waitForStatusReads(2)
})

test('external ASR is immediately usable, posts one route-bound WAV and previews by default', async t => {
  const e = environment(t); await settle()
  e.overrideStatus(() => Response.json({ asr: { route: 'remote', ready: true, target: 'https://asr.test', model: 'wetype', routeToken: 'reviewed' }, tts: { route: 'local', ready: false } }))
  e.view.state.apiBase = 'http://localhost/remote/'; e.view.state.sessionId = 'web:first'; await e.waitForStatusReads(2)
  assert.equal(e.view.button().props['data-keyboard-active'], true)
  assert.equal(e.view.nodes().some(n => n.tag === 'input' || n.props.role === 'dialog'), false)
  await e.view.button().click(); await settle()
  assert.match(e.view.text(), /https:\/\/asr.test.*wetype/)
  assert.equal(e.stats().uploads, 0)
  await e.view.button().click(); await settle()
  assert.equal(e.stats().statusReads, 2, 'no local stream requests')
  assert.equal(e.stats().uploads, 1); assert.equal(e.stats().transcripts, 1)
  assert.deepEqual(e.upload(), { token: 'reviewed', autoSent: false })
  let late!: (response: Response) => void
  e.overrideTranscription(() => new Promise(resolve => { late = resolve }))
  await e.view.button().click(); await settle(); await e.view.button().click(); await settle()
  e.view.state.sessionId = 'web:second'; await settle()
  late(Response.json({ text: 'wrong chat' })); await settle()
  assert.equal(e.stats().transcripts, 1)
  assert.equal(e.view.button().props['data-keyboard-active'], true)
  e.key('keydown', 'Shift'); await e.wait(); e.key('keyup', 'Shift'); await settle()
  assert.equal(e.stats().uploads, 3)
  e.key('keydown', 'Escape')
})

test('a live service change cancels recording rather than sending it to the new destination', async t => {
  const e = environment(t); await settle()
  await e.view.button().click(); await settle()
  e.overrideStatus(() => Response.json({ asr: { route: 'remote', ready: true, target: 'https://new.test', model: 'new', routeToken: 'changed' }, tts: { route: 'local', ready: false } }))
  e.view.reconnect(); await e.waitForStatusReads(2)
  assert.equal(e.stats().cancels, 1); assert.equal(e.stats().uploads, 0)
  await e.view.button().click(); await settle(); await e.view.button().click(); await settle()
  assert.deepEqual(e.upload(), { token: 'changed', autoSent: false })
})

test('a reused scratch key cannot deliver late text after the destination folder changes', async t => {
  const e = environment(t); await settle()
  let late!: (response: Response) => void
  e.overrideTranscription(() => new Promise(resolve => { late = resolve }))
  await e.view.button().click(); await settle(); await e.view.button().click(); await settle()
  e.view.state.draftRevision = 2; await settle()
  late(Response.json({ text: 'previous folder' })); await settle()
  assert.equal(e.stats().transcripts, 0)
})

test('record, reject, cancel, rebind, disable and restore push-to-talk per Project without recording the binding gesture', async t => {
  const e = environment(t); await settle()
  e.view.state.apiBase = 'http://localhost/projects/a/'
  const settings = mount(t, 'AudioInputSettings.vue', { apiBase: 'http://localhost', projects: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], currentProjectId: 'a' })
  await settle()
  const aria = () => e.view.button().props['aria-keyshortcuts']
  const press = (key: string, extra: Record<string, unknown> = {}) => {
    e.event('keydown', { key, ...extra }); e.event('keyup', { key })
  }
  assert.equal(aria(), 'Control+Shift')
  settings.button('Record shortcut').click(); await nextTick()
  press('a'); await nextTick(); assert.match(settings.text(), /Unsupported/)
  press('v', { ctrlKey: true }); await nextTick(); assert.match(settings.text(), /Unsupported/)
  press('Escape'); await nextTick(); assert.equal(aria(), 'Control+Shift')
  settings.button('Record shortcut').click(); await nextTick()
  e.key('keydown', 'Shift'); await e.wait(); e.key('keyup', 'Shift'); await nextTick()
  assert.equal(e.stats().reservations, 0)
  settings.button('Record shortcut').click(); await nextTick()
  press('F8'); await nextTick(); assert.equal(aria(), 'F8')
  settings.state.currentProjectId = 'b'; await nextTick(); assert.match(settings.text(), /Ctrl\+Shift/)
  settings.state.currentProjectId = 'a'; await nextTick(); assert.match(settings.text(), /F8/)
  press('Shift', { ctrlKey: true, shiftKey: true })
  for (const flags of [{ repeat: true }, { ctrlKey: true }, { isComposing: true }, { keyCode: 229 }]) press('F8', flags)
  assert.equal(e.stats().reservations, 0)
  e.event('keydown', { key: 'F8' }); e.event('keydown', { key: 'F8', repeat: true }); await e.wait()
  assert.equal(e.stats().starts, 1)
  e.event('keyup', { key: 'F8' }); await settle(); assert.equal(e.stats().uploads, 1)
  settings.button('Record shortcut').click(); await nextTick()
  press('m', { ctrlKey: true, altKey: true }); await nextTick(); assert.equal(aria(), 'Control+Alt+M')
  e.event('keydown', { key: 'm', ctrlKey: true, altKey: true }); await e.wait()
  e.event('keyup', { key: 'Alt' }); await settle(); assert.equal(e.stats().uploads, 2)
  e.event('keydown', { key: 'm', ctrlKey: true, altKey: true })
  settings.button('Disable').click(); await nextTick(); assert.equal(aria(), undefined)
  press('m', { ctrlKey: true, altKey: true }); await e.wait(); assert.equal(e.stats().starts, 2)
  settings.button('Restore default').click(); await nextTick(); assert.equal(aria(), 'Control+Shift')
})

test('storage changes cancel keyboard capture but do not interrupt a pointer recording', async t => {
  const e = environment(t); await settle()
  const key = 'shadow.audio.talkShortcut:http://localhost/a'
  const update = (value: string) => {
    window.localStorage.setItem(key, value)
    e.event('storage', { key })
  }
  e.key('keydown', 'Shift'); await e.wait()
  update('Control+Alt'); await nextTick()
  assert.equal(e.stats().cancels, 1)
  e.key('keyup', 'Shift'); assert.equal(e.stats().uploads, 0)
  e.event('keydown', { key: 'Alt', ctrlKey: true, altKey: true })
  e.event('compositionstart'); await e.wait(); assert.equal(e.stats().starts, 1)
  await e.view.button().click(); await settle()
  update('Control+V'); await nextTick()
  assert.equal(e.view.button().props['aria-keyshortcuts'], undefined)
  assert.equal(e.stats().cancels, 1)
  await e.view.button().click(); await settle(); assert.equal(e.stats().uploads, 1)
})


test('side buttons bind on release without recording; only the active binding owns navigation and capture', async t => {
  const e = environment(t); await settle()
  e.view.state.apiBase = 'http://localhost/projects/a/'
  const settings = mount(t, 'AudioInputSettings.vue', { apiBase: 'http://localhost', projects: [{ id: 'a', name: 'A' }], currentProjectId: 'a' })
  await settle()
  const key = 'shadow.audio.talkShortcut:http://localhost/projects/a'
  const mouse = (type: string, button: number) => e.event(type, { button })
  for (const button of [3, 4, 4]) {
    settings.button('Record shortcut').click(); await nextTick()
    assert.equal(e.view.button().props['data-keyboard-active'], false)
    assert.equal(mouse('mousedown', button), true); await e.wait()
    assert.equal(mouse('mouseup', button), true); await nextTick()
    assert.equal(mouse('auxclick', button), true)
    assert.equal(window.localStorage.getItem(key), `Mouse${button + 1}`)
    assert.equal(e.view.button().props['data-talk-mouse'], `Mouse${button + 1}`)
    assert.equal(e.view.button().props['aria-keyshortcuts'], undefined)
    assert.match(String(e.view.button().props['aria-label']), new RegExp(`Mouse ${button + 1}`))
  }
  settings.button('Record shortcut').click(); await nextTick()
  mouse('mousedown', 3); e.event('keydown', { key: 'Escape' }); mouse('mouseup', 3); await nextTick()
  assert.equal(window.localStorage.getItem(key), 'Mouse5')
  for (const button of [0, 1, 2, 3]) {
    for (const type of ['mousedown', 'mouseup', 'auxclick']) assert.equal(mouse(type, button), false)
  }
  e.doc.hasFocus = () => false; assert.equal(mouse('mousedown', 4), false); e.doc.hasFocus = () => true
  e.view.state.keyboardActive = false; await nextTick(); assert.equal(mouse('mousedown', 4), false)
  e.view.state.keyboardActive = true; await nextTick(); assert.equal(e.stats().reservations, 0)
  mouse('mousedown', 4); mouse('mouseup', 4); assert.equal(e.stats().releasedReservations, 1)
  assert.equal(mouse('mousedown', 4), true); await e.wait(); assert.equal(e.stats().starts, 1)
  assert.equal(mouse('mouseup', 3), false); assert.equal(e.stats().stops, 0)
  assert.equal(mouse('mouseup', 4), true); await settle(); assert.equal(e.stats().uploads, 1)
  for (const interrupt of ['Escape', 'blur', 'switch']) {
    mouse('mousedown', 4); await e.wait()
    if (interrupt === 'switch') e.view.state.draftKey = 'other'
    else if (interrupt === 'Escape') e.event('keydown', { key: 'Escape' })
    else e.event('blur')
    await nextTick(); mouse('mouseup', 4)
  }
  assert.equal(e.stats().cancels, 3); assert.equal(e.stats().uploads, 1)
  settings.button('Disable').click(); await nextTick(); assert.equal(mouse('mousedown', 4), false)
  settings.button('Restore default').click(); await nextTick(); assert.equal(e.view.button().props['aria-keyshortcuts'], 'Control+Shift')
})

test('gesture denial offers desktop recovery rather than a generic expired reservation', async t => {
  const e = environment(t, true); await settle()
  await e.view.button().click(); await settle()
  assert.match(e.view.text(), /Update and restart the desktop app/)
})

test('continuous dictation needs a trusted click, uses bundled VAD and only appends draft text', async t => {
  const e = environment(t); await settle()
  e.view.state.apiBase = 'http://localhost/projects/a/'; await settle()
  const settings = mount(t, 'AudioInputSettings.vue', { apiBase: 'http://localhost', projects: [{ id: 'a', name: 'A' }] })
  await settle()
  const inputs = settings.nodes().filter(n => n.tag === 'input')
  assert.equal(inputs[1]!.props.checked, false)
  assert.equal(e.view.nodes().filter(n => n.tag === 'button').length, 1)
  for (const input of inputs) (input.props.onChange as Function)({ target: { checked: true } })
  await settle()
  const start = (isTrusted: boolean) => (e.view.button('Start continuous dictation').props.onClick as Function)({ button: 0, isTrusted })
  await start(false); assert.equal(e.stats().reservations, 0)
  await start(true); await settle()
  assert.equal(e.stats().claimedReservations, 1)
  assert.match(e.view.text(), /Listening · draft only/)
  const silence = new Float32Array(20000)
  const modulated = Float32Array.from({ length: 16000 }, (_, i) => .2 * Math.sin(i * (.07 + .03 * Math.sin(i / 2000))))
  e.feed(silence); await settle(); assert.equal(e.stats().uploads, 0)
  e.feed(modulated); e.feed(silence); await settle()
  assert.equal(e.stats().transcripts, 1); assert.equal(e.upload().autoSent, false)
  e.feed(modulated); await e.view.button('Stop dictation').click(); await settle()
  assert.equal(e.stats().transcripts, 2); assert.equal(e.stats().cancels, 1)
  assert.equal(e.upload().autoSent, false)
  await start(true); e.event('blur'); await settle()
  assert.equal(e.stats().cancels, 2)
  await start(true)
  let resolve!: (response: Response) => void
  e.overrideTranscription(() => new Promise(r => { resolve = r }))
  e.feed(modulated); e.feed(silence); await settle()
  e.view.state.navigation = '/other'; await settle()
  resolve(Response.json({ text: 'late' })); await settle()
  assert.equal(e.stats().transcripts, 2); assert.equal(e.stats().cancels, 3)
  assert.equal(e.stats().starts, 3)
})


test('one foreground dictation stream delivers PCM and a second draft segment beyond one minute', async t => {
  const originals = { window: globalThis.window, document: globalThis.document, fetch }
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!
  const win = Object.assign(new EventTarget(), { localStorage: { getItem: (key: string) => key.includes('.dictation:') ? 'true' : null } })
  Object.assign(globalThis, { window: win, document: Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true }) })
  let starts = 0, claims = 0, stops = 0, uploads = 0
  const track = Object.assign(new EventTarget(), { stop: () => stops++ })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: async () => {
    starts++; return { getTracks: () => [track], getAudioTracks: () => [track] }
  } } } })
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/libfvad.wasm')) return new Response(readFileSync(new URL('./libfvad.wasm', import.meta.url)))
    if (String(url).endsWith('/transcribe')) {
      assert.ok(init?.body instanceof Blob && init.body.size > 44)
      return Response.json({ text: `segment ${++uploads}` })
    }
    return Response.json({ asr: { ready: true, route: 'local' }, tts: { ready: false, route: 'local' } })
  }
  const node = { connect() {}, disconnect() {} }
  const processor = { ...node, onaudioprocess: null as ((event: unknown) => void) | null }
  const context = { sampleRate: 16000, createScriptProcessor: () => processor, createMediaStreamSource: () => node, createGain: () => ({ ...node, gain: {} }) }
  const actual = createRequire(import.meta.url)('./audio-input.ts')
  const draft = ['existing']
  const view = mount(t, 'AudioSetupButton.vue', { disabled: false, apiBase: 'http://localhost/', draftKey: 'a',
    onTranscript(text: string, send: boolean) { assert.equal(send, false); draft.push(text) },
  }, { '../audio-input': { ...actual, prepareMicrophone: () => ({ context, claim: async () => { claims++ }, cancel() {} }) } })
  t.after(() => { Object.assign(globalThis, originals); Object.defineProperty(globalThis, 'navigator', navigatorDescriptor) })
  await settle()
  let elapsed = 0
  t.mock.method(performance, 'now', () => elapsed)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  await (view.button('Start continuous dictation').props.onClick as Function)({ button: 0, isTrusted: true })
  const feed = (samples: Float32Array) => processor.onaudioprocess!({ inputBuffer: { getChannelData: () => samples } })
  const speech = Float32Array.from({ length: 16000 }, (_, i) => .2 * Math.sin(i * (.07 + .03 * Math.sin(i / 2000))))
  const silence = new Float32Array(16000)
  feed(speech); feed(silence)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(draft, ['existing', 'segment 1'])
  for (let i = 0; i < 65; i++) feed(silence)
  elapsed = 67_000; t.mock.timers.tick(elapsed); await nextTick()
  assert.match(view.text(), /1:07/)
  feed(speech); feed(silence)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(draft, ['existing', 'segment 1', 'segment 2'])
  elapsed = 3_661_000; t.mock.timers.tick(250); await nextTick()
  assert.match(view.text(), /1:01:01/)
  track.dispatchEvent(new Event('ended')); await nextTick()
  assert.equal(processor.onaudioprocess, null)
  assert.deepEqual({ claims, starts, stops }, { claims: 1, starts: 1, stops: 1 })
  assert.doesNotMatch(view.text(), /Listening/)
})


test('Realtime Agent requires a local trusted opt-in, never appends drafts and cancels late segments', async t => {
  const e = environment(t); await settle()
  const sessionId = 'web:chat-one'
  const texts: string[] = []
  let signal!: AbortSignal
  Object.assign(e.view.state, { realtimeAllowed: true, sessionId,
    onRealtimeText(text: string, id: string, capture: AbortSignal) {
      assert.equal(id, sessionId); texts.push(text); signal = capture
    },
  })
  const visible = () => e.view.nodes().some(n => String(n.props.class).includes('realtime-button'))
  await settle(); assert.equal(visible(), false)
  const key = 'shadow.audio.realtime:http://localhost/a'
  window.localStorage.setItem(key, 'true'); e.event('storage', { key }); await settle()
  assert.equal(visible(), true)
  const start = (isTrusted = true) => (e.view.button('Start Realtime Agent · send speech as text').props.onClick as Function)({ button: 0, isTrusted })
  const speak = async (text: string) => {
    e.text(text)
    e.feed(Float32Array.from({ length: 16000 }, (_, i) => .2 * Math.sin(i * (.07 + .03 * Math.sin(i / 2000)))))
    e.feed(new Float32Array(16000)); await settle()
  }
  await start(false); assert.equal(e.stats().starts, 0)
  await start(); await speak('do not stop')
  assert.equal(signal.aborted, false); assert.equal(e.upload().token, null)
  await speak('停止。'); assert.equal(signal.aborted, true)
  await start(); await speak('hello'); e.key('keydown', 'Escape'); await settle()
  assert.equal(signal.aborted, true)
  await start(); await speak('test'); await e.view.button('Stop Realtime Agent').click(); await settle()
  assert.equal(signal.aborted, true)
  await start()
  let resolve!: (response: Response) => void
  e.overrideTranscription(() => new Promise(r => { resolve = r }))
  await speak('wait'); e.view.state.sessionId = 'web:chat-two'; await settle()
  resolve(Response.json({ text: 'late' })); await settle()
  assert.deepEqual(texts, ['do not stop', 'hello', 'test'])
  assert.equal(e.stats().transcripts, 0)
  e.overrideStatus(() => Response.json({ asr: { ready: true, route: 'remote', model: 'm', target: 'test', routeToken: 'token' }, tts: { ready: false, route: 'local' } }))
  e.view.reconnect(); await e.waitForStatusReads(2)
  assert.equal(visible(), false)
})
