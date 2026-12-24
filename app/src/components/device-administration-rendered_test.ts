import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { createRenderer, defineComponent, h, nextTick, reactive, type Component } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import ts from 'typescript'
import { createInstallationContextProvider, useInstallationContext } from '../composables/useInstallationContext.ts'
import { createLocalMainAdminContext, type InstallationContextV1 } from '../installation-context.ts'
import type { NodeInventoryEntry } from '../node-inventory.ts'
import type { DeviceNetwork, PendingDevice } from './device-administration.ts'

interface Element {
  tag: string
  tagName: string
  text: string
  props: Record<string, unknown>
  children: Element[]
  parent?: Element
  checked: boolean
  options: Element[]
  addEventListener: (name: string, handler: Function) => void
  removeEventListener: () => void
  focus: () => void
}
const element = (tag: string, text = ''): Element => ({
  tag, tagName: tag.toUpperCase(), text, props: {}, children: [], checked: false,
  get options() { return this.children.filter(child => child.tag === 'option') },
  addEventListener() {}, removeEventListener() {}, focus() {},
})
const text = (node: Element): string => node.tag === '#comment' ? '' : [node.text, ...node.children.map(text)].join(' ')
const desktop = reactive({ teamMode: false, desktopTeam: { role: '' }, team: { legacyChildren: [] }, memberLabel: (user: string) => user })
const compiled = new Map<string, Component>()
function loadComponent(url: URL): Component {
  const cached = compiled.get(url.href)
  if (cached) return cached
  const { descriptor } = parse(readFileSync(url, 'utf8'))
  const source = compileScript(descriptor, { id: url.pathname, inlineTemplate: true }).content
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const module = { exports: {} as { default: Component } }
  const require = createRequire(url)
  new Function('require', 'module', 'exports', outputText)(
    // This host renderer has no DOM option/MutationObserver APIs. Keep the
    // administration-to-select contract; UiSelect's browser behavior is tested separately.
    (id: string) => id.endsWith('/UiSelect.vue') ? { default: defineComponent({
      inheritAttrs: false,
      setup: (_props, { attrs, slots }) => () => h('select', attrs, slots.default?.()),
    }) } : id.endsWith('.vue') ? { default: loadComponent(new URL(id, url)) }
      : id.endsWith('/team.ts') ? desktop
      : id.endsWith('/useInstallationContext.ts') ? { useInstallationContext } : require(id),
    module, module.exports,
  )
  compiled.set(url.href, module.exports.default)
  return module.exports.default
}
const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await nextTick() }

function mount(t: TestContext, name = 'DeviceAdministration', context?: InstallationContextV1, fixtureWindow = {}) {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: fixtureWindow })
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { hidden: false, addEventListener() {}, removeEventListener() {} } })
  const renderer = createRenderer<Element, Element>({
    createElement: element, createText: text => element('#text', text), createComment: text => element('#comment', text),
    insert(node, parent, anchor) {
      if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1)
      node.parent = parent
      const index = anchor ? parent.children.indexOf(anchor) : -1
      parent.children.splice(index < 0 ? parent.children.length : index, 0, node)
    },
    remove(node) { if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1) },
    setText: (node, text) => { node.text = text },
    setElementText: (node, text) => { node.text = text; node.children = [] },
    patchProp: (node, key, _previous, value) => { node.props[key] = value },
    parentNode: node => node.parent ?? null,
    nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
  })
  const root = element('root')
  const props = reactive({ apiBase: 'http://127.0.0.1:3123/projects/example/', nodes: [] as NodeInventoryEntry[] })
  const app = renderer.createApp(defineComponent({ setup: () => () => h(loadComponent(new URL(`./${name}.vue`, import.meta.url)), props) }))
  if (context) app.use(createInstallationContextProvider(context))
  app.mount(root)
  let unmounted = false
  const unmount = () => {
    if (unmounted) return
    app.unmount()
    unmounted = true
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument)
    else Reflect.deleteProperty(globalThis, 'document')
  }
  t.after(unmount)
  const nodes = (node: Element = root): Element[] => [node, ...node.children.flatMap(child => nodes(child))]
  const find = (tag: string, label: string): Element => {
    const result = nodes().find(node => node.tag === tag && text(node).includes(label))
    assert.ok(result, `Missing ${tag}: ${label}`)
    return result
  }
  const button = (label: string) => find('button', label)
  const click = async (label: string) => {
    const target = button(label)
    assert.notEqual(target.props.disabled, true, `Disabled: ${label}`)
    assert.ok(typeof target.props.onClick === 'function')
    await target.props.onClick()
    await flush()
  }
  const check = async (label: string, value = true) => {
    const input = find('label', label).children.find(node => node.tag === 'input')!
    assert.ok(input)
    assert.notEqual(input.props.disabled, true)
    const update = input.props['onUpdate:modelValue']
    assert.ok(typeof update === 'function')
    update(value)
    await nextTick()
  }
  const submit = async () => {
    const form = nodes().find(node => node.tag === 'form')!
    assert.ok(typeof form.props.onSubmit === 'function')
    await form.props.onSubmit({ preventDefault() {} })
    await flush()
  }
  return { props, nodes, button, click, check, submit, unmount, text: () => text(root) }
}

