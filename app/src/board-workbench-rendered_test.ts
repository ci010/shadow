import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'

const root = fileURLToPath(new URL('../..', import.meta.url))
const desktopRequire = createRequire(new URL('../../desktop/package.json', import.meta.url))
const { build } = desktopRequire('esbuild') as typeof import('esbuild')

test('Project tools is a project-isolated document in the shared workbench', {
  timeout: 90_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'Electron requires a display server.' : false,
}, async t => {
  const directory = resolve(root, '.test-artifacts', `board-workbench-${randomUUID()}`)
  await mkdir(directory, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }))
  const requests: { path: string; method: string }[] = []
  const projects = ['a', 'b'].map(id => ({ id, name: `Project ${id.toUpperCase()}`, createdAt: '2026-01-01' }))
  const server = await createServer({ configFile: false, envDir: false, root: resolve(root, 'app'), logLevel: 'error', cacheDir: resolve(directory, 'cache'), optimizeDeps: { noDiscovery: true, include: ['vue', 'vue-router', '@vue-flow/core'] }, plugins: [vue(), UnoCSS({ configFile: resolve(root, 'app/unocss.config.ts') }), {
    name: 'workflow-workbench-fixture',
    resolveId: id => id === '/fixture.ts' ? '\0workflow-workbench-fixture' : undefined,
    load(id) {
      if (id !== '\0workflow-workbench-fixture') return
      return `import {createResourceApp as createApp} from '/src/stores/app.ts'; import {h} from 'vue'; import {createRouter,createMemoryHistory} from 'vue-router'; import Workspace from '/src/components/ProjectsWorkspace.vue'; import {setLocalePreference} from '/src/i18n.ts'; import '/src/styles.css'; import 'virtual:uno.css'; setLocalePreference('en');
        const router=createRouter({history:createMemoryHistory(),routes:[{path:'/projects/:projectId/board',name:'project-board',component:{render:()=>null}},{path:'/projects/:projectId/chat/:sessionId?',name:'chat',component:{render:()=>null}},{path:'/projects/:projectId/workflows',name:'project-workflows',component:{render:()=>null}},{path:'/projects/:projectId/settings/:section?',name:'project-settings',component:{render:()=>null}},{path:'/projects/:projectId/agents',name:'agents',component:{render:()=>null}},{path:'/settings/:section?',name:'settings',component:{render:()=>null}}]});
        window.fixture={router};
        const app=createApp({render:()=>h(Workspace,{apiBase:location.origin,visible:true})});const {useLiveTransportStore}=await import('/src/stores/live.ts');useLiveTransportStore(app.config.globalProperties.$pinia).pool={onDispose:()=>()=>{},observeHost:(_base,callback)=>{callback({phase:'live'});return()=>{}},client:()=>({subscribe:()=>({close(){},ready:async()=>{}})})};app.use(router);router.push(new URLSearchParams(location.search).get('fixtureRoute') || {name:'project-workflows',params:{projectId:'a'},query:{workflow:'schedule:a',run:'run:a'}});router.isReady().then(()=>app.mount('#app'));`
    },
    configureServer(server) { server.middlewares.use((req, res, next) => {
      const path = new URL(req.url!, 'http://127.0.0.1').pathname
      const json = (body: unknown) => {
        const sync = path.endsWith('/api/workflows') && new URL(req.url!, 'http://fixture').searchParams.get('sync') === '1'
        res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(sync ? { version: 1, kind: 'full', cursor: 'fixture', snapshot: body } : body))
      }
      if (path === '/') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><html><body><div id="app"></div><script type="module" src="/fixture.ts"></script></body></html>'); return }
      if (!/^\/(?:projects\/[^/]+\/)?(?:api|debug)\//.test(path)) { next(); return }
      requests.push({ path, method: req.method! })
      const projectId = path.split('/')[2]
      if (path === '/api/projects') { json({ projects }); return }
      if (path.endsWith('/api/workflows')) {
        const definition = { id: `schedule:${projectId}`, name: `Workflow ${projectId}`, revision: 1, enabled: true, source: { kind: 'schedule', id: projectId }, nodes: [{ kind: 'schedule-action', action: 'session', job: { schedule: 'every 1h', session: 'fresh', task: `Reminder ${projectId}` } }] }
        json({ projectId, bots: { connections: [{ id: 'isolated-one', displayName: 'First isolated', platform: 'qq', enabled: false, health: 'disabled' }, { id: 'isolated-two', displayName: 'Second isolated', platform: 'qq', enabled: false, health: 'disabled' }, { id: 'qq-shared', displayName: 'Shared QQ', platform: 'qq', enabled: true, health: 'disconnected' }], deployments: [{ id: 'isolated-two', state: 'valid', mode: 'service' }, { id: 'sales', state: 'valid', mode: 'service', agent: 'BOT:sales' }, { id: 'support', state: 'valid', mode: 'service', agent: 'BOT:support' }], bindings: [{ id: 'one', deploymentId: 'sales', connectionId: 'qq-shared', platform: 'qq', topic: 'group:one', enabled: true, subscribed: true, listener: true, kind: 'message', sessionIds: [] }, { id: 'two', deploymentId: 'support', connectionId: 'qq-shared', platform: 'qq', topic: 'group:two', enabled: false, subscribed: true, listener: false, kind: 'message', sessionIds: ['web:ordinary'] }], warnings: [], routing: 'not-probed', processingSuccess: 'unknown' }, definitions: [definition], runs: [{ id: `run:${projectId}`, workflow: definition.id, definition, timestamp: '2026-11-12T10:00:00Z', status: 'completed', cursor: 1, attempts: 1, nextAt: 0, started: true, output: { sessionId: 'web:ordinary' } }] }); return
      }
      if (path.endsWith('/api/channels')) { json({ channels: (projectId === 'a' ? ['isolated-one', 'isolated-two'] : ['other']).map(id => ({ id, projectId, displayName: id, platform: 'qq', label: 'QQ', enabled: false, configured: true, state: 'disabled', config: { appId: 'fixture' }, secrets: { secret: true } })) }); return }
      if (path.endsWith('/api/automations')) { json({ automations: [{ id: 'system:session-cleanup', name: 'Session cleanup', source: 'system', session: 'fresh', enabled: true, schedule: 'every 1h', workflow: { id: `schedule:${projectId}`, pending: 0, blocked: 0 } }] }); return }
      if (path.endsWith('/runs')) { json({ runs: [{ id: 'cleanup-run', sessionId: 'web:ordinary', startedAt: '2026-11-12T10:00:00Z', status: 'completed' }], total: 1, offset: 0 }); return }
      if (/\/status$/.test(path)) { json({ state: 'ready' }); return }
      if (path.endsWith('/api/work')) { json({ items: [], sessions: [], requests: [], effects: [] }); return }
      if (path.endsWith('/api/config')) { json({ agent: { model: 'fixture', workspace: '/synthetic/home', temperature: 0.5 } }); return }
      if (path.endsWith('/api/models')) { json({ models: ['fixture'], providers: [] }); return }
      if (path.endsWith('/api/service-groups')) { json({ revision: 'r1', agents: [], groups: [] }); return }
      if (path.endsWith('/api/knowledge')) { json({ entries: [], links: [] }); return }
      if (path.endsWith('/api/folders')) { json({ folders: [] }); return }
      if (/\/api\/sessions\/web%3Aordinary$/.test(path)) { json({ messages: [{ role: 'user', content: 'Ordinary conversation retained' }] }); return }
      json({ projects, sessions: [], nodes: [], activity: {}, jobs: [], requests: [], messages: [], tools: [], providers: [] })
    }) },
  }], server: { host: '127.0.0.1', port: 0 } })
  await server.listen(); t.after(() => server.close())
  const url = server.resolvedUrls?.local[0]; assert(url)
  const script = `const assert=require('node:assert/strict');const {app,BrowserWindow}=require('electron');const {setTimeout:delay}=require('node:timers/promises');app.setPath('userData',require('node:path').join(process.cwd(),'profile'));
(async()=>{await app.whenReady();const win=new BrowserWindow({show:false,width:1280,height:850,webPreferences:{sandbox:true,backgroundThrottling:false}});
const run=s=>win.webContents.executeJavaScript(s).catch(error=>{throw new Error('Renderer failed: '+s,{cause:error})});const visible=s=>'[...document.querySelectorAll('+JSON.stringify(s)+')].find(e=>e.getBoundingClientRect().width&&e.getBoundingClientRect().height)';
const wait=async s=>{for(let i=0;i<240;i++){if(await run('Boolean('+s+')'))return;await delay(50)}throw new Error('Timeout '+s+' '+await run('document.body.innerText'))};
const tab=label=>'[...document.querySelectorAll(".editor-tab button[role=tab]")].find(e=>e.textContent.trim()==='+JSON.stringify(label)+' && e.getBoundingClientRect().width)';
const labels=()=>run('[...document.querySelectorAll(".editor-tab [role=tab]")].filter(e=>e.getBoundingClientRect().width).map(e=>e.textContent.trim())');
const clickTab=async label=>{await wait(tab(label));await run(tab(label)+'.click()')};
const openProjectTools=async id=>{await run('document.querySelector('+JSON.stringify('[data-project-id="'+id+'"] [aria-label="Project tools"]')+').click()');await wait('window.fixture.router.currentRoute.value.name==="project-board" && window.fixture.router.currentRoute.value.params.projectId==='+JSON.stringify(id));await wait(visible('.work-search input'));await wait(visible('p.workbench-empty'))};
await win.loadURL(${JSON.stringify(url)});await wait(visible('.workflow-manager'));
assert.deepEqual(await labels(),['Workflows']);
const disclosure='document.querySelector('+JSON.stringify('[data-project-id="a"] .project-toggle')+')';
await wait(disclosure);
const beforeToggle=await run('window.fixture.router.currentRoute.value.fullPath');
for(const expanded of ['false','true']){
  await run(disclosure+'.querySelector(".project-toggle-name").click()');
  await wait(disclosure+'.getAttribute("aria-expanded")==='+JSON.stringify(expanded));
  const navigation='document.getElementById('+disclosure+'.getAttribute("aria-controls"))';
  await wait('getComputedStyle('+navigation+').visibility==='+JSON.stringify(expanded==='true'?'visible':'hidden'));
  if(expanded==='true')await wait(navigation+'.getBoundingClientRect().height>0');
  assert.equal(await run(navigation+'.getBoundingClientRect().height>0'),expanded==='true');
  assert.equal(await run('!!'+navigation+'.closest("[inert]")'),expanded==='false');
  assert.equal(await run('window.fixture.router.currentRoute.value.fullPath'),beforeToggle);
  assert.equal(await run('!!'+visible('.workflow-manager')),true);
}
await openProjectTools('a');await wait(tab('Project tools'));assert.equal(await run('!!'+tab('Project tools')),true);assert.equal(await run('!!'+visible('.reference-composer')),false);assert.equal(await run('!!'+visible('.work-board')),false);
assert.equal(await run('('+tab('Project tools')+').closest(".editor-tabs")===('+tab('Workflows')+').closest(".editor-tabs")'),true);
await run('window.fixture.boardElement=('+visible('.project-workbench')+');('+visible('.work-search input')+').value="retained filter";('+visible('.work-search input')+').dispatchEvent(new Event("input",{bubbles:true}))');
await clickTab('Workflows');await wait(visible('.workflow-manager'));await clickTab('Project tools');await wait(visible('.work-search input'));
assert.equal(await run('('+visible('.work-search input')+').value'),'retained filter');assert.equal(await run('window.fixture.boardElement===('+visible('.project-workbench')+')'),true);
await openProjectTools('b');assert.deepEqual(await labels(),['Project tools']);assert.equal(await run('('+visible('.work-search input')+').value'),'');await openProjectTools('a');assert.equal(await run('('+visible('.work-search input')+').value'),'retained filter');
win.setSize(390,844);await delay(200);assert.equal(await run('document.documentElement.scrollWidth<=window.innerWidth'),true);
await run('('+visible('.editor-tab.selected button[aria-label="Close Project tools"]')+').click()');await wait('window.fixture.router.currentRoute.value.name!=="project-board"');
await run('window.fixture.router.push({name:"project-board",params:{projectId:"a"},query:{work:"topic:legacy"}})');await wait(visible('.coordination-panel'));assert.equal(await run('!!'+visible('.work-board')),false);
await run('('+visible('.coordination-panel-heading button[aria-label="Close coordination panel"]')+').click()');
await wait('!window.fixture.router.currentRoute.value.query.work && !('+visible('.coordination-panel')+')');
await run('window.fixture.router.push({name:"project-board",params:{projectId:"a"},query:{work:"topic:legacy"}})');await wait(visible('.coordination-panel'));
await win.loadURL(${JSON.stringify(url)}+'?fixtureRoute='+encodeURIComponent('/projects/a/board'));await wait(visible('.work-search input'));await wait(tab('Project tools'));assert.equal(await run('window.fixture.router.currentRoute.value.params.sessionId'),undefined);
await run('window.fixture.router.push({name:"project-board",params:{projectId:"a"},query:{microApp:"fixture-app"}})');
await wait(visible('.micro-apps'));assert.equal(await run('!!'+visible('.work-search input')),false);
await run('('+visible('.workbench-integrations button[aria-pressed="true"]')+').click()');
await wait(visible('.work-search input'));assert.equal(await run('window.fixture.router.currentRoute.value.query.microApp'),undefined);
await run('('+visible('.workbench-integrations button[aria-expanded]')+').click()');await wait(visible('.coordination-panel'));assert.equal(await run('('+visible('.coordination-panel')+').querySelector("h2").textContent'),'GitHub');
assert.deepEqual(await labels(),['Project tools']);
await run('document.querySelector('+JSON.stringify('[data-project-id="a"] [aria-label="Knowledge"]')+').click()');await wait(tab('Knowledge'));
assert.deepEqual(await labels(),['Project tools','Knowledge']);
await win.loadURL(${JSON.stringify(url)}+'?fixtureRoute='+encodeURIComponent('/projects/a/chat?panel=knowledge'));await wait(tab('Knowledge'));
assert.deepEqual(await labels(),['Knowledge']);
await openProjectTools('a');
await run('('+visible('.work-filters button')+').click()');
await wait(visible('.reference-composer'));
assert.equal((await labels()).length,3,'explicit follow-up adds one tab beside Knowledge and Project tools');
await clickTab('Knowledge');await wait(visible('.knowledge-document'));
assert.equal((await labels()).length,3,'returning to Knowledge keeps the existing conversation');
await win.close();console.log('WORKFLOW_WORKBENCH_OK');app.quit();})().catch(error=>{console.error(error);app.exit(1)});`
  const entry = resolve(directory, 'main.cjs')
  await build({ stdin: { contents: script, resolveDir: directory, sourcefile: 'fixture-run.cjs' }, outfile: entry, bundle: true, platform: 'node', format: 'cjs', external: ['electron'] })
  const child = spawn(desktopRequire('electron') as string, [entry], { cwd: directory, env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined }, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk }); child.stderr.on('data', chunk => { output += chunk })
  const timer = setTimeout(() => child.kill(), 80_000)
  t.after(() => { clearTimeout(timer); if (child.exitCode === null) child.kill() })
  const [code] = await once(child, 'close'); assert.equal(code, 0, output); assert.match(output, /WORKFLOW_WORKBENCH_OK/)
  assert.deepEqual(requests.filter(request => request.method !== 'GET'), [], 'Opening tabs/deep links never prepares, sends or runs a session')
  for (const id of ['a', 'b']) assert(requests.some(request => request.path === `/projects/${id}/api/work`), `Project tools reads are scoped to ${id}: ${JSON.stringify(requests)}`)
})
