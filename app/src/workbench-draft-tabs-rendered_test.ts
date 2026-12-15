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

test('Option A draft lifecycle: single reusable empty draft per Project, sidebar replacement, close disposal, and isolated composer text', {
  timeout: 120_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'Electron requires a display server.' : false,
}, async t => {
  const directory = resolve(root, '.test-artifacts', `draft-tabs-${randomUUID()}`)
  await mkdir(directory, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }))
  const projects = [{ id: 'a', name: 'Project A', createdAt: '2026-01-01' }]
  const folders = [
    { id: 'folder-1', name: 'Alpha', path: '/synthetic/alpha', createdAt: '2026-01-01', projectId: 'a' },
    { id: 'folder-2', name: 'Beta', path: '/synthetic/beta', createdAt: '2026-01-01', projectId: 'a' },
  ]
  const sessions = [
    { sessionId: 'web:chat-existing', title: 'Existing chat', mode: 'session', lastActivityAt: '2026-01-20T00:00:00Z' },
    ...Array.from({ length: 11 }, (_, i) => ({ sessionId: `web:chat-recent-${i}`, title: `Recent ${i}`, mode: 'session',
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
          window.fixture={router,sends:[],allocations:[],missingFolder:false};
          const request=window.fetch.bind(window);
          window.fetch=async(url,init)=>{
            const path=new URL(url, location.href).pathname;
            if(path==='/projects/a/api/folders' && window.fixture.holdFolder) {
              window.fixture.holdFolder=false;
              await new Promise(resolve=>{window.fixture.resumeFolder=resolve});
            }
            if(path==='/projects/a/api/folders' && window.fixture.missingFolder) return Response.json({folders:[]});
            if(path.endsWith('/folders/folder-1/sessions')) {
              window.fixture.allocations.push(path);
              return Response.json({sessionId:'web:chat-repo',chatId:'chat-repo'});
            }
            if(path.endsWith('/api/chat/send')) {
              const payload=JSON.parse(init.body);window.fixture.sends.push({path,payload});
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
          if (path === '/api/projects') return json({ projects })
          if (/\/status$/.test(path)) return json({ state: 'ready' })
          if (path.endsWith('/api/folders')) return json({ folders })
          if (path.endsWith('/api/sessions/summary')) return json({ sessions, nodes: [] })
          if (path.endsWith('/api/sessions/stages')) return json({ activity: {} })
          if (path.endsWith('/api/config')) return json({ agent: { model: 'fixture', workspace: '/synthetic/home', temperature: 0.5 } })
          if (path.endsWith('/api/models')) return json({ models: ['fixture'], providers: [] })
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
      await run('document.querySelector(".project-toggle").click()');await wait('!('+overflowing+')');
      assert.deepEqual(await geometry(),expanded);
      await run('document.querySelector(".project-toggle").click()');await wait(overflowing);
      assert.deepEqual(await geometry(),expanded);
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
      const actionMetrics=selector=>run('(()=>{const el=document.querySelector('+JSON.stringify(selector)+');const css=getComputedStyle(el);return [el.getBoundingClientRect().height,css.fontSize,css.fontWeight,el.querySelector(".tree-icon span").className]})()');
      const globalRow=await actionMetrics('.compose-trigger');
      assert.equal(globalRow[0],48);
      assert.deepEqual(globalRow,await actionMetrics('[data-project-id="a"] .chat-new'));
      await run('window.ws.setupState.projects.push({id:"b",name:"Second",createdAt:"2026-01-02"})');
      await key('n',{ctrlKey:true});await wait(composing);
      assert.equal(await run('!!document.querySelector("dialog[open], .compose-first textarea")'),false);
      assert.equal(await run('window.groups.active("@app").id'),'@app:compose');
      const tabCount = await run('window.ws.setupState.resources.length');
      await key('n',{ctrlKey:true});await wait(composing);
      assert.equal(await run('document.querySelectorAll(".compose-first").length'),1);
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
      assert.deepEqual(await run('window.fixture.sends.map(x=>[x.path,x.payload.content,x.payload.references])'),[['/projects/b/api/chat/send','unsent global draft',undefined]]);
      assert.equal(await run('window.ws.setupState.selected.projectId'),'b');
      assert.equal(await run('window.ws.setupState.resources.some(r=>r.key==='+JSON.stringify(dirtyKey)+' && !r.sessionId)'),true);
      await run('window.ws.setupState.projects=window.ws.setupState.projects.filter(p=>p.id==="b");undefined');
      await run('document.querySelector(".compose-trigger").click()');await wait(composing);
      await fill('sole destination'); await key('Enter');
      await wait('window.fixture.sends.length===2');
      assert.deepEqual(await run('window.fixture.sends.map(x=>[x.path,x.payload.content])'),[['/projects/b/api/chat/send','unsent global draft'],['/projects/b/api/chat/send','sole destination']]);

      // An explicit repository survives dismissal. If it disappears before the
      // send, retain the draft and never silently fall back to another target.
      await run('window.ws.setupState.projects.push({id:"a",name:"Project A",createdAt:"2026-01-01"})');
      await key('n',{metaKey:true});await wait(composing);
      await fill('send to Alpha');
      await run('document.querySelector(".compose-first .project").click()');await wait(choosing);
      await fill('Project A');await wait('document.querySelectorAll(".compose-first [role=option]").length===1');
      await key('Enter');await wait(composing);
      await run('document.querySelector(".compose-first .repo").click()');
      await wait('document.querySelector(".compose-first .options button")');
      await run('document.querySelector(".compose-first .options button").click()');await wait(composing);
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
      assert.equal(await run('document.querySelector(".compose-first .repo").textContent.trim()'),'Alpha');
      await run('window.fixture.missingFolder=true');await key('Enter');
      await wait('document.querySelector(".compose-first [role=alert]")');
      assert.equal(await run('document.activeElement.textContent'),'send to Alpha');
      assert.deepEqual(await run('window.fixture.allocations'),[]);
      assert.equal(await run('window.fixture.sends.length'),2);
      await run('window.fixture.missingFolder=false');await key('Enter');
      await wait('window.fixture.sends.length===3');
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
})