const disabledNetwork: DeviceNetwork = {
  version: 1, enabled: false, host: '127.0.0.1', port: 3124, allowInsecureLocalTransport: false,
  state: 'disabled', endpoint: null, error: null,
  addresses: [{ name: 'loopback', address: '127.0.0.1' }, { name: 'LAN', address: '192.168.1.12' }],
}
const listeningNetwork: DeviceNetwork = {
  ...disabledNetwork, enabled: true, host: '192.168.1.12', allowInsecureLocalTransport: true,
  state: 'listening', endpoint: 'http://192.168.1.12:3124',
}
const pending: PendingDevice = {
  version: 1, pendingId: 'pending-1', deviceId: 'device-1', nodeId: 'node-1', credentialId: 'credential-1',
  displayName: 'Workshop Child', deviceIdentityFingerprint: 'a'.repeat(64), requestedAt: '2026-09-20T12:00:00Z',
}
function backend(t: TestContext, network = disabledNetwork, devices: PendingDevice[] = []) {
  const calls: Array<{ path: string; method: string; body?: any; signal?: AbortSignal | null }> = []
  const state = { team: false, network: structuredClone(network), pending: structuredClone(devices), nodes: [] as NodeInventoryEntry[], offerExpiry: Date.now() + 300_000, fail: false, failListener: false, failLoopback: false, failRemoval: false, denied: false }
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const path = new URL(input).pathname
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path, method, body, signal: init?.signal })
    if (state.denied && path !== '/nodes/v1') return Response.json({ error: 'unauthorized' }, { status: 401 })
    if (state.fail) return Response.json({ error: 'synthetic' }, { status: 503 })
    if (path === '/api/team/account/memberOffer') {
      const expiresAt = new Date(state.offerExpiry).toISOString()
      const member = state.team ? { kind: 'new' } : { kind: 'existing', user: 'alex' }
      const invitation = 'shadow-child:v1:' + btoa(JSON.stringify({ version: 1, offerId: 'team-1', pin: '000014', expiresAt, endpoint: state.network.endpoint, member }))
      return Response.json({ invitation, expiresAt })
    }
    if (path === '/nodes/v1/network') {
      if (method === 'PUT') state.network = {
        ...state.network, ...body, state: body.enabled ? 'listening' : 'disabled', endpoint: body.enabled ? `http://${body.host}:${body.port}` : null, error: null,
        loopbackEndpoint: body.enabled && body.enableLoopbackListener && !state.failLoopback ? `http://127.0.0.1:${body.port}` : undefined,
      }
      if (method === 'PUT' && body.enabled && state.failListener) {
        state.network = { ...state.network, state: 'error', endpoint: null, error: 'The device port is already in use. Choose a different port.' }
        return Response.json({ error: 'device_listener_failed', message: state.network.error, network: state.network }, { status: 503 })
      }
      return Response.json(state.network)
    }
    if (path === '/nodes/v1/pending') return Response.json({ version: 1, pending: state.pending, ...(state.team && { team: true, members: { 'node-2': 'alex' } }) })
    if (path === '/pair/v1/offers') return Response.json({ version: 1, ...(state.team && { member: { kind: 'new' } }), offerId: 'offer-1', pin: '000012', expiresAt: new Date(state.offerExpiry).toISOString() })
    if (path === '/nodes/v1/pending/pending-1/reject') {
      state.pending = []
      return Response.json({ version: 1, pendingId: pending.pendingId, state: 'rejected' })
    }
    if (path === '/nodes/v1/pending/pending-1/approve') {
      state.pending = []
      return Response.json({ version: 1, deviceId: pending.deviceId, nodeId: pending.nodeId, credentialId: pending.credentialId })
    }
    if (path.endsWith('/revoke')) {
      assert.equal(method, 'POST')
      const nodeId = path.split('/').at(-2)!
      state.nodes = state.nodes.map(node => node.nodeId === nodeId ? { ...node, connection: 'revoked', workdirs: [], support: { operations: [] } } : node)
      return state.failRemoval ? Response.json({ error: 'node_revocation_failed' }, { status: 503 })
        : Response.json({ version: 1, nodeId, state: 'revoked' })
    }
    if (path === '/nodes/v1') return Response.json({ version: 1, nodes: state.nodes })
    throw new Error(`Unexpected request: ${method} ${path}`)
  })
  return { calls, state }
}

