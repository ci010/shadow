import { createResourceStores } from './stores/app.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { createRenderer, defineComponent, h, nextTick, ref, type Component } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import ts from 'typescript'
const { provideModelSelection } = createRequire(import.meta.url)('./model-selection.ts') as typeof import('./model-selection.ts')


interface Element {
  tag: string
  text: string
  props: Record<string, unknown>
  style: Record<string, string>
  children: Element[]
  parent?: Element
  value?: string
  focused?: boolean
  focus: () => void
  addEventListener: () => void
  getRootNode: () => { activeElement: null }
}
const element = (tag: string, text = ''): Element => ({
  tag, text, props: {}, style: {}, children: [], addEventListener() {}, focus() { this.focused = true }, getRootNode: () => ({ activeElement: null }),
})
const text = (node: Element): string => node.tag === '#comment' ? '' : [node.text, ...node.children.map(text)].join(' ')

function loadComponent(url: URL): Component {
  const { descriptor } = parse(readFileSync(url, 'utf8'))
  const source = compileScript(descriptor, { id: 'auth-test', inlineTemplate: true }).content
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const module = { exports: {} as { default: Component } }
  const require = createRequire(url)
  new Function('require', 'module', 'exports', outputText)(
    (id: string) => id.endsWith('/ComposerPopover.vue') ? { default: defineComponent({
      emits: ['opened', 'closed'],
      setup(_props, { slots, emit }) {
        return () => h('div', [h('button', { onClick: () => emit('opened') }, 'Open settings'),
          h('button', { onClick: () => emit('closed') }, 'Close settings'), slots.trigger?.(), slots.default?.({ close() {} })])
      },
    }) } : id.endsWith('/UiSelect.vue') ? { default: defineComponent({
      props: ['modelValue', 'disabled'], emits: ['update:modelValue'],
      setup(props, { emit, slots }) {
        return () => h('select', { value: props.modelValue, disabled: props.disabled,
          onChange: (value: string) => emit('update:modelValue', value) }, slots.default?.())
      },
    }) } : id.endsWith('.vue') ? { default: loadComponent(new URL(id, url)) }
      : id.endsWith('.png') ? { default: 'fixture-logo.png' } : require(id), module, module.exports,
  )
  return module.exports.default
}

function mount(t: TestContext, props: Record<string, unknown> = {}, shadowDesktop?: unknown, open: (...args: unknown[]) => void = () => {}, component?: Component) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const previousDocumentType = Object.getOwnPropertyDescriptor(globalThis, 'Document')
  const previousShadowRoot = Object.getOwnPropertyDescriptor(globalThis, 'ShadowRoot')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { shadowDesktop, open, addEventListener() {}, removeEventListener() {} } })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { activeElement: null } })
  Object.defineProperty(globalThis, 'Document', { configurable: true, value: class {} })
  Object.defineProperty(globalThis, 'ShadowRoot', { configurable: true, value: class {} })
  const renderer = createRenderer<Element, Element>({
    createElement: element, createText: value => element('#text', value), createComment: value => element('#comment', value),
    insert(node, parent, anchor) {
      if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1)
      node.parent = parent
      const index = anchor ? parent.children.indexOf(anchor) : -1
      parent.children.splice(index < 0 ? parent.children.length : index, 0, node)
    },
    remove(node) { if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1) },
    setText: (node, value) => { node.text = value },
    setElementText: (node, value) => { node.text = value; node.children = [] },
    patchProp: (node, key, _previous, value) => { node.props[key] = value },
    parentNode: node => node.parent ?? null,
    nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
  })
  const root = element('root')
  // Render the production ProviderSetup template; only the generic select widget is stubbed.
  const app = renderer.createApp(component ?? loadComponent(new URL('./ProviderSetup.vue', import.meta.url)), props)
  app.use(createResourceStores())
  app.mount(root)
  t.after(() => {
    app.unmount()
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument)
    else Reflect.deleteProperty(globalThis, 'document')
    if (previousDocumentType) Object.defineProperty(globalThis, 'Document', previousDocumentType)
    else Reflect.deleteProperty(globalThis, 'Document')
    if (previousShadowRoot) Object.defineProperty(globalThis, 'ShadowRoot', previousShadowRoot)
    else Reflect.deleteProperty(globalThis, 'ShadowRoot')
  })
  const nodes = (node: Element = root): Element[] => [node, ...node.children.flatMap(child => nodes(child))]
  const button = (label: string) => {
    const result = nodes().find(node => node.tag === 'button' && (node.props['aria-label'] === label || text(node).includes(label)))
    assert.ok(result, `Missing button: ${label}`)
    return result
  }
  const click = async (label: string) => {
    const target = button(label)
    assert.notEqual(target.props.disabled, true)
    await (target.props.onClick as () => Promise<void>)()
    await nextTick()
  }
  return { root, nodes, button, click, text: () => text(root) }
}

