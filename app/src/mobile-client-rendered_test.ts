import { createResourceStores } from './stores/app.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { createRenderer, defineComponent, h, KeepAlive, nextTick, reactive, ref, type Component } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import ts from 'typescript'
import { createMobileSession, mobileSessionKey, type MobileSession } from './mobile-client.ts'
import * as mobileResources from './mobile-resources.ts'
import * as historyImages from './composables/useHistoryImage.ts'
import * as mobilePolicy from './io/mobile-policy.ts'
import * as ioBridge from './io/bridge.ts'

interface Element {
  tag: string
  text: string
  props: Record<string, any>
  children: Element[]
  parent?: Element
  addEventListener(): void
  removeEventListener(): void
  getRootNode(): { activeElement: null }
}
const element = (tag: string, text = ''): Element => ({ tag, text, props: {}, children: [], addEventListener() {}, removeEventListener() {}, getRootNode() { return globalThis.document as unknown as { activeElement: null } } })
const text = (node: Element): string => node.tag === '#comment' ? '' : [node.text, ...node.children.map(text)].join(' ')
const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await nextTick() }
function component(path: string): Component {
  const url = new URL(path, import.meta.url)
  const { descriptor } = parse(readFileSync(url, 'utf8'))
  const source = compileScript(descriptor, { id: path, inlineTemplate: true }).content
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const module = { exports: {} as { default: Component } }
  const require = createRequire(url)
  new Function('require', 'module', 'exports', outputText)(
    (id: string) => id.endsWith('/mobile-resources.ts') ? mobileResources
      : id.endsWith('/useHistoryImage.ts') ? historyImages
      : id.endsWith('/mobile-policy.ts') ? mobilePolicy
      : id.endsWith('/io/bridge.ts') ? ioBridge
      : id === './MobileMainPicker.vue' ? { default: component(id) }
      : id.endsWith('/HoverInfo.vue') ? { default: defineComponent({ inheritAttrs: false, setup: (_, { slots }) => () => slots.default?.({ triggerProps: {} }) }) }
      : id.endsWith('.vue') ? { default: defineComponent({ render: () => null }) } : require(id), module, module.exports,
  )
  return module.exports.default
}
function mount(t: TestContext, path: string, props: Record<string, unknown>, session?: MobileSession, keepAlive = false) {
  const oldDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const oldConstructor = Object.getOwnPropertyDescriptor(globalThis, 'Document')
  class DocumentFixture { activeElement = null }
  Object.defineProperty(globalThis, 'Document', { configurable: true, value: DocumentFixture })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new DocumentFixture() })
  const renderer = createRenderer<Element, Element>({
    querySelector: selector => selector === 'body' ? root : null,
    createElement: tag => Object.assign(element(tag), { focus() {}, showModal() {}, close() {} }), createText: value => element('#text', value), createComment: value => element('#comment', value),
    insert(node, parent, anchor) {
      if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1)
      node.parent = parent
      const index = anchor ? parent.children.indexOf(anchor) : -1
      parent.children.splice(index < 0 ? parent.children.length : index, 0, node)
    },
    remove(node) { if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1) },
    setText(node, value) { node.text = value },
    setElementText(node, value) { node.text = value; node.children = [] },
    patchProp(node, key, _old, value) { node.props[key] = value },
    parentNode: node => node.parent ?? null,
    nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
  })
  const root = element('root')
  const target = component(path)
  const active = ref(true)
  const app = keepAlive
    ? renderer.createApp(defineComponent({ setup: () => () => h(KeepAlive, null, { default: () => active.value ? h(target, props) : h('span') }) }))
    : renderer.createApp(target, props)
  if (session) app.provide(mobileSessionKey, session)
  app.provide(ioBridge.ioBridgeKey, ioBridge.createIoBridge())
  app.use(createResourceStores())
  app.mount(root)
  t.after(() => {
    app.unmount()
    if (oldDocument) Object.defineProperty(globalThis, 'document', oldDocument)
    else Reflect.deleteProperty(globalThis, 'document')
    if (oldConstructor) Object.defineProperty(globalThis, 'Document', oldConstructor)
    else Reflect.deleteProperty(globalThis, 'Document')
  })
  const nodes = (node = root): Element[] => [node, ...node.children.flatMap(child => nodes(child))]
  const find = (tag: string, label?: string) => {
    const node = nodes().find(node => node.tag === tag && (!label || text(node).includes(label)))
    assert.ok(node, `Missing ${tag} ${label ?? ''}`)
    return node
  }
  return { find, nodes, text: () => text(root), async setActive(value: boolean) { active.value = value; await nextTick() } }
}
function sessionFixture(t: TestContext, request?: typeof fetch) {
  let stored: string | null = null
  const session = createMobileSession({
    async get() { return { value: stored } }, async set({ value }) { stored = value }, async remove() { stored = null },
  }, request ?? (async () => Response.json({ version: 1, accessToken: 'synthetic-opaque-mobile-token', expiresAt: new Date(Date.now() + 3_600_000).toISOString() })))
  t.after(() => session.dispose())
  return session
}

