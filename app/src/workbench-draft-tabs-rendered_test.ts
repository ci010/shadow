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
import { getRequestListener } from '@hono/node-server'
import { registerSessionImports } from '../../src/session-imports/routes.ts'

const root = fileURLToPath(new URL('../..', import.meta.url))
const desktopRequire = createRequire(new URL('../../desktop/package.json', import.meta.url))
const { build } = desktopRequire('esbuild') as typeof import('esbuild')

const options = {
  timeout: 120_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'Electron requires a display server.' : false,
}

async function runDraftFixture(t: test.TestContext, scenario: string, childClient = false) {
  const directory = resolve(root, '.test-artifacts', `draft-tabs-${randomUUID()}`)
  await mkdir(directory, { recursive: true })
  const imports = new Hono()
  const closeImports = registerSessionImports(imports, {
    home: directory, projectId: 'a', authorize: () => true, available: () => true,
    hasFolder: id => folders.some(folder => folder.id === id),
    devices: () => [
      { nodeId: 'fixture-main', role: 'main', name: 'Main test', available: true },
      { nodeId: 'fixture-child', role: 'child', name: 'Child test', available: true },
    ],
    source: {
      async scan(node, path) {
        assert.equal(node, 'fixture-child')
        assert.equal(path, '~/.copilot/session-state')
        return { indexPresent: true, keys: [{ key: 'auto', log: false, workspace: false, partial: true, turns: 24 }] }
      },
      async read(node, path, key, name) {
        assert.equal(node, 'fixture-child')
        assert.equal(path, '~/.copilot/session-state')
        assert.equal(key, 'auto')
        assert.equal(name, 'index.turns')
        return new Blob([[
          { type: 'session.start', data: { sessionId: key, indexTurns: 24 } },
          ...Array.from({ length: 24 }, (_, i) => ({ type: 'user.message', data: { content: `Auto import ${i}` } })),
        ].map(row => JSON.stringify(row)).join('\n')]).stream()
      },
    },
  })
  const importHandler = getRequestListener(new Hono().route('/projects/a', imports).fetch)
  t.after(() => { closeImports(); return rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }) })
  const projects = [{ id: 'a', name: 'Project A', createdAt: '2026-01-01' }]
  const folders = [
    { id: 'folder-1', name: 'Alpha', path: '/synthetic/alpha', createdAt: '2026-01-01', projectId: 'a' },
    { id: 'folder-2', name: 'Beta', path: '/synthetic/beta', createdAt: '2026-01-01', projectId: 'a' },
  ]
  const sessions = [
    { sessionId: 'web:chat-existing', title: 'Existing chat', mode: 'session', lastActivityAt: '2026-01-20T00:00:00Z' },
    ...Array.from({ length: 11 }, (_, i) => ({ sessionId: `web:chat-recent-${i}`, title: `Recent ${i}`, mode: 'session',
      finalReplyTimes: i === 0 ? ['2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z'] : i === 10 ? ['2026-01-11T00:00:00.000Z'] : [],
      lastActivityAt: new Date(Date.UTC(2026, 0, i + 1)).toISOString() })),
  ]
  const server = await createServer({
    configFile: false,
    envDir: false,
    root: resolve(root, 'app'),
    logLevel: 'error',
    cacheDir: resolve(directory, 'cache'),
    optimizeDeps: { noDiscovery: true, include: ['vue', 'vue-router', '@vue-flow/core'] },
    plugins: [vue(), UnoCSS({ configFile: resolve(root, 'app/unocss.config.ts') }), {
      name: 'draft-tabs-fixture',
      resolveId: id => id === '/fixture.ts' ? '\0draft-tabs-fixture' : undefined,
      load(id) {
        if (id !== '\0draft-tabs-fixture') return
        return `import {createResourceApp as createApp} from '/src/stores/app.ts';
          import {h} from 'vue';
          import {createRouter,createMemoryHistory} from 'vue-router';
          import Workspace from '/src/components/ProjectsWorkspace.vue';
          import {setLocalePreference} from '/src/i18n.ts';
          import {createInstallationContextProvider} from '/src/composables/useInstallationContext.ts';
          import '/src/styles.css';
          import 'virtual:uno.css';
          setLocalePreference('en');
          const router=createRouter({history:createMemoryHistory(),routes:[
            {path:'/projects/:projectId/board',name:'project-board',component:{render:()=>null}},
            {path:'/projects/:projectId/chat/:sessionId?',name:'chat',component:{render:()=>null}},
            {path:'/projects/:projectId/workflows',name:'project-workflows',component:{render:()=>null}},
            {path:'/projects/:projectId/settings/:section?',name:'project-settings',component:{render:()=>null}},
            {path:'/projects',name:'projects',component:{render:()=>null}},
            {path:'/settings/:section?',name:'settings',component:{render:()=>null}},
          ]});
          window.fixture={router,sends:[],allocations:[],patches:[],missingFolder:false};
          const request=window.fetch.bind(window);
          window.fetch=async(url,init)=>{
            const path=new URL(url, location.href).pathname;
            if(path==='/api/app/model-defaults' && window.fixture.appModel){
              const model=window.fixture.appModel;
              return Response.json({model,temperature:0.5,overrides:{model},inherited:{model:'built-in',temperature:0.7}});
            }
            if(path==='/projects/a/api/folders' && window.fixture.holdFolder) {
              window.fixture.holdFolder=false;
              await new Promise(resolve=>{window.fixture.resumeFolder=resolve});
            }
            if(path==='/projects/a/api/folders' && window.fixture.missingFolder) return Response.json({folders:[]});
            if(path.endsWith('/folders/folder-1/sessions')) {
              window.fixture.allocations.push(path);
              return Response.json({sessionId:'web:chat-repo',chatId:'chat-repo'});
            }
            if(path.includes('/api/sessions/') && path.endsWith('/config') && init.method==='PATCH') {
              const patch=JSON.parse(init.body), key=decodeURIComponent(path.split('/').at(-2));
              window.fixture.patches.push({key,patch});
              const config=window.fixture.config ??= {};
              for(const [name,value] of Object.entries(patch)) { if(value===null) delete config[name]; else config[name]=value; }
              return Response.json({key,config});
            }
            if(path.startsWith('/projects/a/api/session-imports')) {
              if(new Headers(init.headers).get('X-Shadow-Import-Project')!=='a') throw Error('Missing explicit Project');
              if(init.method==='POST') window.fixture.imports=(window.fixture.imports||[]).concat(path);
              return request(url,init);
            }
            if(path.endsWith('/api/chat/upload') && window.fixture.imports) {
              const file=init.body.get('file');window.fixture.upload=JSON.parse(await file.text());
              return Response.json({path:'uploads/'+file.name});
            }
            if(path.endsWith('/api/chat/send')) {
              const payload=JSON.parse(init.body);window.fixture.sends.push({path,payload});
              window.fixture.config={...payload.config};
              return Response.json({chatId:payload.chatId,requestId:'accepted-'+window.fixture.sends.length});
            }
            return request(url,init);
          };
          const app=createApp({render:()=>h(Workspace,{apiBase:location.origin,visible:true})});
          app.provide(Symbol.for('shadow.live-client-pool'),{
            onDispose:()=>()=>{},
            observeHost:(_base,callback)=>{callback({phase:'live'});return()=>{}},
            client:()=>({subscribe:()=>({close(){},ready:async()=>{}})}),
          });
          if (${JSON.stringify(childClient)}) app.use(createInstallationContextProvider({
            mode:'child',localNodeId:'fixture-child',version:1,mainConnection:'connected',mainLatencyMs:null,apiBase:location.origin,
          }));
          app.use(router);
          router.push({name:'chat',params:{projectId:'a'}});
          router.isReady().then(()=>app.mount('#app'));`
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const path = new URL(req.url!, 'http://fixture').pathname
          const json = (body: unknown) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)) }
          if (path === '/') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><html><body><div id="app"></div><script type="module" src="/fixture.ts"></script></body></html>'); return }
          if (!/^\/(?:projects\/[^/]+\/)?(?:api|debug)\//.test(path)) return next()
          if (path.startsWith('/projects/a/api/session-imports')) return importHandler(req, res)
          if (path === '/api/projects') return json({ projects })
          if (path === '/api/app/model-defaults') return json({ model: 'app-default@demo', temperature: 0.5, reasoningEffort: 'high',
            overrides: { model: 'app-default@demo' }, inherited: { model: 'built-in', temperature: 0.7 } })
          if (/\/status$/.test(path)) return json({ state: 'ready' })
          if (path === '/projects/d/api/folders') return json({ folders: Array.from({ length: 24 }, (_, i) => ({
            id: `repo-${i}`, name: `Repository ${i}`, path: `/synthetic/repo-${i}`, projectId: 'd', createdAt: '2026-01-01',
          })) })
          if (path.endsWith('/api/folders')) return json({ folders })
          if (path.endsWith('/api/sessions/summary')) return json({ sessions, nodes: [] })
          if (path.endsWith('/api/sessions/stages')) return json({ activity: {} })
          if (path.endsWith('/api/config')) return json({ agent: { model: 'fixture', workspace: '/synthetic/home', temperature: 0.5 } })
          if (path.endsWith('/api/models')) {
            const models = ['fixture', 'alt@demo', 'app-default@demo', 'gpt-6.3-astra@demo']
            if (!path.startsWith('/projects/a/')) models.push('other@demo')
            return json({ models, providers: [{ id: 'demo', type: 'openai', name: 'Fixture' }],
              infos: models.map(id => ({ id, reasoningEfforts: id === 'gpt-6.3-astra@demo' ? ['low', 'medium', 'high', 'xhigh', 'max'] : ['none', 'low', 'high'] })) })
          }
          if (path.endsWith('/api/service-groups')) return json({ revision: 'r1', agents: [], groups: [] })
          if (path.endsWith('/api/chat/session')) return json({
            revision: 'a'.repeat(64), historyRevision: 'a'.repeat(64),
            data: { chatId: 'chat-existing', currentPhysicalId: 'p0', previousPhysicalId: null, segmentIndex: 0, history: [], tools: [], commandResults: [], decisionRecords: [] },
          })
          json({ projects, sessions: [], nodes: [], activity: {}, jobs: [], requests: [], messages: [], tools: [], providers: [] })
        })
      },
    }],
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: { ignored: ['**/*'] } },
  })
  await server.listen()
  t.after(() => { server.httpServer?.closeAllConnections(); return server.close() })
  const url = server.resolvedUrls!.local[0]!
  const script = `const assert=require('node:assert/strict');const {app,BrowserWindow}=require('electron');const {setTimeout:delay}=require('node:timers/promises');app.setPath('userData',require('node:path').join(process.cwd(),'profile'));app.on('window-all-closed',()=>{});
    (async()=>{
      await app.whenReady();
      const win=new BrowserWindow({show:false,width:1300,height:850,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
      win.webContents.on('console-message',d=>console.error('Renderer:',d.message));
      const run=s=>win.webContents.executeJavaScript(s);
      const wait=async s=>{for(let i=0;i<240;i++){if(await run('Boolean('+s+')'))return;await delay(50)}throw Error('Timeout '+s+' '+await run('document.body.innerText'))};
      const draftTabs=()=>run('[...document.querySelectorAll(".editor-tab [role=tab]")].filter(e=>e.getBoundingClientRect().width && e.textContent.trim()==="New conversation").length');
      const allTabs=()=>run('[...document.querySelectorAll(".editor-tab [role=tab]")].filter(e=>e.getBoundingClientRect().width).map(e=>e.textContent.trim())');
      await win.loadURL(${JSON.stringify(url)});
      await wait('document.querySelector(".editor-tab [role=tab]")?.textContent.trim()==="New conversation"');
      await run(\`window.ws=document.querySelector('.projects-workspace').__vueParentComponent;while(window.ws.type.__name!=='ProjectsWorkspace')window.ws=window.ws.parent;window.groups=window.ws.setupState.editorGroups;undefined;\`);

      ${scenario}
      win.close();console.log('DRAFT_TABS_OPTION_A_OK');app.exit(0);
    })().catch(e=>{console.error(e);app.exit(1)});`
  const entry = resolve(directory, 'main.cjs')
  await build({ stdin: { contents: script, resolveDir: root, sourcefile: 'draft-tabs.cjs', loader: 'js' }, outfile: entry, bundle: true, platform: 'node', format: 'cjs', external: ['electron'] })
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(desktopRequire('electron') as string, [entry], { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk })
  const timer = setTimeout(() => child.kill(), 80_000)
  t.after(() => { clearTimeout(timer); if (child.exitCode === null) child.kill() })
  const [code] = await once(child, 'close')
  assert.equal(code, 0, output)
  assert.match(output, /DRAFT_TABS_OPTION_A_OK/)
}