const status = { provider: 'copilot', authMode: 'copilot', ready: true, hasApiKey: false, model: 'model' }
const flush = () => new Promise<void>(resolve => setImmediate(resolve))

for (const host of ['github.com', 'octocat.ghe.com']) {
  for (const desktop of [false, true]) {
    test(`${host} device flow renders selected host, locks inputs and opens the returned ${desktop ? 'desktop' : 'web'} link`, async t => {
      const posts: Record<string, unknown>[] = []
      const opened: unknown[][] = []
      let complete!: (response: Response) => void
      t.mock.method(globalThis, 'fetch', async (_input, init) => {
        if (init?.method === 'DELETE') return Response.json({ state: 'cancelled' })
        posts.push(JSON.parse(String(init?.body)))
        return await new Promise<Response>(resolve => { complete = resolve })
      })
      const view = mount(t, { apiBase: 'http://fixture.invalid', status: { ...status, host }, mode: 'edit' },
        desktop ? { copilotLoginHostSupport: true, openCopilotLogin: async (uri: string) => { opened.push([uri]) } } : undefined,
        (...args) => { opened.push(args) })
      assert.match(view.text(), new RegExp(`Current Copilot host: ${host.replaceAll('.', '\\.')}`))
      const select = () => view.nodes().find(node => node.tag === 'select')!
      assert.equal(select().props.value, host === 'github.com' ? 'github' : 'enterprise')
      if (host !== 'github.com') assert.equal(view.nodes().find(node => node.tag === 'input' && node.props.placeholder === 'octocat')?.value, host.replace('.ghe.com', ''))
      const starting = view.click('Sign in with GitHub Copilot')
      await nextTick()
      assert.equal(select().props.disabled, true, 'host is locked while POST is outstanding')
      complete(Response.json({ loginId: posts[0]!.attemptId, state: 'pending', host,
        userCode: 'ABCD-EFGH', verificationUri: `https://${host}/login/device`, expiresAt: 4_000_000_000_000, intervalMs: 5000 }))
      await starting
      assert.equal(posts[0]?.host, host)
      assert.equal(select().props.disabled, true)
      if (host !== 'github.com') assert.equal(view.nodes().find(node => node.tag === 'input' && node.props.placeholder === 'octocat')?.props.disabled, true)
      await view.click(`Open ${host}/login/device`)
      assert.deepEqual(opened, desktop ? [[`https://${host}/login/device`]] : [[`https://${host}/login/device`, '_blank', 'noopener,noreferrer']])
      await view.click('Cancel login')
      assert.equal(select().props.disabled, false)
      const retry = view.click('Retry GitHub Copilot login')
      await nextTick()
      assert.equal(posts[1]?.host, host)
      complete(Response.json({ loginId: posts[1]!.attemptId, state: 'denied', host, errorCode: 'denied' }))
      await retry
      assert.equal(select().props.value, host === 'github.com' ? 'github' : 'enterprise')
      assert.match(view.text(), /authorization was denied/)
    })
  }
}

test('enterprise picker blocks invalid input, preserves it on retry, and sign-out identifies active rather than selected host', async t => {
  const posts: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    if (new URL(String(input)).pathname.endsWith('/logout')) return Response.json({ authenticated: false })
    posts.push(JSON.parse(String(init?.body)))
    return Response.json({ loginId: posts.at(-1)!.attemptId, state: 'expired', host: posts.at(-1)!.host, errorCode: 'expired' })
  })
  const view = mount(t, { apiBase: 'http://fixture.invalid', status: { ...status, host: 'github.com' }, mode: 'edit' })
  const select = view.nodes().find(node => node.tag === 'select')!
  ;(select.props.onChange as (value: string) => void)('enterprise')
  await nextTick()
  const input = view.nodes().find(node => node.tag === 'input' && node.props.placeholder === 'octocat')!
  const setHost = async (value: string) => {
    ;(input.props['onUpdate:modelValue'] as (value: string) => void)(value)
    await nextTick()
  }
  for (const invalid of ['', 'github.com', 'https://octocat.ghe.com', 'octocat.ghe.com/path', 'ghe.com', 'nested.octocat.ghe.com', 'octocat.ghe.com', '-octocat', 'octocat-', 'xn--test', 'octo_cat']) {
    await setHost(invalid)
    assert.equal(view.button('Sign in with GitHub Copilot').props.disabled, true)
    assert.equal(input.props['aria-invalid'], true)
  }
  assert.equal(posts.length, 0)
  await setHost('Octocat')
  await view.click('Sign in with GitHub Copilot')
  assert.equal(posts[0]?.host, 'octocat.ghe.com')
  assert.equal(input.value, 'Octocat')
  await view.click('Retry GitHub Copilot login')
  assert.equal(posts[1]?.host, 'octocat.ghe.com')
  await view.click('Sign out of GitHub Copilot')
  assert.match(view.text(), /Remove provider .* and its saved Copilot sign-in on github.com/)
  assert.match(view.text(), /Other instances, including accounts on the same host/)
  await view.click('Sign out of GitHub Copilot')
  await flush()
  assert.match(view.text(), /Signed out of Copilot instance .* on github.com/)
})