test('rendered mobile connection clears pairing code at submission and exposes errors without privileged fallback', async t => {
  const session = sessionFixture(t)
  await session.load()
  const view = mount(t, './MobileConnection.vue', { session })
  assert.match(view.text(), /Sessions and tasks run on your Main computer/)
  const inputs = view.nodes().filter(node => node.tag === 'textarea')
  assert.equal(inputs.length, 1)
  inputs[0].props['onUpdate:modelValue']('http://insecure.example\nabcdef-abcdef-abcdef-abcdef')
  await nextTick()
  await view.find('form').props.onSubmit({ preventDefault() {} })
  await flush()
  assert.equal((inputs[0] as Element & { value: string }).value, '')
  assert.equal(session.view.value, 'pairing')
  assert.match(view.text(), /HTTPS origin/)
  assert.doesNotMatch(view.text(), /Set up Main|Set up Child|Administrator PIN/)
  assert.ok(view.nodes().find(node => node.props.role === 'alert'))
})

function savedSession(t: TestContext) {
  const base = sessionFixture(t)
  const home = { name: 'Desktop', id: 'a'.repeat(64) }
  const work = { name: 'Desktop', id: 'b'.repeat(64) }
  const session = {
    ...base, supportsIroh: true, mains: ref([home, work]), currentMain: ref(home.id),
    addMain: t.mock.fn(async () => { base.busy.value = false; base.view.value = 'pairing' }),
    selectMain: t.mock.fn(async (_id: string) => {}),
    pair: t.mock.fn(async (..._args: unknown[]) => {}),
    disconnect: t.mock.fn(async () => {}),
  }
  return { session, home, work }
}

function fallbackSession(t: TestContext) {
  const { session, home } = savedSession(t)
  const cellularFallback = ref(false)
  const target = reactive({ kind: 'iroh', endpointId: home.id, relayUrl: 'https://relay.example' })
  return {
    ...session, cellularFallback, usingCellular: ref(false), credentials: () => ({ target }),
    setCellularFallback: t.mock.fn((enabled: boolean) => { cellularFallback.value = enabled }),
  }
}

test('mobile data fallback remains actionable during loading, delayed resume and failure', async t => {
  const session = fallbackSession(t)
  session.busy.value = true
  const view = mount(t, './MobileConnection.vue', { session })
  const checkbox = () => view.find('input')
  assert.equal(checkbox().props.checked, false)
  assert.ok(!checkbox().props.disabled)
  assert.match(view.text(), /Use mobile data if Wi-Fi fails to connect.*Data charges may apply/)
  checkbox().props.onChange({ target: { checked: true } })
  session.preserveChat.value = true
  await nextTick()
  assert.equal(checkbox().parent?.parent?.props.class, 'resume-picker')
  assert.equal(checkbox().props.checked, true)
  checkbox().props.onChange({ target: { checked: false } })
  session.view.value = 'error'
  await nextTick()
  assert.equal(checkbox().props.checked, false)
  checkbox().props.onChange({ target: { checked: true } })
  assert.deepEqual(session.setCellularFallback.mock.calls.map(call => call.arguments), [[true], [false], [true]])
  for (const state of ['paused', 'choosing', 'pairing'] as const) {
    session.view.value = state
    await nextTick()
    assert.doesNotMatch(view.text(), /Use mobile data/)
  }
})

