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
import { Hono } from 'hono'
import { Bus } from '../../src/bus/bus.ts'
import { WebChannel } from '../../src/channels/web.ts'
import { workflowReferenceResolver } from '../../src/workflows/references.ts'
import type { ConnectionSinkProjection } from '../../src/channels/sink-contract.ts'
import type { BotWorkflowProjection } from '../../src/bots/workflow-projection.ts'
import type { WorkflowRuntime } from '../../src/workflows/runtime.ts'

const root = fileURLToPath(new URL('../..', import.meta.url))
const desktopRequire = createRequire(new URL('../../desktop/package.json', import.meta.url))
const { build } = desktopRequire('esbuild') as typeof import('esbuild')

test('workflow selection syncs to the editable split target, replaces and clears safely, and survives admission', {
  timeout: 120_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'Electron requires a display server.' : false,
}, async t => {
  const directory = resolve(root, '.test-artifacts', `workflow-selection-sync-${randomUUID()}`)
  await mkdir(directory, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }))
  const requests: { path: string; method: string }[] = []
  const sentBodies: Record<string, unknown>[] = []
  const frozenHistory: string[] = []
  const fixtureDefinition = { id: 'schedule:a', name: 'Workflow a', revision: 1, enabled: true, source: { kind: 'schedule', id: 'a' }, nodes: [{ kind: 'schedule-action', action: 'session', job: { schedule: 'every 1h', session: 'fresh', task: 'Reminder a' } }] }
  const referenceState = { projectId: 'a', definitions: [fixtureDefinition], runs: [{ id: 'run:a', workflow: 'schedule:a', definition: structuredClone(fixtureDefinition), status: 'completed', cursor: 1 }] }
  const connectionSink = (projectId: string): ConnectionSinkProjection => ({ kind: 'connection-sink', id: 'connection:conn', projectId, connectionId: 'conn',
    connectionPath: 'v:connections/conn/overview.json', sinkPath: 'v:connections/conn/sink.json',
    sink: { kind: 'common-receipt', reacts: false, navigation: { kind: 'connection-content', projectId, connectionId: 'conn' } },
    receivers: [{ id: 'group', name: 'Received group', address: { projectId, botInstanceId: 'conn', platform: 'qq', conversationId: 'group' },
      path: 'v:connections/conn/receivers/group.json', navigation: { kind: 'conversation', inboxSessionId: 'web:chat-ordinary',
        address: { projectId, botInstanceId: 'conn', platform: 'qq', conversationId: 'group' } } },
    { id: 'forum', name: 'Parent forum', address: { projectId, botInstanceId: 'conn', platform: 'discord', conversationId: 'parent' },
      path: 'v:connections/conn/receivers/forum.json', navigation: { kind: 'channel-content', channelType: 15, guildId: 'guild', view: 'threads',
        address: { projectId, botInstanceId: 'conn', platform: 'discord', conversationId: 'parent' } } }], bots: [], guidePath: 'v:bots/authoring' })
  const bus = new Bus()
  const botState: BotWorkflowProjection = { sinks: [connectionSink('a')], connections: [{id:'conn',displayName:'conn',platform:'qq',enabled:true,health:'connected'}], warnings: [], routing: 'not-probed', processingSuccess: 'unknown', deployments: [{ id: 'sales', state: 'valid' as const, mode: 'service' as const, revision: 'published-sales-1' }], bindings: [{ id: 'one', deploymentId: 'sales', connectionId: 'qq-shared', platform: 'qq', topic: 'group:one', enabled: true, subscribed: true, listener: true, kind: 'message', sessionIds: [] }] }
  const channel = new WebChannel(bus, { authorize: () => true, resolveInputReferences: workflowReferenceResolver('a', { inspect: () => referenceState as ReturnType<WorkflowRuntime['inspect']> }, id => { assert.equal(id, 'conn'); return connectionSink('a') }, () => botState) })
  channel.setReceiver(async message => {
    frozenHistory.push(message.content)
    bus.emit('message.outbound', { event: 'response', channel: 'web', chatId: message.chatId, replyTo: message.messageId, done: true, content: 'ok' })
    return { status: 'accepted', sessionId: `web:${message.chatId}`, inputId: message.messageId }
  })
  const admission = new Hono(); await channel.start(admission); t.after(() => channel.stop())
  const projects = ['a', 'b'].map(id => ({ id, name: `Project ${id.toUpperCase()}`, createdAt: '2026-01-01' }))
  const server = await createServer({ configFile: false, envDir: false, root: resolve(root, 'app'), logLevel: 'error', cacheDir: resolve(directory, 'cache'), optimizeDeps: { noDiscovery: true, include: ['vue', 'vue-router', '@vue-flow/core'] }, plugins: [vue(), UnoCSS({ configFile: resolve(root, 'app/unocss.config.ts') }), {
    name: 'workflow-selection-sync-fixture',
    resolveId: id => id === '/fixture.ts' ? '\0workflow-selection-sync-fixture' : undefined,
    load(id) {
      if (id !== '\0workflow-selection-sync-fixture') return
      return `import {createResourceApp as createApp} from '/src/stores/app.ts'; import {useLiveTransportStore} from '/src/stores/live.ts'; import {h} from 'vue'; import {createRouter,createMemoryHistory} from 'vue-router'; import Workspace from '/src/components/ProjectsWorkspace.vue'; import {setLocalePreference} from '/src/i18n.ts'; import '/src/styles.css'; import 'virtual:uno.css'; setLocalePreference('en'); document.documentElement.classList.add('dark');
        const router=createRouter({history:createMemoryHistory(),routes:[{path:'/projects/:projectId/board',name:'project-board',component:{render:()=>null}},{path:'/projects/:projectId/dashboard',name:'project-dashboard',component:{render:()=>null}},{path:'/projects/:projectId/chat/:sessionId?',name:'chat',component:{render:()=>null}},{path:'/projects/:projectId/workflows',name:'project-workflows',component:{render:()=>null}},{path:'/projects/:projectId/settings/:section?',name:'project-settings',component:{render:()=>null}},{path:'/projects/:projectId/agents',name:'agents',component:{render:()=>null}},{path:'/settings/:section?',name:'settings',component:{render:()=>null}}]});
        window.fixture={router,chatObservers:[]};
        const nativeFetch=window.fetch;window.fetch=async(...args)=>{const response=await nativeFetch(...args);if(String(args[0]).includes('/api/chat/send'))window.fixture.lastAdmission=await response.clone().json();return response};
        const app=createApp({render:()=>h(Workspace,{apiBase:location.origin,visible:true})});useLiveTransportStore(app.config.globalProperties.$pinia).pool={onDispose:()=>()=>{},observeHost:(_base,callback)=>{callback({phase:'live'});return()=>{}},client:()=>({subscribe:(topic,observer)=>{if(topic.kind==='chat')window.fixture.chatObservers.push(observer);return {close(){},ready:async()=>{}}}})};app.use(router);router.push(new URLSearchParams(location.search).get('fixtureRoute') || {name:'project-workflows',params:{projectId:'a'},query:{workflow:'schedule:a',run:'run:a'}});router.isReady().then(()=>app.mount('#app'));`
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
      if (path.endsWith('/api/chat/session')) {
        const revision = (frozenHistory.length ? 'b' : 'a').repeat(64)
        json({ revision, historyRevision: revision, metadataVersions: Object.fromEntries(['systemPrompt', 'tools', 'commandResults', 'decisionRecords'].map(field => [field, 'c'.repeat(64)])),
          data: { chatId: new URL(req.url!, 'http://fixture').searchParams.get('chatId'), currentPhysicalId: 'physical-ordinary', previousPhysicalId: null, segmentIndex: 0,
            history: [{ role: 'assistant', content: 'Ordinary conversation retained\n\n' + 'Retained history scroll fixture.\n\n'.repeat(70) }, ...frozenHistory.map(content => ({ role: 'user', content }))], systemPrompt: 'Fixture system prompt', tools: [], commandResults: [], decisionRecords: [] } }); return
      }
      if (path.endsWith('/api/chat/send')) {
        let body = ''
        req.on('data', chunk => { body += chunk })
        req.on('end', () => { void (async () => {
          sentBodies.push(JSON.parse(body))
          const response = await admission.request('/api/chat/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })
          // Later catalog changes cannot rewrite already admitted user history.
          referenceState.definitions[0] = { ...fixtureDefinition, revision: 2, name: 'Changed after admission' }
          res.statusCode = response.status
          json(await response.json())
        })().catch(error => { res.statusCode = 500; json({ error: String(error) }) }) })
        return
      }
      if (path.endsWith('/api/workflows')) {
        const definition = { id: `schedule:${projectId}`, name: `Workflow ${projectId}`, revision: 1, enabled: true, source: { kind: 'schedule', id: projectId }, nodes: [{ kind: 'schedule-action', action: 'session', job: { schedule: 'every 1h', session: 'fresh', task: `Reminder ${projectId}` } }] }
        json({ projectId, bots: { sinks: [connectionSink(projectId)], connections: [{ id: 'isolated-one', displayName: 'First isolated', platform: 'qq', enabled: false, health: 'disabled' }, { id: 'isolated-two', displayName: 'Second isolated', platform: 'qq', enabled: false, health: 'disabled' }, { id: 'qq-shared', displayName: 'Shared QQ', platform: 'qq', enabled: true, health: 'disconnected' }], deployments: [{ id: 'isolated-two', state: 'valid', mode: 'service' }, { id: 'sales', state: 'valid', mode: 'service', agent: 'BOT:sales', revision: 'published-sales-1' }, { id: 'support', state: 'valid', mode: 'service', agent: 'BOT:support' }], bindings: [{ id: 'one', deploymentId: 'sales', connectionId: 'qq-shared', platform: 'qq', topic: 'group:one', enabled: true, subscribed: true, listener: true, kind: 'message', sessionIds: [] }, { id: 'two', deploymentId: 'support', connectionId: 'qq-shared', platform: 'qq', topic: 'group:two', enabled: false, subscribed: true, listener: false, kind: 'message', sessionIds: ['web:chat-ordinary'] }], warnings: [], routing: 'not-probed', processingSuccess: 'unknown' }, definitions: [definition, { ...definition, id: `${definition.id}:other`, name: `Other workflow ${projectId}` }], runs: [{ id: `run:${projectId}`, workflow: definition.id, definition, timestamp: '2026-11-12T10:00:00Z', status: 'completed', cursor: 1, attempts: 1, nextAt: 0, started: true, output: { sessionId: 'web:chat-ordinary' } }] }); return
      }
      if (path.endsWith('/api/channels')) { json({ channels: (projectId === 'a' ? ['isolated-one', 'isolated-two'] : ['other']).map(id => ({ id, projectId, displayName: id, platform: 'qq', label: 'QQ', enabled: false, configured: true, state: 'disabled', config: { appId: 'fixture' }, secrets: { secret: true } })) }); return }
      if (path.endsWith('/api/automations')) { json({ automations: [{ id: 'system:session-cleanup', name: 'Session cleanup', source: 'system', session: 'fresh', enabled: true, schedule: 'every 1h', workflow: { id: `schedule:${projectId}`, pending: 0, blocked: 0 } }] }); return }
      if (path.endsWith('/runs')) { json({ runs: [{ id: 'cleanup-run', sessionId: 'web:chat-ordinary', startedAt: '2026-11-12T10:00:00Z', status: 'completed' }], total: 1, offset: 0 }); return }
      if (/\/status$/.test(path)) { json({ state: 'ready' }); return }
      if (path.endsWith('/api/work')) { json({ items: [], sessions: [], requests: [], effects: [] }); return }
      if (path.endsWith('/api/config')) { json({ agent: { model: 'fixture', workspace: '/synthetic/home', temperature: 0.5 } }); return }
      if (path.endsWith('/api/models')) { json({ models: ['fixture'], providers: [] }); return }
      if (path.endsWith('/api/service-groups')) { json({ revision: 'r1', agents: [], groups: [] }); return }
      if (path.endsWith('/preview')) { json({ binary: false, size: 31, content: '# Shared file editor fixture\n', sourcePath: 'note.md' }); return }
      if (path.endsWith('/api/knowledge')) { json({ entries: [], links: [] }); return }
      if (path.endsWith('/api/folders')) { json({ folders: [] }); return }
      if (/\/api\/sessions\/web%3Aordinary$/.test(path)) { json({ messages: [{ role: 'user', content: 'Ordinary conversation retained' }] }); return }
      json({ projects, sessions: [], nodes: [], activity: {}, jobs: [], requests: [], messages: [], tools: [], providers: [] })
    }) },
  }], server: { host: '127.0.0.1', port: 0 } })
  await server.listen(); t.after(() => { server.httpServer?.closeAllConnections(); return server.close() })
  const url = server.resolvedUrls?.local[0]; assert(url)
  const script = `const assert=require('node:assert/strict');const {app,BrowserWindow}=require('electron');const {setTimeout:delay}=require('node:timers/promises');app.setPath('userData',require('node:path').join(process.cwd(),'profile'));app.on('window-all-closed',()=>{});
    (async()=>{await app.whenReady();const win=new BrowserWindow({show:false,width:1600,height:950,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});win.webContents.on('console-message',d=>console.error('Renderer:',d.message));const run=async s=>{try{return await win.webContents.executeJavaScript(s)}catch(e){throw new Error(s+' '+e)}};const wait=async s=>{for(let i=0;i<240;i++){if(await run('Boolean('+s+')'))return;await delay(50)}throw new Error('Timeout '+s+' '+await run('document.body.innerText'))};
    const visible=s=>'[...document.querySelectorAll('+JSON.stringify(s)+')].find(e=>e.getBoundingClientRect().width&&e.getBoundingClientRect().height)';
    const route=()=>run('JSON.parse(JSON.stringify(window.fixture.router.currentRoute.value))');
    const primary=async()=>{const s=visible('.conversation-tab button');await wait(s);await run(s+'.click()')};
    const tab=label=>'[...document.querySelectorAll(".document-tab button[role=tab]")].find(e=>e.textContent.trim()==='+JSON.stringify(label)+' && e.getBoundingClientRect().width)';
    const clickTab=async label=>{await wait(tab(label));await run(tab(label)+'.click()')};
    const open=async(project,query={})=>{await run('window.fixture.router.push('+JSON.stringify({name:'project-workflows',params:{projectId:project},query})+')');await wait(visible('.workflow-manager'));await wait(visible('.graph-group'))};
    const sidebar=async project=>{const s='document.querySelector('+JSON.stringify('[data-project-id="'+project+'"] .automation-entry')+')';await wait(s);await run(s+'.click()');await wait('window.fixture.router.currentRoute.value.name==="project-workflows" && window.fixture.router.currentRoute.value.params.projectId==='+JSON.stringify(project));await wait(visible('.workflow-manager'));await wait(visible('.graph-group'))};
    await win.loadURL(${JSON.stringify(url)});
    await wait(visible('.workflow-run-detail'));
    assert.equal(await run('document.querySelectorAll(".workflow-reference-actions button").length'),0);
    assert.equal(await run('document.querySelectorAll(".context-chip").length'),0,'selection without an existing target creates no context destination');
    const editorTab=label=>'[...document.querySelectorAll(".editor-tab [role=tab]")].find(e=>e.textContent.trim()==='+JSON.stringify(label)+' && e.getBoundingClientRect().width)';
    const tabById=part=>'[...document.querySelectorAll(".editor-view")].find(e=>e.dataset.editorId.includes('+JSON.stringify(part)+') && e.getBoundingClientRect().width)';
    const move=async label=>{const target=editorTab(label);await wait(target);await run(target+'.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:500,clientY:100}))');await wait(visible('.editor-menu'));await run('document.querySelector(".editor-menu button").click()')};
    await run('window.fixture.router.push({name:"chat",params:{projectId:"a",sessionId:"web:chat-ordinary"}})');
    await wait(visible('.reference-composer'));
    await wait('document.querySelector(".context-chip")?.textContent.includes("run:a")');
    assert.equal(await run('!!'+visible('.workflow-manager')),false,'Existing chat keeps the reference when the canvas is hidden');
    const dialog = visible('dialog.diagnosis-dialog[open]');
    const diagnosisTrigger = visible('.conversation-diagnosis');
    assert.equal(await run('!!('+dialog+')'),false,'diagnosis is closed by default');
    await run('window.fixture.beforeDiagnosisComposer=('+visible('.reference-composer')+');window.fixture.beforeDiagnosisHistory=('+visible('.chat-messages')+')');
    await run('('+diagnosisTrigger+').focus();('+diagnosisTrigger+').click()');await wait(dialog);
    assert.equal(await run('!!('+editorTab('Diagnosis')+')'),false,'diagnosis never adds a document tab');
    assert.equal(await run('('+visible('.reference-composer')+')===window.fixture.beforeDiagnosisComposer'),true);
    assert.equal(await run('('+visible('.chat-messages')+')===window.fixture.beforeDiagnosisHistory'),true);
    await run('('+visible('[id$="diagnosis-tools-tab"]')+').click()');
    await wait('window.fixture.router.currentRoute.value.query.diagnosis==="tools"');
    await run('('+visible('.diagnosis-close')+').click()');await wait('!('+dialog+')');
    await wait('document.activeElement===('+diagnosisTrigger+')');
    await wait('window.fixture.router.currentRoute.value.query.panel===undefined');
    await run('('+diagnosisTrigger+').click()');await wait(dialog);
    await wait('('+visible('[id$="diagnosis-tools-tab"]')+').getAttribute("aria-selected")==="true"');
    await run('window.fixture.router.push({name:"chat",params:{projectId:"a",sessionId:"web:second"}})');
    await wait('!('+dialog+')');
    await run('window.fixture.router.push({name:"chat",params:{projectId:"a",sessionId:"web:chat-ordinary"},query:{panel:"diagnosis",diagnosis:"prompt",keep:"yes"}})');
    await wait(dialog);
    await wait('('+visible('[id$="diagnosis-prompt-tab"]')+').getAttribute("aria-selected")==="true"');
    await run('('+dialog+').dispatchEvent(new Event("cancel",{cancelable:true}))');await wait('!('+dialog+')');
    await wait('window.fixture.router.currentRoute.value.query.panel===undefined');
    assert.equal((await route()).query.keep,'yes');
    await wait(visible('.reference-composer'));

    await run('window.fixture.chatInput=('+visible('.reference-composer')+');window.fixture.chatInput.textContent="Right unsent draft";window.fixture.chatInput.dispatchEvent(new Event("input",{bubbles:true}))');
    await wait('('+visible('.editor-group-content .chat-messages')+').textContent.includes("Retained history scroll fixture")');
    // Programmatic scrolling is not synchronous user browsing: wait for loaded
    // layout, deliver the scroll event, and observe the retained browsing state.
    await wait('(()=>{const e=('+visible('.editor-group-content .chat-messages')+');let c=window.fixture.chatInput.__vueParentComponent;while(c&&c.type.__name!=="ChatTab")c=c.parent;return !!e&&e.scrollHeight-e.clientHeight>=120&&!!c&&!c.setupState.loadingHistory})()');
    await run('(()=>{window.fixture.historyNode=('+visible('.editor-group-content .chat-messages')+');let c=window.fixture.chatInput.__vueParentComponent;while(c&&c.type.__name!=="ChatTab")c=c.parent;window.fixture.historyState=c.setupState;window.fixture.historyNode.scrollTop=120;window.fixture.historyNode.dispatchEvent(new Event("scroll"))})()');
    await wait('window.fixture.historyState.historyBrowsing&&window.fixture.historyNode.scrollTop===120');
    assert.equal(await run('window.fixture.historyNode.scrollTop'),120,'Fixture has scrollable loaded history before move');
    const ordinary='[...document.querySelectorAll(".editor-tab [role=tab]")].find(e=>e.getAttribute("aria-selected")==="true"&&e.getBoundingClientRect().width&&e.textContent.includes("Conversation"))';
    await run(ordinary+'.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:500,clientY:100}))');await wait(visible('.editor-menu'));await run('document.querySelector(".editor-menu button").click()');
    await wait(visible('[data-editor-group="right"] .reference-composer'));
    assert.equal(await run('document.querySelector("[data-editor-group=right] .reference-composer")===window.fixture.chatInput'),true);
    assert.equal(await run('document.querySelector("[data-editor-group=right] .chat-messages")===window.fixture.historyNode'),true);
    assert.equal(await run('window.fixture.historyNode.scrollTop'),120,'Scroll position survives moving the existing view');
    await run('window.fixture.router.push({name:"project-workflows",params:{projectId:"a"},query:{workflow:"schedule:a",run:"run:a"}})');
    await wait(visible('.workflow-inspector'));
    assert.equal(await run('!!'+visible('[data-editor-group="right"] .reference-composer')),true);
    await wait('document.querySelectorAll("[data-editor-group=right] .context-chip").length===1');
    assert.equal(await run('document.querySelectorAll("[data-editor-group=right] .context-chip").length'),1);
    await run('(()=>{let c=window.fixture.chatInput.__vueParentComponent;while(c&&c.type.__name!=="ChatTab")c=c.parent;window.fixture.chatState=c.setupState;window.fixture.groups=c.setupState.editorGroups})()');
    // Runtime permission/lease changes immediately remove dynamic context.
    await run('(()=>{const g=window.fixture.groups,d=g.referenceTarget("a");window.fixture.target=d;g.descriptors.set(d.id,{...d,conversation:{...d.conversation,editable:false}})})()');
    await wait('!document.querySelector("[data-editor-group=right] .context-chip")');
    await run('void window.fixture.groups.descriptors.set(window.fixture.target.id,window.fixture.target)');
    await wait('document.querySelectorAll("[data-editor-group=right] .context-chip").length===1');
    // A real editor target switch migrates only the current selection, not draft state.
    await run('window.fixture.router.push({name:"chat",params:{projectId:"a",sessionId:"web:chat-second"}})');
    await wait('window.fixture.groups.referenceTarget("a")?.conversation.sessionId==="web:chat-second"');
    await run('(()=>{const g=window.fixture.groups;g.move(g.referenceTarget("a").id,"right");g.activate([...g.descriptors.values()].find(d=>d.id.endsWith(":project:workflows")).id)})()');
    await wait('window.fixture.chatState.selectedWorkflowReference===undefined');
    await wait('document.querySelectorAll("[data-editor-group=right] .context-chip").length===1');
    await run('window.fixture.groups.activate(window.fixture.target.id)');
    await wait('!!window.fixture.chatState.selectedWorkflowReference');
    await run('(()=>{const g=window.fixture.groups;g.close([...g.descriptors.values()].find(d=>d.conversation?.sessionId==="web:chat-second").id)})()');
    assert.equal(await run('window.fixture.chatState.inputReferences.length'),0,'dynamic context never enters the old target draft');
    // Selection replaces rather than appends, while leaving the unsent draft alone.
    await run('window.fixture.router.replace({name:"project-workflows",params:{projectId:"a"},query:{workflow:"schedule:a",run:"run:a"}})');
    await wait('document.querySelectorAll("[data-editor-group=right] .context-chip").length===1');
    await run('window.fixture.router.replace({name:"project-workflows",params:{projectId:"a"},query:{workflow:"schedule:a",run:"run:a"}})');
    assert.equal(await run('window.fixture.chatInput.textContent'),'Right unsent draft');
    await run('[...document.querySelectorAll(".graph-node")].find(e=>e.dataset.flow==="schedule:a:other").click()');
    await wait('document.querySelector("[data-editor-group=right] .context-chip").textContent.includes("Other workflow a")');
    assert.equal(await run('document.querySelectorAll("[data-editor-group=right] .context-chip").length'),1);
    await run('document.querySelector(".graph-node[data-node-type=action]").click()');
    await wait('document.querySelector("[data-editor-group=right] .context-chip").textContent.includes("1: schedule-action")');
    assert.equal(await run('document.querySelectorAll("[data-editor-group=right] .context-chip").length'),1);
    await run('document.querySelector('+JSON.stringify('[data-editor-group=right] [aria-label="Clear selection"]')+').click()');
    await wait('!document.querySelector("[data-editor-group=right] .context-chip")');
    assert.equal(await run('window.fixture.chatInput.textContent'),'Right unsent draft');
    await run('window.fixture.router.replace({name:"project-workflows",params:{projectId:"a"},query:{workflow:"schedule:a",run:"run:a"}})');
    await wait('document.querySelectorAll("[data-editor-group=right] .context-chip").length===1');
    await run('document.querySelector(".workflow-inspector").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');
    await wait('!document.querySelector("[data-editor-group=right] .context-chip")');
    await run('window.fixture.router.replace({name:"project-workflows",params:{projectId:"a"},query:{workflow:"schedule:a",run:"run:a"}})');
    await wait('document.querySelectorAll("[data-editor-group=right] .context-chip").length===1');
    await move('Workflows');await wait(visible('[data-editor-group="right"] .workflow-manager'));
    await move('Workflows');await wait(visible('[data-editor-group="left"] .workflow-manager'));
    await run('window.fixture.router.push({name:"project-settings",params:{projectId:"a",section:"general"}})');
    await wait(editorTab('Project settings'));await move('Project settings');
    await wait(visible('[data-editor-group="right"] .project-settings-view'));
    await wait('!document.querySelector("[data-editor-group=right] .project-settings-view .settings-content [role=status]") && document.querySelector("[data-editor-group=right] .project-settings-view input")?.value==="Project A"');
    await run('window.fixture.settingsInput=document.querySelector("[data-editor-group=right] .project-settings-view input");window.fixture.settingsInput.value="Unsaved name";window.fixture.settingsInput.dispatchEvent(new Event("input",{bubbles:true}))');
    assert.equal(await run('document.querySelectorAll(".child-conversation").length'),0);
    await move('Project settings');await wait(visible('[data-editor-group="left"] .project-settings-view'));
    assert.equal(await run('document.querySelector("[data-editor-group=left] .project-settings-view input")===window.fixture.settingsInput'),true);
    assert.equal(await run('window.fixture.settingsInput.value'),'Unsaved name');
    // Existing FileWorkbench documents use exactly the same host and move action.
    await run('(()=>{let c=window.fixture.chatInput.__vueParentComponent;while(c&&c.type.__name!=="ChatTab")c=c.parent;c.setupState.workbench.openLinkedFile({path:"note.md",entry:{name:"note.md",type:"file",ext:".md",size:31,mtime:null},source:{sessionWorkspace:true}})})()');
    await wait(visible('.file-markdown'));await run('window.fixture.filePreview=document.querySelector(".file-markdown")');
    await move('note.md');await wait(visible('[data-editor-group="right"] .file-markdown'));
    assert.equal(await run('document.querySelector("[data-editor-group=right] .file-markdown")===window.fixture.filePreview'),true);
    assert.ok(await run('window.fixture.filePreview.textContent.includes("Shared file editor fixture")'));
    await move('note.md');await wait(visible('[data-editor-group="left"] .file-markdown'));

    await run('window.fixture.router.push({name:"chat",params:{projectId:"a",sessionId:"web:chat-ordinary"},query:{panel:"knowledge"}})');
    await wait(editorTab('Knowledge'));await move('Knowledge');await wait(visible('[data-editor-group="right"] .knowledge-document'));
    // The active group's shortcut closes only its selected closable resource.
    await run(editorTab('Knowledge')+'.click()');
    await run('document.querySelector("[data-editor-header-group=right] .editor-tabs").dispatchEvent(new KeyboardEvent("keydown",{key:"w",ctrlKey:true,bubbles:true}))');
    await wait('!('+editorTab('Knowledge')+')');
    assert.equal(await run('!!'+editorTab('Workflows')),true,'Closing a right document never closes the left workflow');
    await run('window.fixture.router.push({name:"project-settings",params:{projectId:"a"}})');
    await run('window.fixture.router.push({name:"chat",params:{projectId:"a",sessionId:"web:chat-ordinary"},query:{panel:"knowledge"}})');
    await wait(editorTab('Knowledge'));
    const ordinaryTab='[...document.querySelectorAll(".editor-tab [role=tab]")].find(e=>e.id.includes("chat-ordinary")&&!e.textContent.includes("Knowledge")&&!e.textContent.includes("note.md"))';
    await run(ordinaryTab+'.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:500,clientY:100}))');await run('document.querySelectorAll(".editor-menu button")[1].click()');
    await wait('!('+ordinaryTab+')');
    assert.equal(await run('window.fixture.chatState.selectedWorkflowReference'),undefined,'closing the target removes its dynamic context');
    await run('window.fixture.router.push({name:"project-settings",params:{projectId:"a"}})');
    await run('window.fixture.router.push({name:"chat",params:{projectId:"a",sessionId:"web:chat-ordinary"}})');
    await wait(visible('.reference-composer'));
    assert.equal(await run('('+visible('.reference-composer')+')===window.fixture.chatInput'),true,'Close/reopen reuses the unsent draft and its input');
    if(await run(ordinaryTab+'.closest("[data-editor-header-group]").dataset.editorHeaderGroup==="left"')){await run(ordinaryTab+'.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:500,clientY:100}))');await run('document.querySelector(".editor-menu button").click()')}
    await run('window.fixture.router.push({name:"chat",params:{projectId:"a",sessionId:"web:chat-second"},query:{panel:"knowledge"}})');
    await wait(visible('.knowledge-document'));
    assert.equal(await run('document.querySelectorAll(".knowledge-document").length'),1,'Project knowledge has a single rendered instance across conversation owners');
    // Child inspection is another resource in the same strip, never a nested child pane.
    await run('window.fixture.router.push({name:"chat",params:{projectId:"a",sessionId:"web:chat-ordinary"},query:{child:"web:child-fixture"}})');
    await wait('!!document.querySelector("[data-editor-group=right] .editor-view[data-editor-id*=child-fixture]")');
    assert.equal(await run('document.querySelectorAll(".editor-view[data-editor-id*=child-fixture] .context-chip").length'),0,'child inspection never receives dynamic context');
    assert.equal(await run('document.querySelectorAll(".child-conversation").length'),0);
    const childTab='[...document.querySelectorAll("[data-editor-header-group=right] .editor-tab [role=tab]")].find(e=>e.id.includes("child-fixture"))';
    await wait(childTab);await run(childTab+'.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:500,clientY:100}))');await run('document.querySelector(".editor-menu button").click()');
    await wait('!!document.querySelector("[data-editor-group=left] .editor-view[data-editor-id*=child-fixture]")');
    await run(childTab.replaceAll('data-editor-header-group=right','data-editor-header-group=left')+'.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:500,clientY:100}))');await run('document.querySelectorAll(".editor-menu button")[1].click()');
    await run('window.fixture.router.replace({query:{child:"web:child-fixture",diagnosis:"prompt"}})');
    assert.equal(await run('!!'+childTab.replaceAll('data-editor-header-group=right','data-editor-header-group=left')),false,'Closed child does not reopen on unrelated route updates');
    await run('window.fixture.groups.activate(window.fixture.target.id)');
    // Project switching preserves the exact composer node and its unsent draft.
    await run('window.fixture.router.push({name:"project-workflows",params:{projectId:"b"}})');await wait(visible('.workflow-manager'));
    await wait('[...document.querySelectorAll(".graph-node")].some(e=>e.dataset.flow==="schedule:b")');
    assert.equal(await run('window.fixture.chatState.selectedWorkflowReference'),undefined,'other Projects cannot retain the old target selection');
    assert.equal(await run('!!'+visible('[data-editor-group="right"] .reference-composer')),false);
    await run('window.fixture.router.push({name:"project-workflows",params:{projectId:"a"},query:{workflow:"schedule:a",run:"run:a"}})');await wait(visible('.workflow-inspector'));
    await wait(visible('[data-editor-group="right"] .reference-composer'));
    assert.equal(await run('document.querySelector("[data-editor-group=right] .reference-composer")===window.fixture.chatInput'),true);
    assert.equal(await run('window.fixture.chatInput.textContent'),'Right unsent draft');
    // Project switching can expose the composer before ResizeObserver has measured
    // its restored split. Select the visible group handle (not an inspector or a
    // retained hidden Project), then wait for its bounds to match actual layout.
    const resizeHandle=visible('[data-editor-group="right"] > [role="separator"][aria-label="Resize editor group"]');
    await wait('(()=>{const handle='+resizeHandle+';if(!handle)return false;const width=handle.closest(".editor-groups").getBoundingClientRect().width;const min=Number(handle.getAttribute("aria-valuemin")),max=Number(handle.getAttribute("aria-valuemax")),now=Number(handle.getAttribute("aria-valuenow"));return width>520&&Math.abs(max-(width-280))<1&&max-min>=24&&now>=min&&now<=max})()');
    const beforeWidth=await run('Number(('+resizeHandle+').getAttribute("aria-valuenow"))');
    const grow=await run('Number(('+resizeHandle+').getAttribute("aria-valuemax"))-'+beforeWidth+'>=24');
    const resizeKey=grow?'ArrowLeft':'ArrowRight';
    await run('('+resizeHandle+').dispatchEvent(new KeyboardEvent("keydown",{key:'+JSON.stringify(resizeKey)+',bubbles:true}))');
    await wait('Number(('+resizeHandle+').getAttribute("aria-valuenow"))==='+String(beforeWidth+(grow?24:-24)));
    assert.equal(await run('Number(('+resizeHandle+').getAttribute("aria-valuenow"))'),beforeWidth+(grow?24:-24),'Shared group resize is keyboard-operable');
    await run('[...document.querySelectorAll(".graph-node")].find(e=>e.dataset.flow==="schedule:a"&&e.dataset.nodeType==="action").click()');
    await wait('document.querySelector("[data-editor-group=right] .context-chip").textContent.includes("1: schedule-action")');
    await run('window.fixture.chatState.appendInputReference({label:"Manual workflow",reference:{kind:"workflow",projectId:"a",workflowId:"schedule:a",revision:1,runId:"run:a"}})');
    await run('window.fixture.chatState.appendInputReference(window.fixture.chatState.selectedWorkflowReference)');
    await wait('document.querySelectorAll("[data-editor-group=right] .context-chip").length===2');
    // One ordinary submission after inspector focus, with immutable host references.
    await wait('!document.querySelector('+JSON.stringify('[data-editor-group=right] [aria-label="Send message"]')+').disabled');
    await run('document.querySelector('+JSON.stringify('[data-editor-group=right] [aria-label="Send message"]')+').click()');
    await wait('window.fixture.chatInput.textContent===""');await wait('!!window.fixture.lastAdmission');await delay(400);
    await run('window.fixture.chatObservers.forEach(observer=>observer.event({requestId:window.fixture.lastAdmission.requestId,payload:{event:"turn_finished",done:true,status:"completed",turnId:"fixture-turn"}}))');
    await wait('document.querySelectorAll("[data-editor-group=right] .context-chip").length===1');
    // Real Connection section/receiver selection reaches the editable composer and host admission.
    await run('window.fixture.router.push({name:"project-workflows",params:{projectId:"a"},query:{bot:"connection:conn"}})');
    await wait('document.querySelector("[data-editor-group=right] .context-chip")?.textContent.includes("conn")');
    assert.equal(await run('window.fixture.chatState.selectedWorkflowReference.reference.kind'),'connection-sink');
    await run('[...document.querySelectorAll(".graph-group")].find(e=>e.dataset.workflow==="connection:conn").querySelector(".group-conversation").click()');
    assert.equal(await run('window.fixture.chatState.selectedWorkflowReference.reference.connectionId'),'conn','directory navigation preserves selection');
    await run('(()=>{const g=window.fixture.groups,d=g.referenceTarget("a");window.fixture.sinkTarget=d;g.descriptors.set(d.id,{...d,conversation:{...d.conversation,editable:false}})})()');
    await wait('!document.querySelector("[data-editor-group=right] .context-chip")');
    await run('void window.fixture.groups.descriptors.set(window.fixture.sinkTarget.id,window.fixture.sinkTarget)');
    await wait('!!window.fixture.chatState.selectedWorkflowReference');
    await run('window.fixture.router.push({name:"project-workflows",params:{projectId:"b"},query:{bot:"connection:conn"}})');
    await wait('window.fixture.chatState.selectedWorkflowReference===undefined');
    await run('window.fixture.router.push({name:"project-workflows",params:{projectId:"a"},query:{bot:"connection:conn"}})');
    await wait('window.fixture.chatState.selectedWorkflowReference?.reference.projectId==="a"');
    const submitSink=async(text)=>{
      await run('window.fixture.chatInput.textContent='+JSON.stringify(text)+';window.fixture.chatInput.dispatchEvent(new Event("input",{bubbles:true}))');
      await wait('!document.querySelector('+JSON.stringify('[data-editor-group=right] [aria-label="Send message"]')+').disabled');
      await run('window.fixture.lastAdmission=null;document.querySelector('+JSON.stringify('[data-editor-group=right] [aria-label="Send message"]')+').click()');
      await wait('!!window.fixture.lastAdmission');await wait('window.fixture.chatInput.textContent===""');
      await run('window.fixture.chatObservers.forEach(observer=>observer.event({requestId:window.fixture.lastAdmission.requestId,payload:{event:"turn_finished",done:true,status:"completed",turnId:"sink-turn"}}))');await delay(200);
    };
    await submitSink('Discuss Connection');
    await run('[...document.querySelectorAll(".graph-node")].find(e=>e.dataset.flow==="connection:conn"&&e.textContent.includes("Received group")).click()');
    await wait('window.fixture.chatState.selectedWorkflowReference?.reference.receiverId==="group"');
    await run('document.querySelectorAll(".receiver-choice")[1].click()');
    await wait('window.fixture.chatState.selectedWorkflowReference?.reference.receiverId==="forum"');
    assert.equal(await run('document.querySelector(".graph-node[aria-pressed=true]").dataset.nodeId'),'receiver:forum');
    assert.equal(await run('document.querySelector("[data-editor-group=right] .context-chip").textContent.includes("Parent forum")'),true);
    win.show();win.focus();win.webContents.focus();await delay(100);
    await run('document.querySelector(".receiver-choice").focus()');
    await wait('document.activeElement?.classList.contains("receiver-choice")');
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'Space'});win.webContents.sendInputEvent({type:'keyUp',keyCode:'Space'});
    await wait('window.fixture.chatState.selectedWorkflowReference?.reference.receiverId==="group"');

    assert.equal(await run('document.querySelector("[data-editor-group=right] .context-chip").textContent.includes("Received group")'),true);
    await wait('document.querySelectorAll(".graph-node[aria-pressed=true]").length===1');
    assert.equal(await run('document.querySelector(".graph-node[aria-pressed=true]").dataset.nodeId'),'receiver:group');
    assert.equal(await run('getComputedStyle(document.querySelector(".graph-node[aria-pressed=true]")).borderTopWidth'),'3px');
    // Merely focusing another block never changes the selected receiver.
    await run('[...document.querySelectorAll(".graph-node")].find(e=>e.dataset.flow==="connection:conn"&&e.dataset.nodeId==="connection").focus()');
    assert.equal(await run('document.querySelector(".graph-node[aria-pressed=true]").dataset.nodeId'),'receiver:group');
    await run('document.querySelector(".workflow-graph").dispatchEvent(new KeyboardEvent("keydown",{key:"@",code:"Digit2",shiftKey:true,bubbles:true}))');await delay(400);
    if(process.env.SELECTION_SCREENSHOT_DIR) require('node:fs').writeFileSync(require('node:path').join(process.env.SELECTION_SCREENSHOT_DIR,'receiver-dark.png'),(await win.webContents.capturePage()).toPNG());
    const receiverPoint=await run('(()=>{const r=document.querySelector(".graph-node[aria-pressed=true]").getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()');
    win.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...receiverPoint});win.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...receiverPoint});
    await wait('window.fixture.chatState.selectedWorkflowReference?.reference.receiverId==="group"');
    await run('document.documentElement.classList.remove("dark")');await delay(200);
    await run('document.querySelector(".workflow-graph").dispatchEvent(new KeyboardEvent("keydown",{key:"@",code:"Digit2",shiftKey:true,bubbles:true}))');await delay(400);
    if(process.env.SELECTION_SCREENSHOT_DIR) require('node:fs').writeFileSync(require('node:path').join(process.env.SELECTION_SCREENSHOT_DIR,'receiver-light.png'),(await win.webContents.capturePage()).toPNG());
    await run('document.documentElement.classList.add("dark")');
    await submitSink('Discuss receiver');
    await run('window.fixture.router.push({name:"project-workflows",params:{projectId:"a"},query:{bot:"bot-binding:one"}})');
    await wait('window.fixture.chatState.selectedWorkflowReference?.reference.kind==="bot-deployment"');
    assert.deepEqual(await run('JSON.parse(JSON.stringify(window.fixture.chatState.selectedWorkflowReference.reference))'),{kind:'bot-deployment',projectId:'a',botId:'sales',revision:'published-sales-1',bindingId:'one'});
    await wait('!!document.querySelector(".graph-node[aria-pressed=true]")');
    assert.equal(await run('document.querySelector(".graph-node[aria-pressed=true]").dataset.nodeId'),'bot:one');
    await run('document.querySelectorAll(".bot-choice")[1].click()');
    await wait('window.fixture.chatState.selectedWorkflowReference===undefined');
    assert.equal(await run('document.querySelector(".graph-node[aria-pressed=true]").dataset.nodeId'),'bot:two');
    assert.equal(await run('document.body.textContent.includes("Selected object cannot be referenced.")'),true,'Missing published revision is explicit, never a parent Connection fallback');
    win.focus();win.webContents.focus();
    await run('document.querySelector(".bot-choice").focus()');
    await wait('document.activeElement?.classList.contains("bot-choice")');
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'Space'});win.webContents.sendInputEvent({type:'keyUp',keyCode:'Space'});
    await wait('document.querySelector(".bot-choice").getAttribute("aria-pressed")==="true"');
    assert.equal(await run('document.querySelector("[data-editor-group=right] .context-chip").textContent.includes("BOT:sales")'),true);
    await submitSink('Discuss BOT');
    await run('document.querySelector(".workflow-graph").dispatchEvent(new KeyboardEvent("keydown",{key:"@",code:"Digit2",shiftKey:true,bubbles:true}))');await delay(400);
    if(process.env.SELECTION_SCREENSHOT_DIR) require('node:fs').writeFileSync(require('node:path').join(process.env.SELECTION_SCREENSHOT_DIR,'bot-dark.png'),(await win.webContents.capturePage()).toPNG());
    win.setSize(680,900);await delay(400);
    await run('document.querySelector(".mobile-group-switch button").click()');await delay(200);
    assert.equal(await run('getComputedStyle(document.querySelector(".graph-node[aria-pressed=true]")).borderTopWidth'),'3px');
    await run('document.querySelector(".workflow-graph").dispatchEvent(new KeyboardEvent("keydown",{key:"@",code:"Digit2",shiftKey:true,bubbles:true}))');await delay(400);
    if(process.env.SELECTION_SCREENSHOT_DIR) require('node:fs').writeFileSync(require('node:path').join(process.env.SELECTION_SCREENSHOT_DIR,'bot-narrow.png'),(await win.webContents.capturePage()).toPNG());
    win.setSize(1600,950);await delay(400);
    await run('window.fixture.groups.focus("a","right")');
    await run('document.querySelector('+JSON.stringify('[data-editor-group=right] [aria-label="Clear selection"]')+').click()');
    await wait('!document.querySelector("[data-editor-group=right] .context-chip")');
    await run('window.fixture.router.push({name:"project-workflows",params:{projectId:"a"},query:{bot:"connection:conn"}})');
    await wait('!!document.querySelector(".receiver-directory")');
    const navLinks=await run('[...document.querySelectorAll(".receiver-directory a")].map(e=>e.getAttribute("href"))');
    assert.ok(navLinks.some(href=>href.includes("chat-ordinary")));
    assert.ok(navLinks.some(href=>href.includes("discord-channel")&&href.includes("parent")));
    await run('document.querySelector(".receiver-directory a").click()');
    await wait('window.fixture.router.currentRoute.value.name==="chat"');
    await run('window.fixture.router.push({name:"project-workflows",params:{projectId:"a"},query:{bot:"connection:conn"}})');
    await wait('!!document.querySelector(".receiver-directory a")');
    await run('[...document.querySelectorAll(".receiver-directory a")].find(e=>e.getAttribute("href").includes("discord-channel")).click()');
    await wait('window.fixture.router.currentRoute.value.name==="chat" && window.fixture.router.currentRoute.value.params.sessionId.includes("discord-channel:")');
    // Start from a clean, single-pane workbench with no conversation selected.
    await win.loadURL(${JSON.stringify(url)});
    await wait(visible('.workflow-run-detail'));
    // A scratch composer has an editor owner before it has a session ID.
    await run('[...document.querySelectorAll(".graph-node")].find(e=>e.dataset.flow==="schedule:a"&&e.dataset.nodeType==="action").click()');
    await wait('!!document.querySelector(".graph-node[data-node-type=action][aria-pressed=true]")');
    await run('document.querySelector('+JSON.stringify('[data-project-id="a"] .folders-header [aria-haspopup="menu"]')+').click()');
    await wait(visible('.folder-menu [role="menuitem"]'));
    await run('[...document.querySelectorAll(".folder-menu button")].find(el=>el.textContent.trim()==="Start from scratch").click()');
    await wait('window.fixture.router.currentRoute.value.name==="chat" && !window.fixture.router.currentRoute.value.params.sessionId');
    const scratch='[data-editor-id*="scratch"]';
    await wait('('+visible(scratch+' .context-chip')+')?.textContent.includes("1: schedule-action")');
    await run('window.fixture.freshInput=('+visible(scratch+' .reference-composer')+');window.fixture.freshInput.textContent="Discuss selected action in new conversation";window.fixture.freshInput.dispatchEvent(new Event("input",{bubbles:true}))');
    const freshSend=visible(scratch+' [aria-label="Send message"]');
    await wait(freshSend+' && !('+freshSend+').disabled');
    await run('('+freshSend+').click()');
    await wait('window.fixture.router.currentRoute.value.params.sessionId?.startsWith("web:chat-") && "web:"+window.fixture.lastAdmission?.chatId===window.fixture.router.currentRoute.value.params.sessionId');
    await run('('+visible(scratch+' [aria-label="Clear selection"]')+').click()');
    await wait('!'+visible(scratch+' .context-chip'));
    await open('a');
    assert.equal(await run('!!'+visible('.workflow-inspector')),false,'Clearing from chat must not restore the inspector on return');
    if(process.env.EDITOR_GROUP_SCREENSHOT) require('node:fs').writeFileSync(process.env.EDITOR_GROUP_SCREENSHOT,(await win.webContents.capturePage()).toPNG());
    await win.close();console.log('WORKFLOW_SELECTION_SYNC_OK');app.quit();})().catch(error=>{console.error(error);app.exit(1)});`
  const entry = resolve(directory, 'main.cjs')
  await build({ stdin: { contents: script, resolveDir: directory, sourcefile: 'fixture-run.cjs' }, outfile: entry, bundle: true, platform: 'node', format: 'cjs', external: ['electron'] })
  const env = { ...process.env }
  // Windows Electron treats an existing empty key as run-as-Node too.
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(desktopRequire('electron') as string, [entry], { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk }); child.stderr.on('data', chunk => { output += chunk })
  const timer = setTimeout(() => child.kill(), 80_000)
  t.after(() => { clearTimeout(timer); if (child.exitCode === null) child.kill() })
  const [code] = await once(child, 'close'); if (code !== 0) console.error(output); assert.equal(code, 0, output); assert.match(output, /WORKFLOW_SELECTION_SYNC_OK/)
  assert.deepEqual(requests.filter(request => request.method !== 'GET'), Array(5).fill({ path: '/projects/a/api/chat/send', method: 'POST' }), 'Only the explicit send submits; editor movement never forks, prepares or submits')
  assert.deepEqual(sentBodies[0]!.references, [{ kind: 'workflow', projectId: 'a', workflowId: 'schedule:a', revision: 1, runId: 'run:a' }, { kind: 'workflow', projectId: 'a', workflowId: 'schedule:a', revision: 1, runId: 'run:a', selector: { kind: 'node', index: 0, nodeKind: 'schedule-action' } }])
  assert.deepEqual(sentBodies[1]!.references, [{ kind: 'connection-sink', projectId: 'a', connectionId: 'conn' }])
  assert.deepEqual(sentBodies[2]!.references, [{ kind: 'connection-sink', projectId: 'a', connectionId: 'conn', receiverId: 'group' }])
  assert.deepEqual(sentBodies[3]!.references, [{ kind: 'bot-deployment', projectId: 'a', botId: 'sales', revision: 'published-sales-1', bindingId: 'one' }])
  assert.deepEqual(sentBodies[4]!.references, [(sentBodies[0]!.references as unknown[])[1]])
  assert.equal(sentBodies[4]!.content, 'Discuss selected action in new conversation')
  assert.match(frozenHistory[4]!, /Host-resolved identity snapshot/)
  assert.match(frozenHistory[4]!, /schedule-action/)
  assert.match(frozenHistory[3]!, /observations\/deployment\//)
  assert.match(frozenHistory[1]!, /v:connections\/conn\/sink.json/)
  assert.match(frozenHistory[2]!, /v:connections\/conn\/receivers\/group.json/)
  assert.match(frozenHistory[2]!, /v:bots\/authoring/)
  assert.equal(sentBodies[0]!.content, 'Right unsent draft')
  assert.equal(sentBodies[0]!.media, undefined)
  assert.match(frozenHistory[0]!, /Host-resolved identity snapshot/)
  assert.match(frozenHistory[0]!, /"name":"Workflow a"/)
  assert.equal(frozenHistory[0]!.includes('Changed after admission'), false)
  for (const id of ['a', 'b']) assert(requests.some(request => request.path === `/projects/${id}/api/workflows`), `Workflow reads are scoped to ${id}`)
})