test('new chat accepts files and images dropped on the editor without sending', options, t => runDraftFixture(t, `
      await run('document.querySelector(".compose-trigger").click()');
      await wait('document.querySelector(".compose-first .reference-composer")');
      await run('window.dropDraft = (type) => { const data = new DataTransfer(); data.items.add(new File(["text"], "notes.txt", {type:"text/plain"})); data.items.add(new File(["image"], "photo.png", {type:"image/png"})); return document.querySelector(".compose-first .reference-composer").dispatchEvent(new DragEvent(type, {bubbles:true, cancelable:true, dataTransfer:data})) }; undefined');
      assert.equal(await run('window.dropDraft("dragover")'),false);
      await wait('document.querySelector(".compose-first .attachment-drop-target")');
      await run('window.dropDraft("drop")');
      await wait('document.querySelectorAll(".compose-first .attachment-chip").length===2');
      assert.equal(await run('document.querySelector(".compose-first .attachment-caption").textContent'),'notes.txt');
      assert.equal(await run('document.querySelector(".compose-first .attachment-thumb").alt'),'photo.png');
      assert.equal(await run('!!document.querySelector(".compose-first .attachment-drop-target")'),false);
      assert.equal(await run('window.fixture.sends.length'),0);
`))

test('a project handoff keeps the draft instead of sending an unavailable model or effort', options, t => runDraftFixture(t, `
      await run('document.querySelector(".compose-trigger").click()');
      await wait('document.querySelector(".compose-first .model-label")?.textContent==="fixture"');
      await run('document.activeElement.textContent="Keep this";document.activeElement.dispatchEvent(new Event("input",{bubbles:true}))');
      for(const [settings,reason] of [[{model:'other@demo'},'model is unavailable'],[{thinking:{type:'enabled'},reasoningEffort:'xhigh'},'saved effort']]) {
        await run('window.ws.setupState.composeSettings='+JSON.stringify(settings)+';undefined');
        await run('document.querySelector(".compose-first .composer-send").click()');
        await wait('document.querySelector(".compose-first .composer-error")?.textContent.includes('+JSON.stringify(reason)+')');
        assert.equal(await run('document.querySelector(".compose-first .reference-composer").textContent'),'Keep this');
        assert.equal(await run('window.fixture.sends.length'),0);
      }
`))

