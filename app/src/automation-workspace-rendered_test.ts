import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'

const root = fileURLToPath(new URL('../..', import.meta.url))
const desktopRequire = createRequire(new URL('../../desktop/package.json', import.meta.url))
const { build } = desktopRequire('esbuild') as typeof import('esbuild')

// Exercise the shared workbench with feature identities, not an Encapsulation
// name exception. Every variant also covers ordinary responses without receipts.
for (const variant of [
  { id: 'learning:encapsulator', name: 'Encapsulation', source: 'learning' },
  { id: 'learning:reflector', name: 'Reflector', source: 'learning' },
  { id: 'default:work-dispatch-v1', name: 'Work dispatch', source: 'system' },
  { id: 'cron:weekly', name: 'Weekly report', source: 'cron' },
  { id: 'cron:workflow-transition', name: 'Weekly report', source: 'cron', transition: true },
]) test(variant.transition ? 'Workflow conversation loading and empty states stay inside the workbench' : `${variant.id}: ordinary conversation layout keeps results exclusively in history`, {
  timeout: 90_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'Electron requires a display server.' : false,
}, async t => {
  const directory = resolve(root, '.test-artifacts', `automations-${randomUUID()}`)
  await mkdir(directory, { recursive: true })
  const workflow = { id: 'schedule:fixture', name: variant.name, revision: 1, enabled: true,
    source: { kind: 'schedule', id: 'fixture' }, nodes: [{ kind: 'schedule-action', action: 'agent', job: { session: 'fresh' } }] }
  const automation = { ...variant, session: 'fresh', schedule: '0 9 * * 1', task: 'Review recent work', enabled: true,
    workflow: { id: workflow.id, pending: 0, blocked: 0 } }
  const runs = Array.from({ length: 65 }, (_, index) => ({
    id: `run-${index}`, sessionId: `cron:run-${index}`, startedAt: new Date(Date.UTC(2026, 8, 30, 0, -index)).toISOString(),
    status: index === 2 ? 'failed' : index === 3 ? 'running' : index === 9 ? 'cancelled' : 'completed', title: `Saved conversation ${index} ${'Long prompt text '.repeat(20)}`,
    ...(index === 0 ? { learning: { status: 'partial', summary: 'Recovered saved result. Reviewed both assigned Wiki pages. One conditional decision persisted; a source page still needs review.\n\n' + 'Evidence remains conditional; preserve the full summary.\n'.repeat(100) + '\nEND OF LONG SUMMARY', artifacts: 1, events: 1, evaluated: 0 } } : {}),
  }))
  for (const [index, status] of [[4, 'applied'], [5, 'no_change'], [6, 'blocked'], [7, 'draft_only']] as const) {
    runs[index]!.learning = { status, summary: `Synthetic run result cron:run-${index}`, artifacts: 0, events: 0, evaluated: 0 }
  }
  const offsets: number[] = []
  const fileRequests: string[] = []
  const changeRequests: string[] = []
  const unexpected: string[] = []
  let hold = true
  let holdHistory = true
  let failRuns = false
  let emptyRuns = false
  const pending: (() => void)[] = []
  const pendingHistory: (() => void)[] = []
  let server: Awaited<ReturnType<typeof createServer>> | undefined
  t.after(async () => {
    pending.splice(0).forEach(send => send())
    pendingHistory.splice(0).forEach(send => send())
    if (server) {
      server.httpServer?.closeAllConnections()
      await server.watcher.close()
      await server.close()
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
  })
  server = await createServer({
    configFile: false, root: resolve(root, 'app'), logLevel: 'error', cacheDir: resolve(directory, 'vite-cache'),
    optimizeDeps: { noDiscovery: true, exclude: ['emf-converter', '@napi-rs/canvas'],
      include: ['vue', 'vue-router', 'marked', 'dompurify', 'zod', 'katex', '@open-file-viewer/core', '@monaco-editor/loader'] },
    plugins: [vue(), UnoCSS({ configFile: resolve(root, 'app', 'unocss.config.ts') }), {
      name: 'automation-workspace-fixture',
      resolveId: id => id === '/automations-fixture.ts' ? '\0automations-fixture' : id === 'virtual:shadow-pdf-assets' ? '\0fixture-pdf-assets' : undefined,
      load(id) {
        if (id === '\0fixture-pdf-assets') return 'export const cMapUrl = "", standardFontDataUrl = "", wasmUrl = "";'
        if (id !== '\0automations-fixture') return
        return `import 'uno.css'; import '/src/styles.css';
          import {createResourceApp as createApp} from '/src/stores/app.ts'; import {h } from 'vue';
          import { createRouter, createMemoryHistory } from 'vue-router';
          import ProjectsWorkspace from '/src/components/ProjectsWorkspace.vue';

          import { ioBridgeKey, createIoBridge } from '/src/io/bridge.ts';
          const router = createRouter({history:createMemoryHistory(),routes:[
            {name:'chat',path:'/projects/:projectId/chat/:sessionId?',component:{}},
            {name:'projects',path:'/projects',component:{}},
            {name:'project-settings',path:'/projects/:projectId/settings/:section?',component:{}},
            {name:'agents',path:'/projects/:projectId/agents',component:{}},
            {name:'project-workflows',path:'/projects/:projectId/workflows',component:{}},
            {name:'project-board',path:'/projects/:projectId/board',component:{}},
            {name:'settings',path:'/settings/:section?',component:{}},
          ]});
          await router.push(${variant.transition ? `{name:'project-workflows',params:{projectId:'fixture'}}` : `{name:'chat',params:{projectId:'fixture'},query:{automation:${JSON.stringify(automation.id)}}}`});
          const app = createApp({render:() => h(ProjectsWorkspace,{apiBase:location.origin,visible:true})});
          const disposers = new Set();
          const pool = {onDispose(callback){disposers.add(callback);return()=>disposers.delete(callback);},dispose(){for(const callback of disposers)callback();disposers.clear();},observeHost:(_base, callback) => { callback({phase:'live'}); return () => {}; },client:() => ({
            subscribe:() => ({close(){},ready:async()=>{}})
          })};
          app.provide(Symbol.for('shadow.live-client-pool'), pool);
          window.__disposeFixture = () => { app.unmount(); pool.dispose(); };
          app.provide(ioBridgeKey, createIoBridge());
          app.use(router).mount('#app');
          window.__automationRouter = router;
          window.__copied = '';
          Object.defineProperty(navigator, 'clipboard', {value:{writeText:async text => {window.__copied=text;}}});`
      },
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          const url = new URL(request.url!, 'http://fixture')
          const path = url.pathname.replace(/^\/projects\/fixture/, '')
          const json = (value: unknown, status = 200) => {
            if (response.destroyed) return
            response.statusCode = status
            response.setHeader('Content-Type', 'application/json')
            response.end(JSON.stringify(value))
          }
          if (path === '/__automations') {
            response.setHeader('Content-Type', 'text/html')
            response.end('<!doctype html><html class="dark"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="app" style="height:100dvh;display:flex"></div><script type="module" src="/automations-fixture.ts"></script></body></html>')
          } else if (path === '/__fixture/stats') json({ changes: changeRequests.length, offsets })
          else if (path === '/__fixture/hold') { hold = true; json({ ok: true }) }
          else if (path === '/__fixture/release' || path === '/__fixture/fail') {
            hold = false
            failRuns = path.endsWith('/fail')
            pending.splice(0).forEach(send => send())
            json({ ok: true })
          } else if (path === '/__fixture/empty') { emptyRuns = true; json({ ok: true }) }
          else if (path === '/__fixture/history') {
            holdHistory = false
            pendingHistory.splice(0).forEach(send => send())
            json({ ok: true })
          } else if (path === '/api/inbox') json({ threads: [] })
          else if (path === '/api/projects') json({ projects: [{ id: 'fixture', name: 'Fixture project', createdAt: '' }] })
          else if (path === '/api/workflows') json({ version: 1, kind: 'full', cursor: 'fixture',
            snapshot: { projectId: 'fixture', definitions: [workflow], runs: [] } })
          else if (path === '/api/automation-replies' && request.method === 'GET') json({ discussion: null })
          else if (path === '/api/automations') {
            const send = () => json({ automations: [automation] })
            if (hold && !variant.transition) pending.push(send)
            else send()
          } else if (path.endsWith('/runs')) {
            const offset = Number(url.searchParams.get('offset'))
            offsets.push(offset)
            const send = () => json(failRuns ? { error: 'Synthetic unavailable history' } : { runs: emptyRuns ? [] : runs.slice(offset, offset + 30), total: emptyRuns ? 0 : runs.length, offset }, failRuns ? 503 : 200)
            if (hold) pending.push(send)
            else send()
          } else if (path === '/api/sessions/summary') json({ sessions: [...runs.map(run => ({
            sessionId: run.sessionId, title: run.title, mode: 'session',
            automation: { contextMode: 'fresh', jobId: automation.id, name: automation.name, runId: run.id, startedAt: run.startedAt },
          })), { sessionId: 'web:ordinary', title: 'Ordinary conversation', mode: 'session' }], nodes: [] })
          else if (path === '/api/sessions/stages') json({ activity: {} })
          else if (path === '/api/folders') json({ folders: [] })
          else if (path === '/api/channels') json({ channels: [] })
          else if (path === '/api/service-groups') json({ revision: 'fixture', agents: [], groups: [] })
          else if (path === '/api/bot-chat-setup/request') json({ request: null })
          else if (path.endsWith('/scheduled-tasks')) json({ sessionId: decodeURIComponent(path.split('/').at(-2)!), tasks: [] })
          else if (path === '/api/config') json({ agent: { model: 'fixture:model', workspace: 'synthetic', temperature: 0.7 } })
          else if (path === '/api/models') json({ models: ['fixture:model'] })
          else if (path.endsWith('/details')) {
            const sessionId = decodeURIComponent(path.split('/').at(-2)!)
            json({ sessionId, name: 'Saved run', focus: sessionId === 'web:ordinary'
              ? 'partial: Ordinary authored focus must remain visible'
              : `partial: ${runs[0]!.learning!.summary.slice(0, 3900)}`, workdir: { kind: 'local', displayPath: 'C:\\synthetic' }, usage: null,
              usageScope: 'session', context: { usedTokens: null, windowTokens: null } })
          } else if (path.endsWith('/file-changes')) {
            changeRequests.push(path)
            json({ error: 'Write history has no standalone UI consumer' }, 500)
          } else if (/\/api\/sessions\/[^/]+$/.test(path)) {
            const sessionId = decodeURIComponent(path.split('/').at(-1)!)
            const segment = sessionId.startsWith('compact:')
            const send = () => json({ currentPhysicalId: 'segment', previousPhysicalId: !segment && ['cron:run-1', 'cron:run-8'].includes(sessionId) ? sessionId.replace('cron:', 'compact:') : null, messages: sessionId === 'cron:run-8' ? [] : [
              { role: 'user', content: `Synthetic run input ${sessionId}` }, { role: 'assistant', content: `Synthetic run result ${sessionId}` },
            ] })
            if (holdHistory) pendingHistory.push(send)
            else send()
          } else if (path.endsWith('/context')) json({ systemPrompt: 'Synthetic context', tools: [] })
          else if (path.endsWith('/work')) json({ records: [], effects: [] })
          else if (path.endsWith('/files') || path.endsWith('/git/status')) {
            if (!path.includes('web%3Aordinary')) fileRequests.push(path)
            json(path.endsWith('/files') ? { path: '', entries: [] } : { available: false, reason: 'not_repository', entries: [] })
          } else if (path.endsWith('/api/slash-commands')) json({ commands: [] })
          else if (path.endsWith('/background-tasks')) json({ total: 0, tasks: [] })
          else if (path.startsWith('/api/') || path.startsWith('/debug/')) { unexpected.push(path); json({ error: 'Unstubbed fixture request' }, 404) }
          else next()
        })
      },
    }],
    server: { host: '127.0.0.1', port: 0, watch: null },
  })
  await server.listen()
  const url = server.resolvedUrls?.local[0]
  assert.ok(url)
  await build({
    entryPoints: [resolve(root, 'desktop', 'tests', 'fixtures', 'automation-workspace-smoke.ts')],
    outfile: resolve(directory, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs',
    target: 'node24', external: ['electron'], logLevel: 'silent',
  })
  const env: NodeJS.ProcessEnv = { AUTOMATION_SMOKE_URL: url, AUTOMATION_ID: automation.id,
    AUTOMATION_TRANSITION: variant.transition ? '1' : '', AUTOMATION_SCREENSHOTS: process.env.AUTOMATION_SCREENSHOTS }
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'Path', 'ComSpec', 'PATHEXT', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'TEMP', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) env[key] = directory
  const child = spawn(desktopRequire('electron') as string, [resolve(directory, 'main.cjs')], {
    cwd: directory, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk })
  const timer = setTimeout(() => child.kill(), 75_000)
  t.after(() => { clearTimeout(timer); if (child.exitCode === null) child.kill() })
  const [code] = await once(child, 'close')
  if (code !== 0) process.stderr.write(output)
  assert.equal(code, 0, output)
  assert.match(output, /AUTOMATION_WORKSPACE_OK/)
  if (variant.transition) {
    assert.deepEqual(offsets, [0, 0], 'Only the latest history page is requested on each open')
    return
  }
  assert.ok(offsets.includes(30))
  assert.ok(offsets.includes(60), 'Deep links can resolve runs beyond the first two pages')
  assert.ok(fileRequests.length > 0, 'Run conversations use the ordinary file explorer defaults')
  assert.deepEqual(changeRequests, [], 'Removing the changes UI must also remove its requests')
  assert.deepEqual(unexpected, [])
})