test('connected settings distinguish actual mobile data use from preference and Iroh path', async t => {
  const session = fallbackSession(t)
  session.view.value = 'connected'
  session.path.value = 'relay'
  const view = mount(t, './MobileConnection.vue', { session, connected: true })
  view.find('input').props.onChange({ target: { checked: true } })
  await nextTick()
  assert.equal(view.find('input').props.checked, true)
  assert.doesNotMatch(view.text(), /Mobile data fallback active/)
  session.usingCellular.value = true
  await nextTick()
  assert.ok(view.find('summary', 'Mobile data fallback active'))
  assert.match(view.text(), /Iroh · Relay/)
  session.path.value = 'direct'
  await nextTick()
  assert.match(view.text(), /Iroh · Direct/)
  assert.ok(view.find('summary', 'Mobile data fallback active'))
  session.credentials().target.relayUrl = ''
  await nextTick()
  assert.doesNotMatch(view.text(), /mobile data/i)
})

test('mobile data fallback requires Android Iroh', t => {
  const session = fallbackSession(t)
  const unsupported = mount(t, './MobileConnection.vue', { session: { ...session, supportsIroh: false } })
  assert.doesNotMatch(unsupported.text(), /mobile data/i)
})

test('mobile data fallback requires a selected Main', t => {
  const session = fallbackSession(t)
  session.currentMain.value = ''
  const unselected = mount(t, './MobileConnection.vue', { session })
  assert.doesNotMatch(unselected.text(), /mobile data/i)
})

test('loading hides saved names before selection and initial encrypted pairing offers an optional alias', async t => {
  const { session } = savedSession(t)
  session.currentMain.value = ''
  const view = mount(t, './MobileConnection.vue', { session })
  assert.doesNotMatch(view.text(), /Desktop|Saved Mains|Add Main/)
  session.mains.value = []
  session.view.value = 'pairing'
  await nextTick()
  assert.ok(view.nodes().some(node => node.props.id === 'allow-lan-http'))
  assert.ok(view.nodes().some(node => node.props.id === 'main-name' && !node.props.required))
})

test('remote chooser shows saved relay configuration without claiming reachability or starting a retry', async t => {
  const { session, work } = savedSession(t)
  session.currentMain.value = ''
  session.view.value = 'choosing'
  session.mains.value = session.mains.value.map(row => ({ ...row, relay: row === session.mains.value[1] }))
  const view = mount(t, './MobileConnection.vue', { session })
  assert.match(view.text(), /Choose a Main/)
  assert.doesNotMatch(view.text(), /Checking the secure connection|Disconnect|Retry|Current Main|Phone pairing details/)
  assert.ok(view.find('button', 'No relay configured'))
  assert.equal(session.selectMain.mock.callCount(), 0)
  await view.find('button', 'Relay configured').props.onClick()
  assert.deepEqual(session.selectMain.mock.calls[0]!.arguments, [work.id])
})