test('provider cards show a credit meter, a balance without a meter, unavailable usage and per-provider readiness independently', async t => {
  let finishCredits!: (response: Response) => void
  const credits = new Promise<Response>(resolve => { finishCredits = resolve })
  let finishOtherStatus!: (response: Response) => void
  const otherStatus = new Promise<Response>(resolve => { finishOtherStatus = resolve })
  const paths: string[] = []
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(String(input))
    const path = url.pathname
    paths.push(path + url.search)
    if (path === '/api/provider/setup') {
      const provider = url.searchParams.get('provider')
      if (provider === 'copilot') return Response.json({ provider: 'copilot', authMode: 'copilot', host: 'github.com', model: 'claude-sonnet-4.6', ready: true, hasApiKey: false })
      if (provider === 'ds') return Response.json({ provider: 'ds', type: 'deepseek', authMode: 'api-key', model: '', ready: false, hasApiKey: true, reason: 'invalid_credentials' })
      if (provider === 'other') return otherStatus
    }
    switch (path) {
      case '/api/provider/configured': return Response.json({ providers: [
        { provider: 'copilot', authMode: 'copilot', host: 'github.com', hasApiKey: false },
        { provider: 'ds', type: 'deepseek', authMode: 'api-key', hasApiKey: true },
        { provider: 'other', type: 'copilot-v2', authMode: 'copilot', host: 'github.com', hasApiKey: false },
      ] })
      case '/api/provider/usage/copilot': return credits
      case '/api/provider/usage/ds': return Response.json({ kind: 'deepseek-balance', sufficient: false, balances: [{ currency: 'USD', total: '0.00' }] })
      case '/api/provider/usage/other': return new Response('synthetic sensitive upstream error', { status: 500 })
      default: return Response.json({})
    }
  })
  const view = mount(t, { apiBase: 'http://fixture.invalid', status, available: true, active: true, checking: false, error: '' }, undefined,
    undefined, loadComponent(new URL('./components/ProvidersView.vue', import.meta.url)))
  for (let i = 0; i < 10 && !view.text().includes('AI credit allowance unavailable'); i++) await flush()
  assert.ok(paths.includes('/api/provider/usage/copilot'), `${paths.join(', ')}: ${view.text()}`)
  assert.ok(paths.includes('/api/provider/setup?provider=copilot'))
  assert.ok(paths.includes('/api/provider/setup?provider=ds'))
  assert.ok(paths.includes('/api/provider/setup?provider=other'))
  assert.match(view.text(), /Checking account usage…/)
  assert.match(view.text(), /API balance: 0\.00 USD/)
  assert.match(view.text(), /Balance is insufficient for API calls/)
  assert.match(view.text(), /AI credit allowance unavailable/)
  assert.doesNotMatch(view.text(), /synthetic sensitive upstream error/)
  assert.equal(view.nodes().filter(node => node.tag === 'progress').length, 0)
  const states = () => view.nodes().filter(node => node.tag === 'span' && String(node.props.class ?? '').includes('provider-state')).map(node => node.text)
  assert.deepEqual(states(), ['Ready', 'Needs attention', 'Checking'])
  finishCredits(Response.json({ kind: 'copilot-credits', used: 5475, allowance: 1_000_000 }))
  finishOtherStatus(new Response('upstream failure', { status: 500 }))
  await flush()
  const meters = view.nodes().filter(node => node.tag === 'progress')
  assert.equal(meters.length, 1)
  assert.equal(meters[0]?.props.value, 5475 / 1_000_000)
  assert.equal(meters[0]?.props['aria-label'], '5,475 / 1,000,000 AI credits')
  assert.match(view.text(), /5,475 \/ 1,000,000 AI credits/)
  assert.deepEqual(states(), ['Ready', 'Needs attention', 'Configured'])
  assert.doesNotMatch(view.text(), /\bSelected\b/)
})

test('provider edit mapping retains host when Copilot is not the selected provider', () => {
  const source = readFileSync(new URL('./components/ProvidersView.vue', import.meta.url), 'utf8')
  assert.match(source, /baseUrl: item\.baseUrl, host: item\.host, [^\n]*ready: false/)
})