test('rendered removal confirms intent, retains failed-save retry and moves devices out of the active list', async t => {
  const { state, calls } = backend(t)
  state.nodes = [{ nodeId: 'node-1', displayName: 'Workshop Child', role: 'child', connection: 'connected', executionProtocol: 'compatible', workdirs: [], support: { operations: [] } }]
  const view = mount(t, 'NodesView', createLocalMainAdminContext('http://127.0.0.1:3123'))
  await flush()
  await view.click('Remove device')
  assert.match(view.text(), /Remove Workshop Child\?/)
  assert.equal(calls.some(call => call.path.endsWith('/revoke')), false)
  await view.click('Cancel')
  assert.equal(calls.some(call => call.path.endsWith('/revoke')), false)
  await view.click('Remove device')
  state.failRemoval = true
  await view.click('Remove device')
  assert.match(view.text(), /Retry removal before restarting Main/)
  assert.match(view.text(), /Remove Workshop Child\?/)
  state.failRemoval = false
  await view.click('Remove device')
  assert.match(view.text(), /Workshop Child removed/)
  assert.match(view.text(), /Removed devices \(1\)/)
  assert.doesNotMatch(view.text(), /Remove Workshop Child\?/)
  assert.equal(view.nodes().filter(node => node.tag === 'article').length, 0)
  assert.equal(calls.filter(call => call.path.endsWith('/revoke')).length, 2)
})

test('rendered Main requires explicit HTTP acknowledgement, creates an invitation, and stops the listener', async t => {
  const { calls } = backend(t)
  const view = mount(t)
  await flush()
  assert.match(view.text(), /gateway stays on loopback/)
  assert.equal(view.button('Enable device connection').props.disabled, true)
  assert.equal(view.nodes().filter(node => node.tag === 'input' && node.props.type === 'checkbox')[0]?.checked, false)
  assert.equal(calls.filter(call => call.method !== 'GET').length, 0)
  await view.check('I understand this HTTP')
  assert.equal(view.button('Enable device connection').props.disabled, false)
  await view.submit()
  assert.deepEqual(calls.find(call => call.method === 'PUT')?.body, {
    version: 1, enabled: true, host: '192.168.1.12', port: 3124, allowInsecureLocalTransport: true,
  })
  await view.click('Create invitation')
  assert.match(view.text(), /http:\/\/192\.168\.1\.12:3124/)
  assert.match(view.text(), /offer-1/)
  assert.match(view.text(), /000012/)
  assert.match(view.text(), /Single use/)
  await view.click('Turn off listener')
  assert.match(view.text(), /Device listener is off/)
  assert.doesNotMatch(view.text(), /000012/)
  assert.equal(view.button('Enable device connection').props.disabled, true)
  assert.equal(calls.filter(call => call.method === 'PUT')[1]?.body.enabled, false)
})