test('Ctrl+wheel filters supported levels and a running chat accepts model and effort changes for the next turn', options, t => runDraftFixture(t, `
      await run('window.ws.setupState.projects.push({id:"b",name:"Second",createdAt:"2026-01-02"})');
      await wait('document.querySelectorAll(".project-toggle").length===2');
      const wheel=(deltaY,ctrlKey=true)=>run('document.activeElement.dispatchEvent(new WheelEvent("wheel",'+JSON.stringify({deltaY,ctrlKey,cancelable:true,bubbles:true})+'))');
      await wait('document.querySelector(".chat-composer .model-label")?.textContent==="fixture"');
      await run('document.querySelector(".reference-composer").focus()');
      assert.equal(await wheel(-100),false);
      await wait('document.querySelector(".chat-composer .effort-meter strong")?.textContent==="None"');
      await run('document.dispatchEvent(new KeyboardEvent("keydown",{key:"n",ctrlKey:true,bubbles:true,cancelable:true}))');
      const composing='document.activeElement.matches(".compose-first .reference-composer")';
      await wait(composing);
      await wait('document.querySelector(".compose-first .model-effort")?.textContent.includes("High")');
      const inputTop=()=>run('document.activeElement.getBoundingClientRect().top');
      const top=await inputTop();
      assert.equal(await wheel(100,false),true);
      assert.equal(await wheel(100),false);
      await wait('document.querySelector(".compose-first .effort-meter strong")?.textContent==="Low"');
      assert.equal(await run('document.querySelectorAll(".compose-first .effort-meter .filled").length'),1);
      assert.equal(await run('document.querySelector(".compose-first .effort-meter").getBoundingClientRect().bottom <= document.querySelector(".compose-projects").getBoundingClientRect().top'),true);
      assert.equal(await inputTop(),top);
      assert.equal(await run('window.ws.setupState.composeSettings.model'),undefined);
      assert.equal(await run(composing),true);
      await run('document.querySelector(".project-card").click()');
      await wait('document.querySelector(".compose-first .model-label")?.textContent==="fixture"');
      await wait(composing);
      assert.equal(await wheel(-100),false);
      await wait('document.querySelector(".compose-first .effort-meter strong")?.textContent==="High"');
      await wait('!document.querySelector(".compose-first .effort-meter")');
      await run('document.activeElement.textContent="First turn";document.activeElement.dispatchEvent(new Event("input",{bubbles:true}))');
      await run('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}))');
      await wait('window.fixture.sends.length===1');
      assert.deepEqual(await run('window.fixture.sends[0].payload.config'),{thinking:{type:'enabled'},reasoningEffort:'high'});

      // The fixture admits the first message but never completes it. Configure
      // the next turn without stopping the current one or changing its payload.
      await wait('!document.querySelector(".compose-first") && !!document.querySelector(".composer-stop")');
      const focusInput=()=>run('[...document.querySelectorAll(".reference-composer")].find(el=>el.getClientRects().length).focus()');
      const click=selector=>run('document.querySelector('+JSON.stringify(selector)+').click()');
      const openPage=async page=>{
        await wait('!document.querySelector(".composer-popover-backdrop")');
        await run('[...document.querySelectorAll(".chat-composer .model-label")].find(el=>el.getClientRects().length).closest("button").click()');
        await wait('document.querySelector(".model-menu-effort") && !document.querySelector(".model-menu-effort").disabled');
        assert.equal(await run('document.querySelector(".model-menu-context").disabled'),true);
        await click('.model-menu-'+page);
      };
      await focusInput();
      assert.equal(await wheel(100),false);
      await wait('window.fixture.config.reasoningEffort==="low"');
      await wait('document.querySelector(".chat-composer .effort-meter strong")?.textContent==="Low"');
      assert.equal(await wheel(100),false);
      await wait('window.fixture.config.thinking.type==="disabled"');
      await openPage('model');
      await wait('document.querySelector(".model-option[title*=astra]")');
      await click('.model-option[title*=astra]');
      await wait('window.fixture.config.model==="gpt-6.3-astra@demo"');
      assert.notEqual(await run('window.fixture.config.thinking?.type'),'disabled');
      assert.equal(await run('window.fixture.patches.length'),3,'model and effort change together');
      await openPage('effort');
      await wait('document.querySelector(".effort-option")');
      assert.deepEqual(await run('[...document.querySelectorAll(".effort-option .setting-option-copy > span")].map(el=>el.textContent)'),['Default','Low','Medium','High','XHigh','Max']);
      await run('[...document.querySelectorAll(".effort-option")].find(el=>el.textContent.trim()==="Medium").click()');
      await wait('window.fixture.config.reasoningEffort==="medium" && !document.querySelector(".composer-popover-backdrop")');
      await focusInput();
      assert.equal(await wheel(100),false);
      await wait('window.fixture.config.reasoningEffort==="low" && document.querySelectorAll(".chat-composer .effort-meter .segments span").length===5');
      assert.equal(await wheel(100),false);
      assert.equal(await run('window.fixture.patches.length'),5,'lower limit cannot wrap to None or Default');
      assert.equal(await run('!!document.querySelector(".composer-stop")'),true);
      assert.equal(await run('window.fixture.sends[0].payload.config.reasoningEffort'),'high');
`))