for (const host of ['github.com', 'msft.ghe.com']) {
  test(`older Desktop cannot misdirect ${host} authentication by ignoring the URI`, async t => {
    let opens = 0
    t.mock.method(globalThis, 'fetch', async (_input, init) => {
      if (init?.method === 'DELETE') return Response.json({ state: 'cancelled' })
      const request = JSON.parse(String(init?.body))
      return Response.json({ loginId: request.attemptId, state: 'pending', host,
        userCode: 'ABCD-EFGH', verificationUri: `https://${host}/login/device`, expiresAt: 4_000_000_000_000, intervalMs: 5000 })
    })
    // The old bridge accepts no URI and always opens github.com.
    const view = mount(t, { apiBase: 'http://fixture.invalid', status: { ...status, host }, mode: 'edit' },
      { openCopilotLogin: async () => { opens++ } })
    await view.click('Sign in with GitHub Copilot')
    await view.click(`Open ${host}/login/device`)
    if (host === 'github.com') assert.equal(opens, 1)
    else {
      assert.equal(opens, 0)
      assert.match(view.text(), /Could not open the browser. Open https:\/\/msft\.ghe\.com\/login\/device manually/)
    }
  })
}


for (const provider of ['agnes', 'deepseek', 'openai', 'anthropic', 'openrouter', 'gemini', 'groq']) {
  test(`${provider} built-in connection hides URL and leaves endpoint selection to Main`, async t => {
    let body: Record<string, unknown> | undefined
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      body = JSON.parse(String(init?.body))
      return Response.json({ provider, authMode: 'api-key', ready: true, hasApiKey: true, model: 'fixture-model' })
    })
    const view = mount(t, { apiBase: 'http://fixture.invalid', mode: 'edit', status: {
      provider, authMode: 'api-key', ready: true, hasApiKey: true, model: 'fixture-model',
      baseUrl: 'https://existing-gateway.invalid/v1',
    } })
    assert.ok(!view.nodes().some(node => node.tag === 'input' && node.props.type === 'url'))
    const form = view.nodes().find(node => node.tag === 'form')!
    await (form.props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault() {} })
    assert.equal(body?.provider, provider)
    assert.ok(body && !('baseUrl' in body), 'omitting the endpoint preserves an existing override and uses defaults for new connections')
  })
}

test('custom connection still exposes and submits its required endpoint', async t => {
  let body: Record<string, unknown> | undefined
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    body = JSON.parse(String(init?.body))
    return Response.json({ provider: 'local', authMode: 'none', ready: true, hasApiKey: false, model: 'local-model' })
  })
  const view = mount(t, { apiBase: 'http://fixture.invalid', mode: 'edit', status: {
    provider: 'local', authMode: 'none', ready: true, hasApiKey: false, model: 'local-model', baseUrl: 'http://127.0.0.1:11434/v1',
  } })
  const input = view.nodes().find(node => node.tag === 'input' && node.props.type === 'url')!
  assert.ok(input)
  assert.equal(input.props.required, true)
  const form = view.nodes().find(node => node.tag === 'form')!
  await (form.props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault() {} })
  assert.equal(body?.baseUrl, 'http://127.0.0.1:11434/v1')
})


test('Agnes permission denial is distinct from invalid credentials in the save failure', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ provider: 'agnes', authMode: 'api-key', ready: false, hasApiKey: true, model: 'agnes-3.0-flash', reason: 'permission_denied' }))
  const view = mount(t, { apiBase: 'http://fixture.invalid', mode: 'edit', status: {
    provider: 'agnes', authMode: 'api-key', ready: true, hasApiKey: true, model: 'agnes-3.0-flash',
  } })
  const form = view.nodes().find(node => node.tag === 'form')!
  await (form.props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault() {} })
  await nextTick()
  assert.match(view.text(), /provider denied access/i)
  assert.doesNotMatch(view.text(), /Credentials were rejected/)
})


test('named DeepSeek edit keeps stable identity, type and key while renaming', async t => {
  const bodies: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    return Response.json({ provider: 'work', type: 'deepseek', authMode: 'api-key', ready: true, hasApiKey: true, model: 'deepseek-flash@work' })
  })
  const view = mount(t, { apiBase: 'http://fixture.invalid', mode: 'edit', status: {
    provider: 'work', type: 'deepseek', name: 'Work account', authMode: 'api-key', ready: true, hasApiKey: true, model: 'deepseek-flash@work',
  } })
  const name = view.nodes().find(node => node.tag === 'input' && node.props.maxlength === '100')!
  ;(name.props['onUpdate:modelValue'] as (value: string) => void)('Renamed')
  await nextTick()
  await view.click('Rename')
  assert.deepEqual(bodies[0], { provider: 'work', type: 'deepseek', name: 'Renamed' })
  const form = view.nodes().find(node => node.tag === 'form')!
  await (form.props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault() {} })
  assert.equal(bodies[1].provider, 'work')
  assert.equal(bodies[1].type, 'deepseek')
  assert.equal(bodies[1].apiKey, undefined)
  assert.equal(bodies[1].model, 'deepseek-flash@work')
})