test('saved encrypted Mains are selectable during loading, failure and pairing without disconnecting', async t => {
  const { session, work } = savedSession(t)
  session.busy.value = true
  session.retrying.value = true
  const view = mount(t, './MobileConnection.vue', { session })
  assert.doesNotMatch(view.text(), /a{64}/)
  assert.ok(!view.find('button', 'bbbbbbbb').props.disabled)
  await view.find('button', 'bbbbbbbb').props.onClick()
  assert.deepEqual(session.selectMain.mock.calls[0]!.arguments, [work.id])
  session.view.value = 'paused'
  await nextTick()
  assert.doesNotMatch(view.text(), /Desktop|Saved Mains|Add Main/)
  session.view.value = 'error'
  await nextTick()
  assert.ok(view.find('button', 'aaaaaaaa'))
  await view.find('button', 'Add Main').props.onClick()
  await nextTick()
  assert.equal(session.disconnect.mock.callCount(), 0)
  assert.equal(view.nodes().some(node => node.props.id === 'allow-lan-http'), false)
  const submit = async (value: string) => {
    view.find('textarea').props['onUpdate:modelValue'](value)
    await nextTick()
    await view.find('form').props.onSubmit({ preventDefault() {} })
    await flush()
  }
  const code = 'abcd'.repeat(6)
  await submit(`https://main.example ${code}`)
  assert.match(view.text(), /Only encrypted Android invitations/)
  await submit(`http://192.168.1.10 ${code}`)
  assert.equal(session.pair.mock.callCount(), 0)
  const target = { kind: 'iroh', endpointId: 'c'.repeat(64), addresses: ['192.168.1.2:4321'] }
  const alias = view.nodes().find(node => node.props.id === 'main-name')!
  assert.equal(alias.props.maxlength, '32')
  alias.props['onUpdate:modelValue'](' Office ')
  await submit(`Shadow-Phone/2 ${JSON.stringify({ version: 2, target, code, expiresAt: new Date(Date.now() + 60000).toISOString() })}`)
  assert.deepEqual(session.pair.mock.calls[0]!.arguments, [target, code, false, 'Office'])
  session.busy.value = true
  await nextTick()
  assert.equal(view.find('button', 'bbbbbbbb').props.disabled, true)
})

test('connected panel separates switching and adding from revoking the current Main', async t => {
  const { session } = savedSession(t)
  session.view.value = 'connected'
  const view = mount(t, './MobileConnection.vue', { session, connected: true })
  assert.equal(view.find('button', 'aaaaaaaa').props.disabled, true)
  assert.ok(view.find('button', 'Add Main'))
  assert.ok(view.find('button', 'Disconnect current Main'))
  await view.find('button', 'bbbbbbbb').props.onClick()
  assert.equal(session.selectMain.mock.callCount(), 1)
  assert.equal(session.disconnect.mock.callCount(), 0)
  session.mains.value = Array.from({ length: 8 }, (_, i) => ({ id: String(i).repeat(64), name: `Main ${i}` }))
  await nextTick()
  assert.doesNotMatch(view.text(), /Add Main/)
  assert.match(view.text(), /up to 8 Mains/)
})

test('rendered connected UI always offers reconnect and disconnect with remote execution explanation', async t => {
  const session = sessionFixture(t)
  await session.pair('https://main.example', 'abcdefabcdefabcdefabcdef')
  const view = mount(t, './MobileConnection.vue', { session, connected: true })
  assert.match(view.text(), /https:\/\/main.example/)
  assert.match(view.text(), /not this device/)
  assert.ok(view.find('button', 'Retry connection').props.onClick)
  await view.find('button', 'Disconnect').props.onClick()
  assert.equal(session.view.value, 'pairing')
})