test('rendered tunnel listener can retry and turn off without changing the LAN invitation', async t => {
  const { calls, state } = backend(t, listeningNetwork)
  const view = mount(t)
  await flush()
  await view.click('Create invitation')
  state.failLoopback = true
  await view.click('Enable tunnel listener')
  assert.match(view.text(), /Tunnel listener unavailable/)
  state.failLoopback = false
  await view.click('Retry tunnel listener')
  assert.match(view.text(), /http:\/\/127\.0\.0\.1:3124/)
  assert.match(view.text(), /offer-1/)
  await view.click('Turn off tunnel listener')
  assert.doesNotMatch(view.text(), /http:\/\/127\.0\.0\.1:3124/)
  assert.match(view.text(), /offer-1/)
  assert.deepEqual(calls.filter(call => call.method === 'PUT').map(call => [call.body.host, call.body.enabled, call.body.enableLoopbackListener]), [
    ['192.168.1.12', true, true], ['192.168.1.12', true, true], ['192.168.1.12', true, false],
  ])
})

test('rendered approval requires identity verification and execution consent; only live registry status is connected', async t => {
  const { calls } = backend(t, listeningNetwork, [pending])
  const view = mount(t)
  await flush()
  assert.match(view.text(), new RegExp(pending.deviceIdentityFingerprint))
  assert.match(view.text(), /Commands run with the Child’s OS-account permissions; a workdir is not a sandbox/)
  assert.equal(view.button('Approve device').props.disabled, true)
  await view.check('I checked the fingerprint')
  assert.equal(view.button('Approve device').props.disabled, true)
  await view.check('I trust this device')
  await view.click('Approve device')
  assert.deepEqual(calls.find(call => call.path.endsWith('/approve'))?.body, { version: 1, expectedDeviceIdentityFingerprint: pending.deviceIdentityFingerprint })
  assert.match(view.text(), /approved, but not connected/)
  assert.doesNotMatch(view.text(), /Workshop Child is connected/)
  view.props.nodes = [{ nodeId: pending.nodeId, displayName: pending.displayName, role: 'child', connection: 'connected', executionProtocol: 'compatible', workdirs: [], support: { operations: [] } }]
  await nextTick()
  assert.match(view.text(), /Workshop Child is connected/)
  view.props.nodes[0]!.connection = 'offline'
  await nextTick()
  assert.match(view.text(), /approved, but not connected/)
  view.props.nodes[0]!.connection = 'revoked'
  await nextTick()
  assert.match(view.text(), /has been revoked/)
})

test('rendered listener failure retains editable settings and offers disabling the saved listener', async t => {
  const { state } = backend(t)
  state.failListener = true
  const view = mount(t)
  await flush()
  assert.equal(view.nodes().find(node => node.props.id === 'device-port')?.props.min, '1024')
  await view.check('I understand this HTTP')
  await view.submit()
  assert.match(view.text(), /listener could not start/)
  assert.match(view.text(), /port is already in use/)
  assert.equal(view.button('Turn off listener').props.disabled, false)
  assert.equal(view.button('Enable device connection').props.disabled, true)
  assert.doesNotMatch(view.text(), /Create invitation/)
  await view.click('Turn off listener')
  assert.match(view.text(), /Device listener is off/)
})