test('adding the same provider type twice generates distinct stable instance IDs', async t => {
  const ids: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const input = JSON.parse(String(init?.body))
    assert.equal(input.type, 'deepseek')
    assert.equal(input.provider, undefined)
    const provider = ids.length ? `deepseek-${ids.length + 1}` : 'deepseek'
    ids.push(provider)
    return Response.json({ provider, type: input.type, authMode: 'api-key', ready: true, hasApiKey: true, model: 'deepseek-flash' })
  })
  for (let i = 0; i < 2; i++) await t.test(`connection ${i}`, async child => {
    const view = mount(child, { apiBase: 'http://fixture.invalid', mode: 'add', status: null, excludedProviders: ['deepseek'] })
    const select = view.nodes().find(node => node.tag === 'select')!
    const handlers = Array.isArray(select.props.onChange) ? select.props.onChange : [select.props.onChange]
    for (const handler of handlers) (handler as (value: string) => void)('deepseek')
    await nextTick()
    const form = view.nodes().find(node => node.tag === 'form')!
    await (form.props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault() {} })
  })
  assert.deepEqual(ids, ['deepseek', 'deepseek-2'])
})


test('rendered model menu distinguishes same-type accounts and renames without changing selection', async t => {
  const current = ref('same@account-a')
  const providers = ref([{ id: 'account-a', type: 'deepseek', name: 'Personal' }, { id: 'account-b', type: 'deepseek', name: 'Work' }])
  const selector = loadComponent(new URL('./components/ModelSelector.vue', import.meta.url))
  const wrapper = defineComponent({ setup() {
    provideModelSelection({ current, providers, options: ref(['same@account-a', 'same@account-b']),
      disabled: ref(false), loading: ref(false), error: ref(''), async select(value) { current.value = value } })
    return () => h(selector)
  } })
  const view = mount(t, {}, undefined, undefined, wrapper)
  assert.match(view.text(), /Personal · DeepSeek/)
  assert.match(view.text(), /Work · DeepSeek/)
  const search = view.nodes().find(node => node.tag === 'input' && node.props.type === 'search')!
  ;(search.props['onUpdate:modelValue'] as (value: string) => void)('work')
  await nextTick()
  const options = () => view.nodes().filter(node => node.tag === 'button' && String(node.props.class).includes('model-option'))
  assert.equal(options().length, 1)
  await (options()[0].props.onClick as () => Promise<void>)()
  await nextTick()
  assert.equal(current.value, 'same@account-b')
  providers.value[1].name = 'Office'
  ;(search.props['onUpdate:modelValue'] as (value: string) => void)('office')
  await nextTick()
  assert.equal(current.value, 'same@account-b')
  assert.equal(options().length, 1)
  assert.match(view.text(), /Office · DeepSeek/)
  assert.equal(options()[0].props.title, 'same@account-b')
})

test('named Copilot title and sign-out identify the instance and preserve same-host accounts', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ authenticated: false }))
  const view = mount(t, { apiBase: 'http://fixture.invalid', mode: 'edit', status: {
    ...status, provider: 'account-work', type: 'copilot', name: 'Work GitHub', host: 'github.com',
  } })
  assert.match(view.text(), /Work GitHub · GitHub Copilot settings/)
  await view.click('Sign out of GitHub Copilot')
  assert.match(view.text(), /Remove provider .* \(account-work\) and its saved Copilot sign-in on github.com/)
  assert.match(view.text(), /Other instances, including accounts on the same host/)
  await view.click('Sign out of GitHub Copilot')
  assert.match(view.text(), /Signed out of Copilot instance Work GitHub/)
})


test('new Copilot connection registers explicit v2 before login and keeps its stable ID', async t => {
  const posts: { url: string; body: Record<string, unknown> }[] = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const body = JSON.parse(String(init?.body))
    posts.push({ url: String(url), body })
    if (String(url).includes('/api/provider/instances')) return Response.json({ provider: 'copilot' })
    return Response.json({ loginId: body.attemptId, host: 'github.com', state: 'succeeded' })
  })
  const view = mount(t, { apiBase: 'http://fixture.invalid', mode: 'add', status: null })
  await view.click('GitHub Copilot')
  assert.match(view.text(), /v2/)
  assert.match(view.text(), /only the copilot scope/)
  assert.match(view.text(), /official app rather than Shadow/)
  await view.click('Sign in with GitHub Copilot')
  assert.equal(posts.length, 2)
  assert.equal(posts[0].body.type, 'copilot-v2')
  assert.equal(posts[0].body.provider, undefined)
  assert.equal(new URL(posts[1].url).searchParams.get('provider'), 'copilot')
  assert.equal(posts[1].body.reauthenticate, true)
})

for (const type of ['copilot', 'copilot-v2']) {
  test(`setup retry preserves immutable existing ${type} when registering a display name`, async t => {
    const bodies: Record<string, unknown>[] = []
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      const body = JSON.parse(String(init?.body))
      bodies.push(body)
      return Response.json(String(url).includes('/api/provider/instances') ? { ok: true }
        : { loginId: body.attemptId, host: 'github.com', state: 'succeeded' })
    })
    const view = mount(t, { apiBase: 'http://fixture.invalid', mode: 'setup', status: { ...status, type, name: 'Existing' } })
    await view.click('Sign in with GitHub Copilot')
    assert.equal(bodies[0].type, type)
    assert.equal(bodies[0].provider, 'copilot')
  })
}


