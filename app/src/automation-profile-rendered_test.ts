import { createResourceStores } from './stores/app.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { createRenderer, h, reactive, nextTick, type Component } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import ts from 'typescript'

test('selected automation renders actual metrics, unknown usage, frequency and refresh without model calls', async t => {
  const url = new URL('./components/AutomationProfile.vue', import.meta.url)
  const { i18n } = createRequire(url)('../i18n.ts') as typeof import('./i18n.ts')
  t.after(() => { i18n.global.locale.value = 'en' })
  const loadVue = (file: URL): Component => {
    const parsed = parse(readFileSync(file, 'utf8'))
    const compiled = compileScript(parsed.descriptor, { id: file.pathname, inlineTemplate: true }).content
    const js = ts.transpileModule(compiled, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
    const mod = { exports: {} as { default: Component } }
    const native = createRequire(file)
    const require = (id: string): unknown => {
      if (id.endsWith('useAutomationCatalog.ts')) return { useAutomationCatalog: () => ({ loaded: { value: true }, jobs: { value: [] }, error: { value: '' } }) }
      return id.endsWith('.vue') ? { default: loadVue(new URL(id, file)) } : native(id)
    }
    new Function('require', 'module', 'exports', js)(require, mod, mod.exports)
    return mod.exports.default
  }
  const Profile = loadVue(url)
  interface Node { tag: string; text: string; props: Record<string, unknown>; children: Node[]; parent?: Node }
  const node = (tag: string, text = ''): Node => ({ tag, text, props: {}, children: [] })
  const renderer = createRenderer<Node, Node>({
    createElement: node, createText: text => node('#text', text), createComment: text => node('#comment', text),
    insert: (child, parent, anchor) => { if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1); child.parent = parent; const index = anchor ? parent.children.indexOf(anchor) : -1; if (index < 0) parent.children.push(child); else parent.children.splice(index, 0, child) }, remove(child) { if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1) },  setText: (node, text) => { node.text = text }, setElementText: (node, text) => { node.text = text },
    parentNode: node => node.parent ?? null, nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null, patchProp: (node, key, _previous, value) => { node.props[key] = value },
  })
  const requests: string[] = []
  let fail = false
  let extra: Record<string, unknown> = {}
  let pending: ((response: Response) => void) | undefined
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    requests.push(String(input))
    if (fail) return Response.json({ secret: 'never display' }, { status: 503 })
    if (String(input).includes('delayed') || String(input).includes('period=7d')) return new Promise<Response>(resolve => { pending = resolve })
    return Response.json({ profile: { frequency: { description: 'Explicit full / delta organization', scope: 'current_runtime' }, runs: { total: 1, failed: 0, partial: 0, cancelled: 0, unknown: 0 }, usage: { providerCalls: 3, toolCalls: 2, inputTokens: 0, outputTokens: null, knownUsageCalls: 2, unknownUsageCalls: 1, untrackedSessions: 0 }, coverage: 'partial', window: { from: '2026-10-10T00:00:00.000Z', asOf: '2026-10-11T00:00:00.000Z' }, limitations: ['No cost estimates'], ...extra } })
  })
  const props = reactive({ apiBase: 'https://example.test/projects/current/', featureId: 'system:work-organizer', active: true })
  const root = node('root'), app = renderer.createApp({ render: () => h(Profile, props) })
  app.use(createResourceStores())
  app.mount(root); t.after(() => app.unmount())
  const settle = async () => { await new Promise(resolve => setImmediate(resolve)); await nextTick() }
  await settle()
  const text = (n: Node): string => n.text + n.children.map(text).join(' ')
  assert.match(text(root), /Recorded provider calls 3/); assert.match(text(root), /Input tokens 0.*Output tokens Unknown/)
  assert.match(text(root), /Explicit full \/ delta organization/); assert.match(text(root), /Usage known \/ unknown calls: 2 \/ 1/)
  const find = (n: Node): Node | undefined => n.tag === 'button' ? n : n.children.map(find).find(Boolean)
  ;(find(root)?.props.onClick as () => void)(); await settle()
  assert.equal(requests.length, 2)
  assert.ok(requests.every(url => url === 'https://example.test/projects/current/api/automations/system%3Awork-organizer/profile'))
  fail = true; (find(root)?.props.onClick as () => void)(); await settle()
  assert.match(text(root), /503/); assert.doesNotMatch(text(root), /never display/)
  fail = false; (find(root)?.props.onClick as () => void)(); await settle()
  assert.doesNotMatch(text(root), /503/)
  props.featureId = 'delayed'; await settle(); assert.doesNotMatch(text(root), /Recorded provider calls 3/)
  props.featureId = 'next'; await settle(); assert.match(text(root), /Recorded provider calls 3/)
  pending!(Response.json({ profile: { usage: { providerCalls: 999 }, window: {} } })); await settle()
  assert.doesNotMatch(text(root), /999/); assert.match(text(root), /Recorded provider calls 3/)
  assert.doesNotMatch(text(root), /Distinct batches|Organization results|Schedule attempts ended/)

  const select = (n: Node): Node | undefined => n.tag === 'select' ? n : n.children.map(select).find(Boolean)
  const change = async (value: string) => {
    ;(select(root)!.props.onChange as (event: unknown) => void)({ target: { value } })
    await settle()
  }
  await change('7d')
  assert.equal(requests.at(-1), 'https://example.test/projects/current/api/automations/next/profile?period=7d')
  assert.doesNotMatch(text(root), /Recorded provider calls/)
  const runs = { total: 8, completed: 2, partial: 1, failed: 4, cancelled: 1, running: 0, unknown: 0 }
  const learningOutcomes = { applied: 2, no_change: 1, partial: 1, blocked: 1, draft_only: 1, unknown: 2 }
  extra = { period: '30d', runs, learningOutcomes, daily: [{ date: '2026-10-09', runs, learningOutcomes }],
    learningBatches: { touched: 5, acknowledged: 3, retried: 2, recovered: 1, unfinishedWithWrites: 1, artifacts: 10, events: 20, evaluated: 30, backlog: { pending: 9, parked: 3, running: 2 } } }
  i18n.global.locale.value = 'zh-CN'
  await change('30d')
  assert.match(requests.at(-1)!, /profile\?period=30d$/)
  pending!(Response.json({ profile: { ...extra, period: '7d', frequency: {}, window: {}, usage: {} } })); await settle()
  assert.match(text(root), /已应用 2 · 无变化 1 · 部分完成 1 · 受阻 1 · 仅草稿 1 · 未知 2/)
  assert.match(text(root), /共 5 批，已确认 3 批 · 重试 2 批 · 重试后完成 1 批/)
  assert.match(text(root), /已写入但未确认 1 批.*待处理 9（含搁置 3）· 另有 2 批运行中/)
  assert.match(text(root), /UTC.*2026-10-09.*8 次执行 · 已应用 2.*受阻 1 · 仅草稿 1/)
  assert.doesNotMatch(text(root), /运行 8 次 · 完成 2/)
  assert.doesNotMatch(text(root), /该时段不可用/)
  extra = { executionOutcomes: runs, organizationOutcomes: { completed: 1, partial: 7, running: 0, unknown: 0, committedRuns: 6, patches: 11, coveredCount: 22 },
    daily: [{ date: '2026-10-10', runs, committedRuns: 6 }],
    frequency: { organizer: { preflight: { candidates: 30, eligible: 4, atCapacity: 20, unchanged: 5, busy: 0, cooling: 1, rotations: 3 } } } }
  await change('24h')
  assert.match(text(root), /整理结果.*部分完成 7.*有提交 6 次.*容量排除 20.*待轮换候选 3.*完成 2 · 失败 4/)
  assert.match(text(root), /2026-10-10.*运行 8 次.*有提交 6 次/)
  i18n.global.locale.value = 'en'; await nextTick()
  assert.match(text(root), /3 candidates awaiting rotation/)
  i18n.global.locale.value = 'zh-CN'; await nextTick()
  extra = { sessionMode: 'existing' }
  props.featureId = 'fixed'; await settle()
  assert.match(text(root), /暂无调度观测数据/)
  assert.doesNotMatch(text(root), /已结束的调度尝试/)
  extra.scheduleActivity = { attempts: 3, returned: 2, failed: 1, cancelled: 0, delivered: 1, buffered: 1, partial: true, since: '2026-10-10T01:00:00Z' }
  ;(find(root)?.props.onClick as () => void)(); await settle()
  assert.match(text(root), /调度尝试：3.*返回 2 · 失败 1 · 取消 0.*送达 1、缓冲 1.*观测不完整.*不代表单独调用模型/)
  assert.doesNotMatch(text(root), /tokens|Token|模型调用次数/)
  await change('30d')
  assert.match(text(root), /该时段不可用/)

  // No fresh catalog row: resolve only the job on the current schedule definition.
  const Wrapper = loadVue(new URL('WorkflowAutomationProfile.vue', url))
  const definition = { id: 'schedule:fixed', source: { kind: 'schedule', id: 'fixed' }, nodes: [{ kind: 'schedule-action', job: { id: 'fixed', session: 'existing', target: { sessionId: 'web:private' } } }] }
  const wrapperProps = reactive({ definition, apiBase: 'https://example.test/projects/first/', active: true })
  const wrapped = node('root'), inspector = renderer.createApp({ render: () => h(Wrapper, wrapperProps) })
  extra = { scheduleActivity: { attempts: 0, returned: 0, failed: 0, cancelled: 0, delivered: 0, partial: false, since: '2026-10-10T01:00:00Z' } }
  inspector.mount(wrapped); t.after(() => inspector.unmount()); await settle()
  assert.equal(requests.at(-1), 'https://example.test/projects/first/api/automations/fixed/profile')
  assert.match(text(wrapped), /调度尝试：0.*送达 0、缓冲 未知/)
  assert.doesNotMatch(text(wrapped), /Token|web:private/)
  wrapperProps.apiBase = 'https://example.test/projects/delayed/'; await settle()
  extra = {}
  wrapperProps.apiBase = 'https://example.test/projects/second/'; await settle()
  assert.equal(requests.at(-1), 'https://example.test/projects/second/api/automations/fixed/profile')
  pending!(Response.json({ profile: { frequency: {}, window: {}, runs, usage: {}, scheduleActivity: { attempts: 999 } } })); await settle()
  assert.match(text(wrapped), /暂无调度观测数据/)
  assert.doesNotMatch(text(wrapped), /999/)
})