test('rendered pending identity changes reset consent and failed refresh prevents approving stale data', async t => {
  const { state } = backend(t, listeningNetwork, [pending])
  const view = mount(t)
  await flush()
  await view.check('I checked the fingerprint')
  await view.check('I trust this device')
  state.pending = [{ ...pending, deviceIdentityFingerprint: 'b'.repeat(64) }]
  await view.click('Refresh pairing')
  assert.equal(view.button('Approve device').props.disabled, true)
  state.fail = true
  await view.click('Refresh pairing')
  assert.match(view.text(), /failed \(503\)/)
  assert.equal(view.button('Approve device').props.disabled, true)
})

test('rendered expired invitation hides its PIN and disables copying while allowing retry', async t => {
  const { state } = backend(t, listeningNetwork)
  state.offerExpiry = Date.now() - 1
  const view = mount(t)
  await flush()
  await view.click('Create invitation')
  assert.match(view.text(), /invitation expired/)
  assert.doesNotMatch(view.text(), /000012/)
  assert.equal(view.button('Copy PIN').props.disabled, true)
  assert.equal(view.button('Copy pairing invitation').props.disabled, true)
  assert.equal(view.nodes().find(node => node.props.id === 'device-invitation-text')?.props.value, '')
  assert.equal(view.button('Create another invitation').props.disabled, false)
})

test('rendered Child inventory uses IPC and mobile has no device administration access', async t => {
  const childIpc: string[] = []
  const childWindow = { shadowDesktop: { bootstrap: {}, childLocal: { inventory: async () => {
    childIpc.push('inventory')
    return { version: 1, nodes: [] }
  } } } }
  for (const context of [
    { ...createLocalMainAdminContext('http://127.0.0.1:3123'), mode: 'child' as const, mainConnection: 'offline' as const },
    { ...createLocalMainAdminContext('http://127.0.0.1:3123'), mode: 'client' as const },
  ]) {
    const { calls } = backend(t)
    const view = mount(t, 'NodesView', context, childWindow)
    await flush()
    assert.match(view.text(), /Read only/)
    assert.doesNotMatch(view.text(), /Pair a Child|Create invitation|Enable device connection/)
    assert.deepEqual(calls.map(call => call.path), [])
    view.unmount()
  }
  assert.deepEqual(childIpc, ['inventory'])
})

test('browser sign-in does not grant local device administration without the desktop launch credential', async t => {
  const { state, calls } = backend(t, listeningNetwork, [pending])
  state.denied = true
  const view = mount(t, 'NodesView', createLocalMainAdminContext('http://127.0.0.1:3123'))
  await flush()
  assert.match(view.text(), /Device pairing needs desktop access/)
  assert.match(view.text(), /Browser sign-in does not grant device administration access/)
  assert.match(view.text(), /Open Nodes there/)
  assert.doesNotMatch(view.text(), /Create invitation|Enable device connection|Approve device|Turn off listener/)
  assert.equal(calls.filter(call => call.method !== 'GET').length, 0)
  assert.equal(view.button('Retry desktop access').props.disabled, false)
  state.denied = false
  await view.click('Retry desktop access')
  assert.match(view.text(), /Pair a Child device/)
  assert.equal(view.button('Create invitation').props.disabled, false)
})

test('losing desktop authorization clears invitation secrets and pending approval controls', async t => {
  const { state } = backend(t, listeningNetwork, [pending])
  const view = mount(t)
  await flush()
  await view.click('Create invitation')
  assert.match(view.text(), /000012/)
  state.denied = true
  await view.click('Refresh pairing')
  assert.match(view.text(), /Device pairing needs desktop access/)
  assert.doesNotMatch(view.text(), /000012|Approve device|Copy PIN|Create invitation/)
})

test('rendered unmount aborts in-flight administration reads', async t => {
  const signals: AbortSignal[] = []
  t.mock.method(globalThis, 'fetch', async (_input: string | URL, init?: RequestInit) => {
    signals.push(init!.signal!)
    return await new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)))
  })
  const view = mount(t)
  assert.equal(signals.length, 2)
  view.unmount()
  assert.equal(signals.every(signal => signal.aborted), true)
  await flush()
})