test('retired authentication status explains reconfiguration without offering the old sign-in flow', t => {
  const view = mount(t, { apiBase: 'http://fixture.invalid', mode: 'setup', status: { ...status, type: 'copilot-v1', authMode: 'api-key', ready: false, reason: 'retired_copilot' } })
  assert.match(view.text(), /no longer supported/)
  assert.match(view.text(), /change its configured type to copilot or copilot-v2/)
  assert.doesNotMatch(view.text(), /GitHub Copilot v1/)
})


test('new provider names follow Copilot, GHE and API choices until manually edited', async t => {
  const view = mount(t, { apiBase: 'http://fixture.invalid', status: null, mode: 'add' })
  const name = () => view.nodes().find(node => node.tag === 'input')!
  const select = () => view.nodes().find(node => node.tag === 'select')!
  const choose = async (value: string) => {
    const handlers = select().props.onChange
    for (const handler of Array.isArray(handlers) ? handlers : [handlers]) {
      ;(handler as (value: string) => void)(value)
    }
    await nextTick()
  }
  assert.equal(name().value, 'OpenAI')
  await choose('anthropic')
  assert.equal(name().value, 'Anthropic')
  await choose('custom')
  assert.equal(name().value, 'local')
  const custom = view.nodes().find(node => node.tag === 'input' && node.props.placeholder === 'local')!
  ;(custom.props['onUpdate:modelValue'] as (value: string) => void)('my-api')
  await nextTick()
  assert.equal(name().value, 'my-api')
  await view.click('GitHub Copilot')
  assert.equal(name().value, 'GitHub Copilot')
  await choose('enterprise')
  assert.equal(name().value, 'GitHub Copilot (GHE)')
  const host = view.nodes().find(node => node.tag === 'input' && node.props.placeholder === 'octocat')!
  ;(host.props['onUpdate:modelValue'] as (value: string) => void)('octocat')
  await nextTick()
  assert.equal(name().value, 'GitHub Copilot (octocat.ghe.com)')
  ;(name().props['onUpdate:modelValue'] as (value: string) => void)('My connection')
  await choose('github')
  assert.equal(name().value, 'My connection')
  await view.click('API key / local provider')
  assert.equal(name().value, 'My connection')
  ;(name().props['onUpdate:modelValue'] as (value: string) => void)(' ')
  await nextTick()
  assert.equal(view.button('Save provider connection').props.disabled, true)
  await view.click('GitHub Copilot')
  assert.equal(name().value, ' ')
  assert.equal(view.button('Sign in with GitHub Copilot').props.disabled, true)
})

test('existing provider names are not replaced by host defaults', async t => {
  const view = mount(t, { apiBase: 'http://fixture.invalid', status: { ...status, name: 'GitHub Copilot' }, mode: 'edit' })
  const select = view.nodes().find(node => node.tag === 'select')!
  ;(select.props.onChange as (value: string) => void)('enterprise')
  await nextTick()
  assert.equal(view.nodes().find(node => node.tag === 'input')!.value, 'GitHub Copilot')
})

test('DeepSeek Account tab starts an isolated browser login, opens official desktop link and cancels on leave', async t => {
  const requests: Array<{ url: string; method: string; body: unknown }> = []
  const opened: string[] = []
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    requests.push({ url: String(input), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined })
    if (String(input).includes('/api/provider/instances')) return Response.json({ provider: 'deepseek-account' })
    return Response.json({ loginId: 'synthetic-login', state: 'pending', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?id=synthetic' })
  })
  const view = mount(t, { apiBase: 'http://fixture.invalid', mode: 'add', status: null }, { openExternal: async (url: string) => { opened.push(url) } })
  await view.click('DeepSeek Account')
  assert.match(view.text(), /not a free API guarantee/)
  assert.equal(view.nodes().some(node => node.props.type === 'password'), false)
  await view.click('Sign in with DeepSeek Account')
  assert.equal((requests[0]?.body as { type: string }).type, 'deepseek-account')
  assert.equal((requests[0]?.body as { name: string }).name, 'DeepSeek Account')
  assert.match(requests[1]!.url, /\/api\/deepseek-account\/login\?provider=deepseek-account$/)
  assert.deepEqual(opened, ['https://platform.deepseek.com/dsh/authorize?id=synthetic'])
  assert.ok(view.nodes().some(node => node.tag === 'a' && node.props.href === opened[0]))
  await view.click('Cancel login')
  assert.equal(requests.at(-1)?.method, 'DELETE')
  assert.equal(opened.length, 1)
})