test('Option A draft lifecycle: single reusable empty draft per Project, sidebar replacement, close disposal, and isolated composer text', options, t => runDraftFixture(t, `
      // 1. Promote the initial draft (simulating first send) and then repeatedly trigger New conversation
      //    across scratch and different folders: only ONE empty draft tab should exist.
      const initialKey = await run('window.ws.setupState.selected.key');
      await run('window.ws.setupState.prepared('+JSON.stringify(initialKey)+', "web:chat-sent-1")');
      await delay(100);
      await run('window.ws.setupState.startDraft("a")');
      await wait('[...document.querySelectorAll(".editor-tab [role=tab]")].filter(e=>e.textContent.trim()==="New conversation").length===1');
      const secondDraftKey = await run('window.ws.setupState.selected.key');
      assert.notEqual(secondDraftKey, initialKey);
      // Repeated scratch/folder draft opens must reuse the exact same empty draft tab (no UUID proliferation).
      await run('window.ws.setupState.startDraft("a")');
      await run('window.ws.setupState.startDraft("a", {id:"folder-1",name:"Alpha",path:"/synthetic/alpha",createdAt:"2026-01-01"})');
      await run('window.ws.setupState.startDraft("a", {id:"folder-2",name:"Beta",path:"/synthetic/beta",createdAt:"2026-01-01"})');
      await run('window.ws.setupState.startDraft("a")');
      await delay(150);
      assert.equal(await draftTabs(), 1, 'repeated new-draft actions reuse the single empty draft tab');
      assert.equal(await run('window.ws.setupState.selected.key'), secondDraftKey);

      // Project rows show the full navigation quota without an extra disclosure.
      await wait('document.querySelectorAll(".legacy-chats .session-item-title").length===10');
      assert.deepEqual(await run('Array.from(document.querySelectorAll(".legacy-chats .session-item-title"),el=>el.textContent.trim())'),
        ['Existing chat',...Array.from({length:9},(_,i)=>'Recent '+(10-i))]);
      assert.equal(await run('!!document.querySelector(".legacy-chats .show-recent")'),false);
      // Cross the overflow threshold without resizing the sidebar horizontally.
      await run('document.querySelector(".project-groups").style.maxHeight="320px"');
      const geometry=()=>run('(()=>{const list=document.querySelector(".project-groups"),heading=list.querySelector(".project-toggle-name"),actions=list.querySelector(".folders-header-actions");return [list.clientWidth,heading.getBoundingClientRect().left,actions.getBoundingClientRect().right]})()');
      const overflowing='document.querySelector(".project-groups").scrollHeight>document.querySelector(".project-groups").clientHeight';
      await wait(overflowing);
      const expanded=await geometry();
      // Seek the actual layout transition rather than racing a short animation on CI.
      win.webContents.debugger.attach('1.3');
      const motion=value=>win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value}]});
      await motion('no-preference');
      const toggle=()=>run(\`(async()=>{
        const button=document.querySelector('.project-toggle'), panel=document.querySelector('.project-disclosure');
        const height=()=>panel.getBoundingClientRect().height;
        const before=height();button.click();await Promise.resolve();
        const animation=panel.getAnimations().find(a=>a.transitionProperty==='grid-template-rows');
        if(!animation)return [before,null,height()];
        animation.pause();animation.currentTime=animation.effect.getTiming().duration/2;
        const middle=height();animation.finish();return [before,middle,height()];
      })()\`);
      const [full,closing,closed]=await toggle();
      assert.ok(full>closing && closing>0 && closed===0,'project content slides up to zero height');
      assert.equal(await run('document.querySelector(".project-disclosure").inert'),true);
      assert.equal(await run('document.querySelector(".project-toggle .reply-count")?.textContent'),'3','collapsed project includes replies outside the ten visible rows');
      assert.equal(await run('document.querySelector(".legacy-chats .session-select").focus();!!document.activeElement.closest(".project-disclosure")'),false);
      await wait('!('+overflowing+')');
      assert.deepEqual(await geometry(),expanded);
      const [start,opening,end]=await toggle();
      assert.ok(start===0 && opening>0 && opening<full && end===full,'project content slides down to its natural height');
      await wait(overflowing);
      assert.deepEqual(await geometry(),expanded);
      const reversed=await run(\`(async()=>{
        const button=document.querySelector('.project-toggle'), panel=document.querySelector('.project-disclosure');
        button.click();await Promise.resolve();
        const anim=panel.getAnimations().find(a=>a.transitionProperty==='grid-template-rows');
        anim.pause();anim.currentTime=anim.effect.getTiming().duration/2;
        const mid=panel.getBoundingClientRect().height;
        button.click();await Promise.resolve();
        const after=panel.getBoundingClientRect().height;
        await Promise.all(panel.getAnimations().map(a=>a.finished));
        return [mid,after,panel.getBoundingClientRect().height];
      })()\`);
      assert.ok(reversed[0]>0 && reversed[0]<full && Math.abs(reversed[0]-reversed[1])<1 && reversed[2]===full,'reversing a collapse continues from its current height');
      await motion('reduce');await wait('matchMedia("(prefers-reduced-motion: reduce)").matches');
      assert.deepEqual(await toggle(),[full,null,0]);
      assert.deepEqual(await toggle(),[0,null,full]);
      win.webContents.debugger.detach();
      await run('document.querySelector(".project-groups").style.removeProperty("max-height")');

      // 2. Selecting an existing session from the sidebar replaces the empty draft tab instead of leaving it behind.
      await wait('[...document.querySelectorAll(".session-select")].some(e=>e.textContent.includes("Existing chat"))');
      await run('[...document.querySelectorAll(".session-select")].find(e=>e.textContent.includes("Existing chat")).click()');
      await wait('window.fixture.router.currentRoute.value.params.sessionId==="web:chat-existing"');
      await delay(150);
      assert.equal(await draftTabs(), 0, 'empty draft tab is replaced on sidebar session switch');
      assert.equal(await run('window.ws.setupState.resources.some(r=>r.key==='+JSON.stringify(secondDraftKey)+')'), false, 'replaced empty draft resource is disposed');

      // 3. A dirty draft is preserved when starting another new draft, and the two drafts keep isolated composer text.
      await run('window.ws.setupState.startDraft("a")');
      await wait('[...document.querySelectorAll(".editor-tab [role=tab]")].filter(e=>e.textContent.trim()==="New conversation").length===1');
      await wait('[...document.querySelectorAll(".reference-composer")].some(e=>e.getBoundingClientRect().width)');
      await run(\`(()=>{
        const input=[...document.querySelectorAll('.reference-composer')].find(e=>e.getBoundingClientRect().width);
        input.textContent='Dirty draft A';
        input.dispatchEvent(new Event('input',{bubbles:true}));
      })()\`);
      await delay(100);
      const dirtyKey = await run('window.ws.setupState.selected.key');
      await run('window.ws.setupState.startDraft("a")');
      await delay(150);
      assert.equal(await draftTabs(), 2, 'starting a new draft while an existing draft has unsent input opens a fresh empty draft');
      const freshKey = await run('window.ws.setupState.selected.key');
      assert.notEqual(freshKey, dirtyKey);
      const freshText = await run(\`[...document.querySelectorAll('.reference-composer')].find(e=>e.getBoundingClientRect().width)?.textContent ?? ''\`);
      assert.equal(freshText, '', 'fresh draft does not inherit dirty draft composer text');

      // Calling startDraft again still reuses the single empty draft (never grows to 3).
      await run('window.ws.setupState.startDraft("a")');
      await delay(100);
      assert.equal(await draftTabs(), 2, 'single empty draft slot caps growth even alongside a dirty draft');

      // 4. Closing a draft tab disposes its ConversationResource instead of keeping hidden owners mounted.
      await run('window.groups.close('+JSON.stringify(freshKey + ':')+')');
      await delay(100);
      assert.equal(await draftTabs(), 1);
      assert.equal(await run('window.ws.setupState.resources.some(r=>r.key==='+JSON.stringify(freshKey)+')'), false);

      // Global composer: no send, inherited scope, or overwrite before choosing.
      const key = (key,extra={}) => run('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",'+JSON.stringify({key,bubbles:true,cancelable:true,...extra})+'))');
      const fill = text => run('(()=>{const el=document.activeElement;el[el.isContentEditable?"textContent":"value"]='+JSON.stringify(text)+';el.dispatchEvent(new Event("input",{bubbles:true}))})()');
      const composing='document.activeElement.matches(".compose-first .reference-composer")';
      const choosing='document.activeElement.matches(".compose-first input[role=combobox]")';
      await run('window.ws.setupState.projects.push({id:"b",name:"Second",createdAt:"2026-01-02"})');
      await wait('document.querySelectorAll(".project-toggle").length===2');
      assert.equal(await run('document.querySelectorAll("#projects-sidebar .chat-new-row").length'),1);
      assert.equal(await run('document.querySelectorAll(".project-groups .chat-new, .project-groups .chat-add").length'),0);
      const layout=await run(\`(()=>{
        const find=s=>document.querySelector(s), x=s=>find(s).getBoundingClientRect().left;
        const button=find('.compose-trigger'), surface=getComputedStyle(button.closest('.global-new-row'));
        return {height:button.getBoundingClientRect().height, radius:surface.borderTopLeftRadius,
          visible:surface.backgroundColor!==getComputedStyle(find('#projects-sidebar')).backgroundColor,
          left:[x('.session-search-trigger > span'),x('.compose-trigger .tree-icon'),x('.project-section-heading h1'),x('.project-toggle > span:first-child')]};
      })()\`);
      assert.ok(layout.height>=40 && layout.visible);
      assert.equal(layout.radius,'0px');
      assert.equal(new Set(layout.left).size,1);
      const projectPitch = () => run('(()=>{const [first,second]=document.querySelectorAll(".project-toggle");return second.getBoundingClientRect().top-first.getBoundingClientRect().top})()');
      await run('document.querySelector(".project-toggle").click()');
      await wait('document.querySelector(".project-disclosure").getBoundingClientRect().height===0');
      assert.equal(await projectPitch(),34,'collapsed project rows have a 2px gap');
      await run('document.querySelector(".project-toggle").click()');
      await wait('document.querySelector(".project-disclosure").getBoundingClientRect().height>0');
      assert.equal(await run('document.querySelector(".session-search-trigger").getBoundingClientRect().bottom<=document.querySelector(".compose-trigger").getBoundingClientRect().top'),true);
      await key('n',{ctrlKey:true});await wait(composing);
      assert.equal(await run('!!document.querySelector("dialog[open], .compose-first textarea")'),false);
      assert.equal(await run('window.groups.active("@app").id'),'@app:compose');
      const tabCount = await run('window.ws.setupState.resources.length');
      await key('n',{ctrlKey:true});await wait(composing);
      assert.equal(await run('document.querySelectorAll(".compose-first").length'),1);
      const click=selector=>run('document.querySelector('+JSON.stringify(selector)+').click()');
      const selectModel=async model=>{
        await click('.compose-first button[aria-label="Choose model"]');
        await wait('document.querySelector(".model-menu-model")');await click('.model-menu-model');
        const option='.model-menu .model-option[title="'+model+'"]';
        await wait('document.querySelector('+JSON.stringify(option)+')');await click(option);
        await wait('!document.querySelector(".model-menu")');
        await wait(composing);
      };
      assert.equal(await run('document.querySelectorAll(".project-card").length'),2);
      assert.equal(await run('!!document.querySelector(".compose-workspaces, .project-card[aria-pressed=true]")'),false);
      assert.equal(await run('document.querySelector(".compose-projects").getBoundingClientRect().bottom<=document.querySelector(".compose-first .composer-box").getBoundingClientRect().top'),true);
      // Unaddressed drafts display App defaults without pinning them as overrides.
      const modelLabel='document.querySelector(".compose-first .model-label").textContent';
      await wait(modelLabel+'==="app-default"');
      assert.match(await run('document.querySelector(".compose-first .model-effort").textContent'),/high/i);
      await fill('@Existing');
      await run('window.getSelection().collapse(document.activeElement.firstChild,9);document.activeElement.dispatchEvent(new KeyboardEvent("keyup"))');
      // Hidden Electron windows set activeElement without firing native focus.
      await run('document.activeElement.dispatchEvent(new FocusEvent("focus"))');
      await wait('document.querySelector(".session-ref-status")?.textContent==="Choose a project"');
      await click('.project-card');await wait(modelLabel+'==="fixture"');
      await wait('document.querySelector(".session-ref-option")?.textContent.includes("Existing chat")');
      await key('Enter');
      await wait('document.querySelector(".compose-first .composer-reference-source")?.getAttribute("href")==="/projects/a/chat/web%3Achat-existing"');
      assert.equal(await run(composing),true);
      assert.equal(await run('window.ws.setupState.resources.length'),tabCount);
      await fill('');
      await click('.project-card[aria-pressed=true]');await wait(modelLabel+'==="app-default"');
      await run('window.fixture.appModel="updated@demo";window.dispatchEvent(new CustomEvent("shadow:config-changed"))');
      await wait(modelLabel+'==="updated"');
      await selectModel('alt@demo');
      await run('window.fixture.appModel="new-default@demo";window.dispatchEvent(new CustomEvent("shadow:config-changed"))');
      await click('.compose-first button[aria-label="Choose model"]');
      await wait('document.querySelector(".model-menu-model")');await click('.model-menu-model');
      await wait('document.querySelector(".model-option:not([title]) small")?.textContent==="new-default"');
      assert.equal(await run(modelLabel),'alt');
      await click('.model-option:not([title])');await wait('!document.querySelector(".model-menu")');await wait(composing);
      assert.equal(await run(modelLabel),'new-default');
      await selectModel('alt@demo');
      await run('window.fixture.editor=document.activeElement;undefined');
      await fill('unsent global draft');await key('Enter',{isComposing:true});await wait(composing);
      await run('window.getSelection().collapse(document.activeElement.firstChild,6)');
      await key('Enter');await wait(choosing);
      assert.equal(await run('window.fixture.editor.getClientRects().length>0'),true);
      assert.equal(await run('document.querySelector(".compose-first .destination-menu").getBoundingClientRect().top>=document.querySelector(".compose-first .composer-box").getBoundingClientRect().bottom'),true);
      assert.equal(await run('window.ws.setupState.resources.length'),tabCount);
      await key('Enter',{repeat:true});await wait(choosing);
      await key('Escape');await wait(composing);
      assert.equal(await run('document.activeElement.textContent'),'unsent global draft');
      assert.equal(await run('document.activeElement===window.fixture.editor'),true);
      assert.equal(await run('window.getSelection().anchorOffset'),6);
      await run('(()=>{const el=document.querySelector(".compose-first .composer-file-input"),data=new DataTransfer();data.items.add(new File(["local"],"draft.txt",{type:"text/plain"}));el.files=data.files;el.dispatchEvent(new Event("change",{bubbles:true}))})()');
      await wait('document.querySelector(".compose-first .attachment-chip")');
      await key('Enter');await wait(choosing);await key('Escape');await wait(composing);
      assert.equal(await run('document.querySelector(".compose-first .attachment-caption").textContent'),'draft.txt');
      await run('document.querySelector(".compose-first .attachment-chip > button:last-child").click()');
      await wait('!document.querySelector(".compose-first .attachment-chip")');
      assert.equal(await run('window.fixture.sends.length'),0);
      assert.equal(await run('JSON.stringify(localStorage).includes("unsent global draft")'),false);
      await key('Enter');await wait(choosing);await key('ArrowDown');await key('Enter');
      await wait('window.fixture.sends.length===1');
      assert.equal(await run('window.fixture.sends[0].payload.config.model'),'alt@demo');
      assert.deepEqual(await run('window.fixture.sends.map(x=>[x.path,x.payload.content,x.payload.references])'),[['/projects/b/api/chat/send','unsent global draft',undefined]]);
      assert.equal(await run('window.ws.setupState.selected.projectId'),'b');
      assert.equal(await run('window.ws.setupState.resources.some(r=>r.key==='+JSON.stringify(dirtyKey)+' && !r.sessionId)'),true);
      await run('window.ws.setupState.projects=window.ws.setupState.projects.filter(p=>p.id==="b");undefined');
      await run('document.querySelector(".compose-trigger").click()');await wait(composing);
      await wait('document.querySelector(".compose-first .model-label").textContent==="fixture"');
      await fill('sole destination'); await key('Enter');
      await wait('window.fixture.sends.length===2');
      assert.equal(await run('window.fixture.sends[1].payload.config?.model'),undefined);
      assert.deepEqual(await run('window.fixture.sends.map(x=>[x.path,x.payload.content])'),[['/projects/b/api/chat/send','unsent global draft'],['/projects/b/api/chat/send','sole destination']]);

      // An explicit repository survives dismissal. If it disappears before the
      // send, retain the draft and never silently fall back to another target.
      await run('window.ws.setupState.projects.push({id:"a",name:"Project A",createdAt:"2026-01-01"})');
      await key('n',{metaKey:true});await wait(composing);
      await fill('send to Alpha');
      await run('window.ws.setupState.projects.push({id:"c",name:"Third"},{id:"d",name:"Fourth"})');
      // All projects are reachable in catalog order, not a three-card subset.
      await run('window.ws.setupState.projects.push(...Array.from({length:6},(_,i)=>({id:"p"+i,name:"Long project name "+i})))');
      await wait('document.querySelectorAll(".project-card").length===10');
      const stripLayout=()=>run(\`(()=>{
        const strip=document.querySelector('.compose-projects');
        const cards=Array.from(strip.querySelectorAll('.project-card'),el=>el.getBoundingClientRect());
        const widths=cards.map(c=>c.width);
        return [new Set(cards.map(c=>c.top)).size, Math.max(...widths)-Math.min(...widths), Math.min(...widths), strip.scrollWidth>strip.clientWidth];
      })()\`);
      const [rows,spread,minimum,overflow]=await stripLayout();
      // Flex distributes fractional pixels across the ten cards.
      assert.equal(rows,1);assert.ok(spread<0.1 && minimum>=80 && !overflow);
      await run('document.querySelector(".compose-projects").style.width="320px"');
      assert.deepEqual(await stripLayout(),[1,0,80,true]);
      await run('document.querySelector(".project-card").focus()');await key('ArrowRight');
      assert.equal(await run('document.activeElement.dataset.projectId'),'a');
      await key('End');
      assert.equal(await run('document.activeElement.dataset.projectId'),'p5');
      assert.ok(await run('document.querySelector(".compose-projects").scrollLeft>0'));
      await key('Home');assert.equal(await run('document.querySelector(".compose-projects").scrollLeft'),0);
      await run('document.querySelector(".compose-projects").style.removeProperty("width")');
      await key('n',{ctrlKey:true});await wait(composing);
      await key('Enter');await wait(choosing);await fill('Fourth');
      await wait('document.querySelectorAll(".compose-first [role=option]").length===1');
      await key('Escape');await wait(composing);
      // Loading, switching between short and long lists, and clearing must not recenter the draft.
      const draftBounds=()=>run(\`['.draft-heading','.compose-projects','.composer-box','.reference-composer'].map(selector=>{
        const {x,y,width,height}=document.querySelector('.compose-first '+selector).getBoundingClientRect();
        return [x,y,width,height];
      })\`);
      const initialBounds=await draftBounds();
      const cardA='.compose-projects [data-project-id="a"]';
      await run('window.fixture.holdFolder=true');await click(cardA);
      await wait('window.fixture.resumeFolder && document.querySelector(".compose-workspaces [role=status]")');
      assert.deepEqual(await draftBounds(),initialBounds);
      await run('window.fixture.resumeFolder();delete window.fixture.resumeFolder');
      await wait('document.querySelectorAll(".workspace-row").length===2');
      assert.deepEqual(await draftBounds(),initialBounds);
      await click('.project-card[data-project-id="d"]');await wait(composing);
      await wait('document.querySelectorAll(".workspace-row").length===24');
      assert.deepEqual(await draftBounds(),initialBounds);
      assert.ok(await run(\`(()=>{
        const list=document.querySelector('.compose-workspaces .workspace-list'),pane=list.closest('.compose-first');
        list.scrollTop=list.scrollHeight;
        return list.clientHeight>180 && list.scrollTop>0 && pane.scrollHeight===pane.clientHeight;
      })()\`));
      await click('.workspace-row[data-folder-id="repo-23"]');await wait(composing);
      assert.deepEqual(await draftBounds(),initialBounds);
      assert.equal(await run('document.querySelector(".project-card[aria-pressed=true]").dataset.projectId'),'d');
      assert.equal(await run('window.fixture.sends.length'),2);
      await click('.project-card[aria-pressed=true]');await wait('!document.querySelector(".compose-workspaces")');
      assert.deepEqual(await draftBounds(),initialBounds);
      const alpha='.workspace-row[data-folder-id="folder-1"]';
      await selectModel('other@demo');
      await click(cardA);await wait(composing);
      await wait('document.querySelector(".compose-workspaces .workspace-row")');
      assert.equal(await run('document.querySelector(".compose-workspaces").getBoundingClientRect().top>=document.querySelector(".compose-first .composer-box").getBoundingClientRect().bottom'),true);
      await key('Enter');await wait('document.querySelector(".compose-first .composer-error")?.textContent.includes("model is unavailable")');
      assert.equal(await run('window.fixture.sends.length'),2);
      await selectModel('alt@demo');
      await click(alpha);await wait(composing);
      await click('.compose-projects [data-project-id="b"]');await wait(composing);
      assert.equal(await run('!!document.querySelector(".workspace-row[aria-pressed=true]")'),false);
      await click(cardA);await wait('document.querySelector(".compose-workspaces .workspace-row")');
      await click(alpha);await wait(composing);
      await key('Escape');await wait(composing);
      assert.equal(await run('!!document.querySelector(".compose-first").closest("[data-editor-id]")'),true);
      // Navigating away during a slow folder recheck cancels the handoff;
      // even a late success must not pull the user back into a different tab.
      await run('window.fixture.holdFolder=true');await key('Enter');
      await wait('window.fixture.resumeFolder');
      await run('window.fixture.router.push({name:"settings"})');
      await wait('!document.querySelector(".compose-first").getClientRects().length');
      await run('window.fixture.resumeFolder()');
      await wait('!window.ws.setupState.composingSend');
      assert.equal(await run('window.fixture.router.currentRoute.value.name'),'settings');
      assert.deepEqual(await run('window.fixture.allocations'),[]);
      await key('n',{ctrlKey:true});await wait(composing);
      assert.equal(await run('document.activeElement.textContent'),'send to Alpha');
      assert.equal(await run('document.querySelector(".workspace-row[aria-pressed=true] .workspace-name").textContent.trim()'),'Alpha');
      await run('window.fixture.missingFolder=true');await key('Enter');
      await wait('document.querySelector(".compose-first [role=alert]")');
      assert.equal(await run('document.activeElement.textContent'),'send to Alpha');
      assert.deepEqual(await run('window.fixture.allocations'),[]);
      assert.equal(await run('window.fixture.sends.length'),2);
      await run('window.fixture.missingFolder=false');await key('Enter');
      await wait('window.fixture.sends.length===3');
      assert.equal(await run('window.fixture.sends[2].payload.config.model'),'alt@demo');
      assert.deepEqual(await run('window.fixture.allocations'),['/projects/a/api/folders/folder-1/sessions']);
      assert.deepEqual(await run('window.fixture.sends.slice(-1).map(x=>[x.path,x.payload.content,x.payload.chatId])'),[['/projects/a/api/chat/send','send to Alpha','chat-repo']]);
      await wait('!window.groups.side("@app:compose") && !document.querySelector(".compose-first")');
      // Closing a background composition must not activate Settings or steal the
      // current conversation. Reopening restores the still-unsent draft.
      await key('n',{ctrlKey:true});await wait(composing);
      await fill('keep on close');
      await run('window.ws.setupState.activateTopTab('+JSON.stringify(dirtyKey+':')+')');
      await wait('window.fixture.router.currentRoute.value.name==="chat" && window.ws.setupState.selected.key==='+JSON.stringify(dirtyKey));
      const backgroundClose = '.project-editor-tab-group[data-project-id="@app"] [aria-label="Close New conversation"]';
      await run('Array.from(document.querySelectorAll('+JSON.stringify(backgroundClose)+')).find(el=>el.getClientRects().length).click()');
      await wait('!window.groups.side("@app:compose")');
      assert.equal(await run('window.fixture.router.currentRoute.value.name'),'chat');
      await key('n',{ctrlKey:true});await wait(composing);
      assert.equal(await run('document.activeElement.textContent'),'keep on close');
      assert.equal(await run('window.fixture.sends.length'),3);
`))