test('history thumbnails load only in view, preview by reference and release pixels on mobile disconnect', async t => {
  const session = sessionFixture(t)
  await session.pair('https://main.example', 'abcdefabcdefabcdefabcdef')
  let intersect!: (visible: boolean) => void
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver')
  Object.defineProperty(globalThis, 'IntersectionObserver', { configurable: true, value: class {
    constructor(callback: Function) { intersect = (isIntersecting: boolean) => callback([{ isIntersecting }]) }
    observe() {}
    disconnect() {}
  } })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'IntersectionObserver', previous)
    else Reflect.deleteProperty(globalThis, 'IntersectionObserver')
  })
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('fixture', { headers: { 'Content-Type': 'image/png' } }))
  const revoke = t.mock.method(URL, 'revokeObjectURL')
  const scope = { apiBase: 'https://main.example/projects/p', sessionId: 'web:chat' }
  const source = `shadow-image:${'a'.repeat(64)}:5`
  let preview: unknown
  const view = mount(t, './components/HistoryImageThumbnail.vue', {
    ...scope, source, name: 'Image', onPreview: (image: unknown) => { preview = image },
  }, session)
  await flush()
  assert.equal(fetch.mock.callCount(), 0)
  intersect(true)
  await flush()
  const first = view.find('img').props.src
  assert.match(first, /^blob:/)
  assert.match(String(fetch.mock.calls[0].arguments[0]), /segment=5&variant=thumb$/)
  view.find('button').props.onClick()
  const { trigger, ...image } = preview as { trigger: Element }
  assert.equal(trigger.tag, 'button')
  assert.deepEqual(image, { src: source, historyScope: scope, name: 'Image' })
  intersect(false)
  await flush()
  assert.equal(revoke.mock.calls[0].arguments[0], first)
  intersect(true)
  await flush()
  assert.notEqual(view.find('img').props.src, first)
  assert.equal(fetch.mock.callCount(), 1)
  await session.disconnect()
  await flush()
  assert.equal(view.nodes().some(node => node.tag === 'img'), false)
  assert.equal(revoke.mock.callCount(), 2)
})

test('history viewer loads preview first and exports only the explicitly requested original', async t => {
  const session = sessionFixture(t)
  await session.pair('https://main.example', 'abcdefabcdefabcdefabcdef')
  const variants: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    variants.push(new URL(url).searchParams.get('variant')!)
    return new Response('fixture', { headers: { 'Content-Type': 'image/png' } })
  })
  const historyScope = { apiBase: 'https://main.example/projects/p', sessionId: 'web:chat' }
  const view = mount(t, './components/ImageViewer.vue', {
    image: { src: 'shadow-image:' + 'b'.repeat(64) + ':1', name: 'Image', historyScope, trigger: element('button') },
  }, session)
  await flush()
  const preview = view.find('img').props.src
  assert.match(preview, /^blob:/)
  view.find('img').props.onLoad()
  await flush()
  assert.deepEqual(variants, ['preview'])
  assert.equal(view.nodes().some(node => node.tag === 'a'), false)
  view.find('button', 'View original').props.onClick()
  await flush()
  const original = view.find('img').props.src
  assert.match(original, /^blob:/)
  assert.notEqual(original, preview)
  view.find('img').props.onLoad()
  await flush()
  assert.deepEqual(variants, ['preview', 'original'])
  assert.equal(view.find('a').props.href, original)
})

test('rendered protected attachment src/href become exact scoped tickets, never bearer queries', async t => {
  const paths: string[] = []
  const session = sessionFixture(t, async (input, init) => {
    if (String(input).endsWith('/resource-ticket')) {
      assert.match(new Headers(init?.headers).get('authorization')!, /^Bearer /)
      const path = JSON.parse(String(init?.body)).path
      paths.push(path)
      return Response.json({ version: 1, url: `https://main.example${path}&ticket=short-lived-resource`, expiresAt: new Date(Date.now() + 60_000).toISOString() })
    }
    return Response.json({ version: 1, accessToken: 'synthetic-opaque-mobile-token', expiresAt: new Date(Date.now() + 3_600_000).toISOString() })
  })
  await session.pair('https://main.example', 'abcdefabcdefabcdefabcdef')
  const view = mount(t, './components/MessageAttachments.vue', {
    apiBase: 'https://main.example/projects/p', sessionId: 'web:chat', paths: ['photo.png', 'archive.zip', 'https://cdn.example/public.png'],
  }, session)
  await flush()
  const image = view.nodes().find(node => node.tag === 'img' && node.props.alt === 'photo.png')
  assert.match(image?.props.src, /^https:\/\/main.example\/projects\/p\/api\/media\?.*ticket=short-lived-resource$/)
  const download = view.find('a')
  assert.match(download.props.href, /download=1.*ticket=/)
  assert.equal(view.nodes().find(node => node.tag === 'img' && node.props.alt === 'public.png')?.props.src, 'https://cdn.example/public.png')
  assert.equal(paths.length, 4)
  for (const node of view.nodes()) for (const attr of ['src', 'href']) {
    if (node.props[attr]) assert.doesNotMatch(node.props[attr], /synthetic-opaque-mobile-token|accessToken|Bearer/)
  }
})