test('DeepSeek Account edit keeps model and instance identity, never renders API key controls', async t => {
  const calls: unknown[] = []
  t.mock.method(globalThis, 'fetch', async (_input, init) => {
    calls.push(JSON.parse(String(init?.body)))
    return Response.json({ provider: 'named-account', type: 'deepseek-account', authMode: 'deepseek-account', hasApiKey: false, ready: true, model: 'deepseek-v4-pro@named-account' })
  })
  const view = mount(t, { apiBase: 'http://fixture.invalid', mode: 'edit', status: {
    provider: 'named-account', type: 'deepseek-account', authMode: 'deepseek-account', name: 'Work account', ready: true, hasApiKey: false, model: 'deepseek-v4-pro@named-account',
  } })
  assert.equal(view.nodes().some(node => node.props.type === 'password'), false)
  await view.click('Save provider connection')
  assert.deepEqual(calls, [{ provider: 'named-account', type: 'deepseek-account', name: 'Work account', model: 'deepseek-v4-pro' }])
})

for (const mode of ['add', 'setup', 'edit']) {
  test(`custom endpoint ${mode} normalizes identifiers without changing the display name`, async t => {
    const requests: Record<string, unknown>[] = []
    t.mock.method(globalThis, 'fetch', async (_input, init) => {
      const body = JSON.parse(String(init?.body))
      requests.push(body)
      return Response.json({ ...body, authMode: 'none', ready: true, hasApiKey: false })
    })
    const view = mount(t, { apiBase: 'http://fixture.invalid', mode, status: mode === 'edit'
      ? { provider: 'existing-endpoint', type: 'nvidia', name: 'Nvidia', model: 'test-model', baseUrl: 'http://localhost:1234/v1', authMode: 'none', ready: true, hasApiKey: false }
      : { provider: 'openai', type: 'openai', model: 'gpt-4.1', authMode: 'api-key', ready: false, hasApiKey: false } })
    if (mode !== 'edit') {
      const select = view.nodes().find(node => node.tag === 'select')!
      const handlers = select.props.onChange
      for (const handler of Array.isArray(handlers) ? handlers : [handlers]) (handler as (value: string) => void)('custom')
      await nextTick()
      const update = (placeholder: string, value: string) => {
        const input = view.nodes().find(node => node.tag === 'input' && node.props.placeholder === placeholder)!
        ;(input.props['onUpdate:modelValue'] as (value: string) => void)(value)
      }
      const custom = view.nodes().find(node => node.tag === 'input' && node.props.placeholder === 'local')!
      assert.equal(new RegExp(`^(?:${custom.props.pattern})$`).test('Nvidia'), true)
      update('local', 'Nvidia')
      update('Model ID from your provider', 'test-model')
      const base = view.nodes().find(node => node.tag === 'input' && node.props.type === 'url')!
      ;(base.props['onUpdate:modelValue'] as (value: string) => void)('http://localhost:1234/v1')
      await nextTick()
    }
    await (view.nodes().find(node => node.tag === 'form')!.props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault() {} })
    assert.equal(requests.length, 1)
    assert.equal(requests[0]!.type, 'nvidia')
    assert.equal(requests[0]!.name, 'Nvidia')
    assert.equal(requests[0]!.baseUrl, 'http://localhost:1234/v1')
    assert.equal(requests[0]!.model, 'test-model')
    if (mode === 'add') assert.equal(requests[0]!.provider, undefined)
    else assert.equal(requests[0]!.provider, mode === 'edit' ? 'existing-endpoint' : 'nvidia')
  })
}