test('Copilot import requires a destination and sends only a reviewed attachment with a fresh request', options, t => runDraftFixture(t, `
      await run('document.querySelector(".compose-trigger").click()');
      await wait('document.querySelector(".compose-first .model-label")?.textContent==="fixture"');
      await run('document.querySelector(".compose-first [aria-haspopup=dialog]").click()');
      await wait('document.querySelector("dialog[open] select")');
      assert.equal(await run('!!document.querySelector("dialog input")'),false);
      await run('{const dest=document.querySelector("dialog select");dest.value="a";dest.dispatchEvent(new Event("change"))}');
      await wait('document.querySelector("dialog fieldset input[type=file]:enabled")');
      await run('const pick=document.querySelector("dialog fieldset input[type=file]"), transfer=new DataTransfer();transfer.items.add(new File([[{type:"user.message",data:{content:"A sample question"}},{type:"tool.execution_start",data:{toolName:"demo",arguments:"never replay"}}].map(x=>JSON.stringify(x)).join(String.fromCharCode(10))],"events.jsonl"));pick.files=transfer.files;pick.dispatchEvent(new Event("change"))');
      await wait('document.querySelector("dialog > .primary, dialog > .row > .primary:enabled")');
      assert.deepEqual(await run('fixture.imports'),['/projects/a/api/session-imports/preview']);
      await run('document.querySelector("dialog > .primary, dialog > .row > .primary").click()');
      await wait('document.querySelectorAll("dialog .events .entry").length===2');
      await run('const q=document.querySelector("dialog input[type=search]");q.value="sample";q.dispatchEvent(new Event("input"))');
      await wait('document.querySelectorAll("dialog .events .entry").length===1');
      await run('document.querySelector("dialog input[type=checkbox]").click()');
      await run('document.querySelector("dialog > .primary, dialog > .row > .primary").click()');
      await wait('document.querySelector("dialog textarea")?.value.includes("sample")');
      await run('const summary=document.querySelector("dialog textarea");summary.value="Edited excerpt";summary.dispatchEvent(new Event("input"))');
      await run('document.querySelector("dialog > .primary, dialog > .row > .primary").click()');
      await wait('document.querySelector(".import-background")');
      assert.equal(await run('fixture.sends.length'),0);
      assert.equal(await run('document.querySelector(".compose-first .composer-send").disabled'),true);
      await run('const editor=document.querySelector(".compose-first .reference-composer");editor.textContent="Review this";editor.dispatchEvent(new Event("input",{bubbles:true}))');
      await run('document.querySelector(".compose-first .composer-send").click()');
      await wait('fixture.sends.length===1');
      const {upload,sends}=await run('({upload:fixture.upload,sends:fixture.sends})');
      assert.equal(upload.summary,'Edited excerpt');assert.deepEqual(upload.sourceLines,[1]);assert.equal(upload.projectId,'a');
      assert.equal(sends[0].path,'/projects/a/api/chat/send');
      assert.match(sends[0].payload.content,/Review this/);
      assert.doesNotMatch(JSON.stringify(sends),/Edited excerpt|never replay|sample question/);
`))