test('download status shows measured progress, safe actions and distinct browser and native outcomes', async t => {
  const job = reactive<import('./download-transfer.ts').DownloadJob>({
    id: 'fixture', name: 'archive.zip', received: 1024, speed: 2048, status: 'downloading', startedAt: 0, canReveal: false,
  })
  const view = mount(t, './components/DownloadStatus.vue', { job })
  assert.equal(view.find('progress').props.value, undefined)
  assert.match(view.text(), /2\.0 KB\/s/)
  assert.ok(view.find('button', 'Cancel'))
  job.total = 4096
  await nextTick()
  assert.equal(view.find('progress').props.value, 0.25)
  assert.match(view.text(), /25%/)
  assert.match(view.text(), /0:02 remaining/)
  job.status = 'saving'
  await nextTick()
  assert.doesNotMatch(view.text(), /Cancel/)
  job.status = 'failed'
  await nextTick()
  assert.ok(view.find('button', 'Retry'))
  job.status = 'handed-off'
  await nextTick()
  assert.match(view.text(), /Sent to browser/)
  assert.doesNotMatch(view.text(), /Saved/)
  job.status = 'saved'
  job.canReveal = true
  await nextTick()
  assert.match(view.text(), /Saved/)
  assert.equal(view.find('button').props['aria-label'], 'Show in file explorer')
})

test('resource failures show actionable connection feedback and do not expose bare protected URLs', async t => {
  const session = sessionFixture(t, async input => String(input).endsWith('/pair')
    ? Response.json({ version: 1, accessToken: 'synthetic-opaque-mobile-token', expiresAt: new Date(Date.now() + 3_600_000).toISOString() })
    : new Response(null, { status: 503 }))
  await session.pair('https://main.example', 'abcdefabcdefabcdefabcdef')
  const view = mount(t, './components/MessageAttachments.vue', {
    apiBase: 'https://main.example', sessionId: 'web:chat', paths: ['photo.png'],
  }, session)
  await flush()
  assert.match(session.resourceError.value, /could not be authorized/)
  assert.equal(view.nodes().filter(node => node.tag === 'img').length, 0)
})

test('cached inactive views pause resource renewal and refresh expired links on reactivation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  let tickets = 0
  const session = sessionFixture(t, async (input, init) => {
    if (String(input).endsWith('/resource-ticket')) {
      const path = JSON.parse(String(init?.body)).path
      return Response.json({ version: 1, url: `https://main.example${path}&ticket=ticket-${++tickets}`, expiresAt: new Date(Date.now() + 60_000).toISOString() })
    }
    return Response.json({ version: 1, accessToken: 'synthetic-opaque-mobile-token', expiresAt: new Date(Date.now() + 3_600_000).toISOString() })
  })
  await session.pair('https://main.example', 'abcdefabcdefabcdefabcdef')
  const view = mount(t, './components/MessageAttachments.vue', {
    apiBase: 'https://main.example', sessionId: 'web:chat', paths: ['photo.png'],
  }, session, true)
  await flush()
  assert.equal(tickets, 2)
  await view.setActive(false)
  t.mock.timers.tick(65_000)
  await flush()
  assert.equal(tickets, 2)
  await view.setActive(true)
  await flush()
  assert.equal(tickets, 4)
})