test('canceling an invitation waits for a fresh read and ignores a late mutation response', async t => {
  let completeOffer: ((response: Response) => void) | undefined
  let offerSignal: AbortSignal | undefined
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const path = new URL(input).pathname
    if (path === '/nodes/v1/network') return Response.json(listeningNetwork)
    if (path === '/nodes/v1/pending') return Response.json({ version: 1, pending: [] })
    assert.equal(path, '/pair/v1/offers')
    offerSignal = init!.signal!
    return await new Promise<Response>(resolve => { completeOffer = resolve })
  })
  const view = mount(t)
  await flush()
  const pendingClick = view.click('Create invitation')
  await flush()
  assert.match(view.text(), /Request in progress/)
  await view.click('Cancel waiting')
  assert.equal(offerSignal?.aborted, true)
  assert.match(view.text(), /Main may still have applied the request/)
  completeOffer!(Response.json({ version: 1, offerId: 'late', pin: '000012', expiresAt: new Date(Date.now() + 300_000).toISOString() }))
  await pendingClick
  assert.doesNotMatch(view.text(), /000012/)
  assert.equal(view.button('Create invitation').props.disabled, false)
})

test('team desktop does not downgrade to legacy approvals if the pending response lacks team metadata', async t => {
  backend(t, listeningNetwork, [pending])
  desktop.teamMode = true
  t.after(() => { desktop.teamMode = false })
  const view = mount(t)
  await flush()
  assert.equal(view.button('Approve device').props.disabled, true)
  assert.match(view.text(), /No member identified/)
})

test('team approval binds both checks to the member and fingerprint, and does not imply connection', async t => {
  const { state, calls } = backend(t, listeningNetwork, [{ ...pending, member: { kind: 'new', user: 'bob' }, invitedBy: 'alex' }])
  state.team = true
  const view = mount(t)
  await flush()
  await view.click('Invite a new member')
  const encoded = String(view.nodes().find(node => node.props.id === 'device-invitation-text')?.props.value)
  assert.deepEqual(JSON.parse(atob(encoded.split(':').at(-1)!)).member, { kind: 'new' })
  assert.match(view.text(), /bob.*New member.*Invited by.*alex/)
  assert.match(view.text(), /access all projects, read existing conversations/)
  await view.check('I verified the applicant')
  await view.check('I trust this device')
  const member = { kind: 'existing' as const, user: 'kim' }
  state.pending = [{ ...pending, member }]
  await view.click('Refresh pairing')
  assert.match(view.text(), /kim.*Existing member/)
  assert.match(view.text(), new RegExp(pending.deviceIdentityFingerprint))
  assert.equal(view.button('Approve device').props.disabled, true)
  await view.check('I verified the applicant')
  assert.equal(view.button('Approve device').props.disabled, true)
  await view.check('I trust this device')
  await view.click('Approve device')
  assert.deepEqual(calls.find(call => call.path.endsWith('/approve'))?.body, {
    version: 1, member, expectedDeviceIdentityFingerprint: pending.deviceIdentityFingerprint,
  })
  assert.match(view.text(), /approved, but not connected/)
})

test('team Main can reject unidentified requests but cannot approve them', async t => {
  const { state, calls } = backend(t, listeningNetwork, [pending])
  state.team = true
  const view = mount(t)
  await flush()
  assert.match(view.text(), /No member identified/)
  assert.equal(view.button('Approve device').props.disabled, true)
  await view.click('Reject request')
  const action = calls.find(call => call.path.endsWith('/reject'))
  assert.equal(action?.method, 'POST')
  assert.deepEqual(action?.body, { expectedDeviceIdentityFingerprint: pending.deviceIdentityFingerprint })
  assert.doesNotMatch(view.text(), /No member identified|approved, but not connected|Request in progress|may have reached/)
})