// Keep the panel height bounded without creating a second scroll target inside it.
test('automation statistics uses one scroll container for metrics and expanded limitations', () => {
  const { descriptor } = parse(readFileSync(new URL('./components/AutomationProfile.vue', import.meta.url), 'utf8'))
  const css = descriptor.styles.map(style => style.content).join('\n')
  const panel = css.match(/\.automation-profile\s*\{([^}]+)\}/)?.[1] ?? ''
  const details = css.match(/\.measurement-body\s*\{([^}]+)\}/)?.[1] ?? ''
  assert.match(panel, /max-height:\s*180px/)
  assert.match(panel, /overflow:\s*auto/)
  assert.match(details, /overflow-wrap:\s*anywhere/)
  assert.doesNotMatch(details, /(?:max-height|overflow(?:-y)?)\s*:/)
})

// A standalone statistics header has nothing above it to separate.
test('history projection keeps navigation but statistics live only in the workflow inspector', () => {
  const profile = parse(readFileSync(new URL('./components/AutomationProfile.vue', import.meta.url), 'utf8')).descriptor
  const chat = readFileSync(new URL('./components/ChatTab.vue', import.meta.url), 'utf8')
  assert.doesNotMatch(profile.styles.map(style => style.content).join('\n'), /border-top\s*:/)
  assert.doesNotMatch(chat, /AutomationConversationProjection|<AutomationProfile/)
  const manager = parse(readFileSync(new URL('./components/WorkflowManager.vue', import.meta.url), 'utf8')).descriptor
  assert.match(manager.template!.content, /<WorkflowAutomationProfile/)
  const wrapper = parse(readFileSync(new URL('./components/WorkflowAutomationProfile.vue', import.meta.url), 'utf8')).descriptor
  assert.match(wrapper.styles.map(style => style.content).join('\n'), /max-height: none;\s+overflow: visible/)
  assert.match(wrapper.template!.content, /<AutomationProfile/)
})