test('Copilot import directory keeps independent archives, reopens the mapped workspace and shows raw lines', options, t => runDraftFixture(t, `
  await run('document.querySelector(".compose-trigger").click()');
  await wait('document.querySelector(".compose-first .model-label")?.textContent==="fixture"');
  const openImports = async () => {
    await run('document.querySelector(".compose-first [aria-haspopup=dialog]").click()');
    await wait('document.querySelector("dialog[open] select")');
    await run('{const dest=document.querySelector("dialog select");dest.value="a";dest.dispatchEvent(new Event("change"))}');
    await wait('document.querySelector("dialog fieldset input[type=file]:enabled")');
  };
  await openImports();
  await run(\`(()=>{
    const input=document.querySelector('.batch input[type=file]'), transfer=new DataTransfer();
    const files=['a','b'].map(key=>Object.defineProperty(new File([JSON.stringify({type:'user.message',data:{content:'shared'}})+String.fromCharCode(10)+'broken'],'events.jsonl'), 'webkitRelativePath', {value:'session-state/'+key+'/events.jsonl'}));
    for(const key of ['a','b','missing']) files.push(Object.defineProperty(new File(['cwd: /synthetic/alpha'],'workspace.yaml'), 'webkitRelativePath', {value:'session-state/'+key+'/workspace.yaml'}));
    Object.defineProperty(input,'files',{value:files});input.dispatchEvent(new Event('change'));
  })()\`);
  await wait('document.querySelector(".batch .primary")');
  await run('document.querySelector(".batch .primary").click()');
  await wait('document.querySelector(".batch select")?.options.length===4');
  assert.equal(await run('document.querySelectorAll(".batch select").length'),1);
  assert.ok(await run('document.querySelector(".batch .primary").disabled'));
  await run('const f=document.querySelector(".batch select");f.value="folder-1";f.dispatchEvent(new Event("change"))');
  await run('document.querySelector(".batch .primary").click()');
  await wait('document.querySelectorAll("dialog fieldset .entry").length===2');
  assert.equal(await run('fixture.sends.length'),0);
  await run('document.querySelector("dialog header button").click()');
  await openImports();
  await wait('document.querySelectorAll("dialog fieldset .entry").length===2');
  await run('document.querySelector("dialog fieldset .name").click()');
  await wait('document.querySelector("dialog .events")');
  await run('[...document.querySelectorAll("dialog button")].find(b=>b.textContent==="Original JSONL").click()');
  await wait('document.querySelector(".source-reader textarea")?.value.includes("broken")');
  await run('[...document.querySelectorAll("dialog button")].find(b=>b.textContent==="Conversation view").click()');
  await run('document.querySelector("dialog .events input").click()');
  await run('document.querySelector("dialog > .primary, dialog > .row > .primary").click()');
  await wait('document.querySelector("dialog textarea")?.value.includes("shared")');
  await run('document.querySelector("dialog > .primary, dialog > .row > .primary").click()');
  await wait('document.querySelector(".import-background")?.textContent.includes("Alpha")');
  await run('const e=document.querySelector(".compose-first .reference-composer");e.textContent="Continue";e.dispatchEvent(new Event("input",{bubbles:true}))');
  await run('document.querySelector(".compose-first .composer-send").click()');
  await wait('fixture.sends.length===1');
  assert.deepEqual(await run('fixture.allocations'),['/projects/a/api/folders/folder-1/sessions']);
  assert.equal(await run('fixture.sends[0].payload.chatId'),'chat-repo');
`))