test('a paired personal Child requests only a device invitation using Main’s advertised endpoint', async t => {
  const { calls } = backend(t, listeningNetwork)
  const main = createLocalMainAdminContext('http://127.0.0.1:3123')
  const view = mount(t, 'NodesView', { ...main, mode: 'child', mainWorkspace: true })
  await flush()
  assert.doesNotMatch(view.text(), /Remove device|Phone access|Approve device|Connection settings|Refresh pairing|Invite a new member/)
  assert.deepEqual(calls.map(call => call.path), ['/nodes/v1'])
  await view.click('Create invitation')
  const encoded = String(view.nodes().find(node => node.props.id === 'device-invitation-text')?.props.value)
  const offer = JSON.parse(atob(encoded.split(':').at(-1)!))
  assert.equal(offer.endpoint, listeningNetwork.endpoint)
  assert.equal(offer.member, undefined)
  assert.deepEqual(calls.filter(c => c.path !== '/nodes/v1').map(c => [c.method, c.path]), [
    ['GET', '/nodes/v1/network'], ['POST', '/pair/v1/offers'],
  ])
})

test('team Main sees paired members; connected team Child can invite but cannot administer, approve or bind an existing account', async t => {
  const { state, calls } = backend(t, listeningNetwork)
  state.team = true
  state.nodes = [{ nodeId: 'node-2', displayName: 'Laptop', role: 'child', connection: 'offline', executionProtocol: 'compatible', workdirs: [], support: { operations: [] } }]
  desktop.teamMode = true
  desktop.desktopTeam.role = 'main'
  t.after(() => { desktop.teamMode = false; desktop.desktopTeam.role = '' })
  const main = createLocalMainAdminContext('http://127.0.0.1:3123')
  const owner = mount(t, 'NodesView', main)
  await flush()
  assert.match(owner.text(), /Linked account.*alex/)
  Object.assign(state.nodes[0], { connection: 'connected', boundUser: 'alex',
    occupancy: { state: 'active', occupiedBy: ['alex'], display: 'headless' } })
  assert.match(owner.text(), /Invite a new member/)
  owner.unmount()
  calls.length = 0
  desktop.desktopTeam.role = 'child'
  const child = mount(t, 'NodesView', { ...main, mode: 'child', mainWorkspace: true })
  await flush()
  assert.match(child.text(), /Invite a new member/)
  assert.match(child.text(), /avatar.*Add device/)
  assert.match(child.text(), /Laptop/)
  assert.match(child.text(), /In use by alex/)
  assert.match(child.text(), /Linked account.*alex/)
  assert.match(child.text(), /No display detected/)
  assert.doesNotMatch(child.text(), /Remove device|Phone access|Approve device|Connection settings|Refresh pairing/)
  assert.deepEqual(calls.map(call => call.path), ['/nodes/v1'])
  await child.click('Invite a new member')
  const offer = calls.find(call => call.method === 'POST')!
  assert.equal(offer.path, '/api/team/account/memberOffer')
  assert.deepEqual(offer.body, {})
  const invitation = () => child.nodes().find(node => node.props.id === 'device-invitation-text')?.props.value
  const payload = JSON.parse(atob(String(invitation()).split(':').at(-1)!))
  assert.deepEqual(payload.member, { kind: 'new' })
  assert.equal(payload.endpoint, listeningNetwork.endpoint)
  assert.equal(child.button('Copy pairing invitation').props.disabled, false)
  state.team = false // A stale backend sending a personal invitation must never be accepted.
  await child.click('Create another invitation')
  assert.equal(invitation(), undefined)
  assert.match(child.text(), /Could not create an invitation/)
  state.team = true
  await child.click('Invite a new member')
  assert.ok(invitation())
  state.fail = true
  await child.click('Refresh')
  assert.equal(invitation(), undefined)
  assert.equal(child.button('Invite a new member').props.disabled, true)
  assert.ok(calls.every(call => call.path === '/nodes/v1' || call.path === '/api/team/account/memberOffer'))
})