test('a retained phone view pauses resource renewal until the grant is verified again', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  let tickets = 0
  const check = Promise.withResolvers<Response>()
  const session = sessionFixture(t, async (input, init) => {
    if (String(input).endsWith('/session')) return check.promise
    if (String(input).endsWith('/resource-ticket')) {
      const path = JSON.parse(String(init?.body)).path
      // One failed preview, one expiring download. Both should renew on resume.
      if (++tickets === 1) return new Response(null, { status: 503 })
      return Response.json({ version: 1, url: `https://main.example${path}&ticket=renewed-${tickets}`, expiresAt: new Date(Date.now() + 60_000).toISOString() })
    }
    return Response.json({ version: 2, accessToken: 'synthetic-opaque-mobile-token', expiresAt: null })
  })
  await session.pair('https://main.example', 'abcdefabcdefabcdefabcdef')
  const view = mount(t, './components/MessageAttachments.vue', {
    apiBase: 'https://main.example', sessionId: 'web:chat', paths: ['photo.png'],
  }, session)
  await flush()
  assert.equal(tickets, 2)
  const finish = session.beginFilePicker()
  session.setActive(false)
  t.mock.timers.tick(65_000)
  session.setActive(true)
  await flush()
  assert.equal(tickets, 2)
  assert.match(session.resourceError.value, /could not be authorized/)
  check.resolve(Response.json({ version: 2, expiresAt: null, authenticated: true }))
  await flush()
  finish()
  assert.equal(session.resourceError.value, '')
  assert.equal(tickets, 4)
  assert.match(view.find('img').props.src, /ticket=renewed-[34]/)
})

test('native capture requests show unsupported state without microphone controls or a start action', async t => {
  t.after(mobilePolicy.installMobileCaptureRestriction())
  const view = mount(t, './components/io/IoRequestCard.vue', {
    base: 'https://main.example',
    run: {
      id: 'native-camera', status: 'awaiting_consent', backendStatus: 'ready', artifacts: [], revision: 'revision',
      definition: {
        title: 'Record input', purpose: 'Synthetic capture request', endpoint: 'ws://127.0.0.1:8765/io',
        sources: [{ id: 'microphone', kind: 'microphone', mode: 'recording' }],
        limits: { durationMs: 60_000, maxBytes: 1024 * 1024 }, ui: [],
      },
    },
  })
  await flush()
  assert.match(view.text(), /Camera, microphone, and screen capture are not supported by this mobile client/)
  assert.equal(view.find('button', 'Unavailable on mobile').props.disabled, true)
  assert.equal(view.nodes().some(node => node.tag === 'select'), false)
  assert.ok(view.find('button', 'Not now'))
})

test('rendered single-paste pairing requires independent LAN consent and sends only the code', async t => {
  const requests: Array<{ url: string; body: string }> = []
  const session = sessionFixture(t, async (input, init) => {
    requests.push({ url: String(input), body: String(init?.body) })
    return Response.json({ version: 1, accessToken: 'synthetic-opaque-mobile-token', expiresAt: new Date(Date.now() + 3600000).toISOString() })
  })
  await session.load()
  const view = mount(t, './MobileConnection.vue', { session })
  const paste = () => view.nodes().find(node => node.props.id === 'phone-pairing')!.props['onUpdate:modelValue'](
    `Shadow-Phone/1\nhttp://192.168.1.10:3125\nabcdef-abcdef-abcdef-abcdef\n${new Date(Date.now() + 300000).toISOString()}`)
  const submit = async () => { await nextTick(); await view.find('form').props.onSubmit({ preventDefault() {} }); await flush() }
  paste(); await submit()
  assert.equal(requests.length, 0)
  assert.match(view.text(), /explicitly enable LAN HTTP/)
  view.nodes().find(node => node.props.id === 'allow-lan-http')!.props['onUpdate:modelValue'](true)
  paste(); await submit()
  assert.equal(session.view.value, 'connected')
  assert.deepEqual(requests, [{ url: 'http://192.168.1.10:3125/mobile/v1/pair', body: JSON.stringify({ code: 'abcdef-abcdef-abcdef-abcdef' }) }])
})