test('Copilot import preselects the actual Child and editable default path without reading until preview', options, t => runDraftFixture(t, `
  await run('document.querySelector(".compose-trigger").click()');
  await wait('document.querySelector(".compose-first .model-label")?.textContent==="fixture"');
  await run('document.querySelector(".compose-first [aria-haspopup=dialog]").click()');
  await wait('document.querySelector("dialog[open] select")');
  await run('const dest=document.querySelector("dialog select");dest.value="a";dest.dispatchEvent(new Event("change"))');
  await wait('document.querySelector(".source-device")?.value==="fixture-child"');
  assert.equal(await run('document.querySelector(".batch .fields input").value'),'~/.copilot/session-state');
  await run('const locationField=document.querySelector(".batch .fields input");locationField.value="~/backup";locationField.dispatchEvent(new Event("input"))');
  assert.equal(await run('locationField.value'),'~/backup');
  for (const device of ['fixture-main','fixture-child']) {
    await run('{const deviceField=document.querySelector(".source-device");deviceField.value='+JSON.stringify(device)+';deviceField.dispatchEvent(new Event("change"))}');
    assert.equal(await run('locationField.value'),'~/.copilot/session-state');
  }
  assert.equal(await run('fixture.imports'),undefined);
  await run('document.querySelector(".batch .primary").click()');
  await wait('document.querySelector(".batch .group select")?.options.length===4');
  assert.equal(await run('fixture.imports.length'),2);
  await run('const group=document.querySelector(".batch .group select");group.value="";group.dispatchEvent(new Event("change"))');
  await run('document.querySelector(".batch .primary").click()');
  await wait('document.querySelector("dialog fieldset .entry")?.textContent.includes("Auto import")');
  await run('document.querySelector("dialog fieldset .name").click()');
  await wait('document.querySelectorAll("dialog .events .entry").length===20');
  assert.ok(await run('document.querySelector("dialog").innerText.includes("Partial history")'));
  await run('document.querySelector("dialog .events input").click()');
  await run('[...document.querySelectorAll("dialog button")].find(b=>b.textContent==="Next").click()');
  await wait('document.querySelectorAll("dialog .events .entry").length===4');
  await run('const search=document.querySelector("dialog input[type=search]");search.value="import 23";search.dispatchEvent(new Event("input"))');
  await wait('document.querySelectorAll("dialog .events .entry").length===1 && document.querySelector("dialog .events").textContent.includes("import 23")');
  await run('document.querySelector("dialog .events input").click()');
  await run('document.querySelector("dialog > .row > .primary").click()');
  await wait('document.querySelector("dialog textarea")?.value.includes("Auto import 23")');
  assert.ok(await run('document.querySelector("dialog textarea").value.includes("Auto import 0")'));
  assert.equal(await run('fixture.sends.length'),0);
`, true))