test('composer usage is demand-loaded and follows the exact provider instance', async t => {
  const current = ref('same@copilot-personal')
  const requests: { url: string; signal?: AbortSignal | null; resolve: (response: Response) => void }[] = []
  t.mock.method(globalThis, 'fetch', (input, init) => new Promise<Response>(resolve => {
    requests.push({ url: String(input), signal: init?.signal, resolve })
  }))
  const selector = loadComponent(new URL('./components/ModelSelector.vue', import.meta.url))
  const wrapper = defineComponent({ setup() {
    provideModelSelection({ current, providers: ref([
      { id: 'copilot-personal', type: 'copilot' }, { id: 'copilot-work', type: 'copilot-v2' },
      { id: 'billing-main', type: 'deepseek' }, { id: 'other', type: 'openai' },
    ]), options: ref([]), disabled: ref(false), loading: ref(false), error: ref(''), async select() {} })
    return () => h(selector, { settings: {}, usageApiBase: 'http://fixture.invalid' })
  } })
  const view = mount(t, {}, undefined, undefined, wrapper)
  const row = () => view.nodes().find(node => node.props.class === 'model-usage-row')
  const requested = (index: number, id: string) => assert.equal(new URL(requests[index]!.url).pathname, `/api/provider/usage/${id}`)
  assert.equal(requests.length, 0)
  assert.equal(row(), undefined)
  await view.click('Open settings')
  requested(0, 'copilot-personal')
  assert.equal(row(), undefined)
  current.value = 'same@copilot-work'
  await nextTick()
  assert.equal(requests[0]!.signal?.aborted, true)
  requested(1, 'copilot-work')
  requests[0]!.resolve(Response.json({ kind: 'copilot-credits', used: 8, allowance: 10 }))
  await flush()
  assert.equal(row(), undefined)
  requests[1]!.resolve(Response.json({ kind: 'copilot-credits', used: 2, allowance: 10 }))
  await flush()
  const credits = row()!
  assert.ok(text(credits).includes('2 / 10 AI credits'))
  assert.equal(credits.tag, 'div')
  assert.equal(credits.props.tabindex, undefined)
  const siblings = credits.parent!.children
  assert.equal(siblings[siblings.indexOf(credits) + 1], view.button('Model'))
  assert.equal(view.nodes(credits).find(node => node.tag === 'progress')?.props.value, 2)
  await view.click('Model')
  assert.equal(view.nodes().find(node => node.props.type === 'search')?.focused, true)
  assert.equal(row(), undefined)
  current.value = 'same@billing-main'
  await nextTick()
  assert.equal(requests.length, 2)
  await view.click('Back to model settings')
  assert.equal(view.button('Model').focused, true)
  requested(2, 'billing-main')
  requests[2]!.resolve(Response.json({ kind: 'deepseek-balance', sufficient: true, balances: [{ currency: 'USD', total: '12.30' }] }))
  await flush()
  assert.match(text(row()!), /API balance: 12.30 USD/)
  assert.equal(view.nodes(row()).some(node => node.tag === 'progress'), false)
  current.value = 'same@other'
  await nextTick()
  assert.equal(requests.length, 3)
  assert.equal(row(), undefined)
  current.value = 'same@billing-main'
  await nextTick()
  assert.match(text(row()!), /API balance: 12.30 USD/)
  assert.equal(requests.length, 3)
  await view.click('Close settings')
  await view.click('Open settings')
  assert.match(text(row()!), /API balance: 12.30 USD/)
  assert.equal(requests.length, 3)
  current.value = 'same@copilot-personal'
  await nextTick()
  await view.click('Close settings')
  assert.equal(requests[3]!.signal?.aborted, true)
  assert.equal(row(), undefined)
})

test('rendered OpenRouter setup saves an API key with no model', async t => {
  const bodies: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    return Response.json({ provider: 'openrouter', type: 'openrouter', authMode: 'api-key', ready: true, hasApiKey: true, model: '' })
  })
  const view = mount(t, { apiBase: 'http://fixture.invalid', status: null, mode: 'setup' })
  const select = view.nodes().find(node => node.tag === 'select')!
  const handlers = Array.isArray(select.props.onChange) ? select.props.onChange : [select.props.onChange]
  for (const handler of handlers) (handler as (value: string) => void)('openrouter')
  await nextTick()
  const model = view.nodes().find(node => node.tag === 'input' && node.props.placeholder === 'Model ID from your provider')!
  assert.equal(model.value, '')
  assert.equal(model.props.required, false)
  const key = view.nodes().find(node => node.tag === 'input' && node.props.type === 'password')!
  ;(key.props['onUpdate:modelValue'] as (value: string) => void)('fixture-router')
  const form = view.nodes().find(node => node.tag === 'form')!
  await (form.props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault() {} })
  assert.deepEqual(bodies, [{ provider: 'openrouter', type: 'openrouter', name: 'OpenRouter', apiKey: 'fixture-router' }])
})

test('rendered model picker pages large catalogs and searches beyond the first page', async t => {
  const current = ref('gpt-4.1@openai')
  const selector = loadComponent(new URL('./components/ModelSelector.vue', import.meta.url))
  const wrapper = defineComponent({ setup() {
    provideModelSelection({ current, providers: ref([{ id: 'router', type: 'openrouter', name: 'Routing account' }]),
      options: ref(Array.from({ length: 155 }, (_, index) => `vendor/model-${index}:free@router`)),
      disabled: ref(false), loading: ref(false), error: ref(''), async select(value) { current.value = value } })
    return () => h(selector)
  } })
  const view = mount(t, {}, undefined, undefined, wrapper)
  const options = () => view.nodes().filter(node => node.tag === 'button' && String(node.props.class).includes('model-option'))
  assert.equal(options().length, 60)
  await view.click('Next models')
  assert.match(view.text(), /61–120 of 156 models/)
  const search = view.nodes().find(node => node.tag === 'input' && node.props.type === 'search')!
  ;(search.props['onUpdate:modelValue'] as (value: string) => void)('vendor/model-154:free')
  await nextTick()
  assert.equal(options().length, 1)
  await (options()[0].props.onClick as () => Promise<void>)()
  assert.equal(current.value, 'vendor/model-154:free@router')
})
