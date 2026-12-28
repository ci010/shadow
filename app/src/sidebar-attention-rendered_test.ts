import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'

const root = fileURLToPath(new URL('../..', import.meta.url))
const desktop = createRequire(new URL('../../desktop/package.json', import.meta.url))
test('attention navigation, scoped edits and cold start in a real renderer', {
  timeout: 90_000, skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY,
}, async t => {
  const base = resolve(root, '.test-artifacts')
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(resolve(base, 'attention-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
  const workRequests: string[] = []
  const chatTime = Date.now() - 2000
  const runs = ['older', 'newer'].map((runId, index) => {
    const at = new Date(chatTime + (index ? 1000 : -1000)).toISOString()
    return { projectId: 'a', sessionId: `cron:${runId}`, mode: 'task', executionStatus: 'completed', title: 'Run title', automation: {
      jobId: 'daily', name: 'Daily report', runId, contextMode: 'fresh', startedAt: at, attentionAt: at,
      config: { source: 'cron', schedule: 'daily' },
    } }
  })
  const server = await createServer({ configFile: false, envDir: false, root: resolve(root, 'app'), logLevel: 'error',
    cacheDir: resolve(dir, 'cache'), optimizeDeps: { noDiscovery: true, include: ['vue'] },
    server: { host: '127.0.0.1', port: 0, hmr: false },
    plugins: [vue(), UnoCSS({ configFile: resolve(root, 'app/unocss.config.ts') }), {
      name: 'attention-fixture', resolveId: id => id === '/fixture.ts' ? '\0fixture' : undefined,
      load(id) {
        if (id !== '\0fixture') return
        return `import {createResourceApp} from '/src/stores/app.ts'; import {h, ref} from 'vue';
          import {attentionSubmission,attentionHistory} from '/src/attention-feedback.ts';
          import { i18n } from '/src/i18n.ts';
          window.setLanguage=lang=>{i18n.global.locale.value=lang};
          const current=ref('web:chat-legacy');
          window.move=id=>{current.value=id};
          window.send=()=>{
            const args=[location.origin,'a',current.value];
            attentionSubmission(...args)?.('req');attentionHistory(...args,[{role:'user',requestId:'req'}]);
          };
          import {liveTransportKey} from '/src/stores/live.ts'; import Sidebar from '/src/components/AttentionSidebar.vue';
          import '/src/styles.css'; import 'virtual:uno.css';
          import {unreadAutomationResult} from '/src/reply-reads.ts';
          window.readRun=index=>{
            const {key,time}=unreadAutomationResult(${JSON.stringify(runs)}[index]);
            localStorage.setItem(key,JSON.stringify([time]));
            window.dispatchEvent(new StorageEvent('storage',{key}));
          };
          import ProjectChats from '/src/components/FoldersSidebar.vue';
          import { ChatPinsKey } from '/src/sidebar-attention.ts';
          const attention=ref(null);
          const app=createResourceApp({render:()=>[h(Sidebar,{ref:attention,apiBase:location.origin,selectedProjectId:'a',selectedSessionId:current.value,
            projects:[{id:'a',name:'Alpha'},{id:'b',name:'Beta'}],onSelect:(...values)=>window.selected=values}),
            h('div',{class:'project-fixture'},[h(ProjectChats,{grouped:true,projectId:'a',projectName:'Alpha',apiBase:location.origin+'/projects/a/',
              activeSessionId:'',collapsed:new Set(),stages:{},sessionsLoading:false,sessionsError:'',
              sessions:['archive','extra','legacy','agent'].map(id=>({sessionId:'web:chat-'+id,projectId:'a',depth:0,label:id,title:id,isDirectChat:true})),
              onDelete:id=>window.deleted=id,onSelect:id=>window.opened=id})])]});
          import {createRouter,createMemoryHistory} from 'vue-router';
          const router=createRouter({history:createMemoryHistory(),routes:['project-workflows','project-board'].map(name=>({
            name,path:'/:projectId/'+name,component:{render:()=>null}}))});
          await router.push('/a/project-board');
          app.use(router).provide(ChatPinsKey,attention);
          app.provide(liveTransportKey,{client:()=>({subscribe:()=>({close(){},ready:async()=>{}})})});app.mount('#app');`
      },
      configureServer(server) { server.middlewares.use((req, res, next) => {
        const path = new URL(req.url!, 'http://fixture').pathname
        if (path === '/') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><div id="app" style="width:220px"></div><script type="module" src="/fixture.ts"></script>'); return }
        if (path.includes('/api/work/')) workRequests.push(path)
        if (!path.startsWith('/projects/')) return next()
        const a = path.startsWith('/projects/a/')
        const at = new Date(chatTime).toISOString()
        res.setHeader('Content-Type', 'application/json')
        if (path.endsWith('/folders')) res.end(JSON.stringify({ folders: [{ id: 'code', name: a ? 'shadow' : 'fixture', path: '/fixture', createdAt: at }] }))
        else if (path.endsWith('/sessions/summary')) res.end(JSON.stringify({ sessions: [
          ...(a ? runs : []),
          { sessionId: 'web:chat-one', title: a ? 'Design study' : 'Resume test', finalReplyTimes: a ? [at] : [], lastUserMessageAt: a ? '2025-01-01' : at, lastActivityAt: at, folderId: 'code', completed: a },
          { sessionId: 'task:child', mode: 'task', parentSessionId: 'web:chat-extra', executionStatus: 'running' },
          { sessionId: 'web:chat-two', title: 'Blocked' },
          { sessionId: 'web:chat-legacy', title: 'Old chat' },
          { sessionId: 'web:chat-archive', title: 'Older ' + (a ? 'A' : 'B'), lastUserMessageAt:'2025-01-01' },
          { sessionId: 'web:chat-agent', title: 'Agent only', createdBySessionId:'web:chat-one' },
          { sessionId: 'web:chat-extra', title: 'More ' + (a ? 'A' : 'B'), lastUserMessageAt: at },
        ] }))
        else if (path.endsWith('/sessions/stages')) res.end(JSON.stringify({ activity: { 'web:chat-two': { stage: 'waiting', waitingForCall: !a } } }))
        else { res.statusCode = 404; res.end('{}') }
      }) },
    }] })
  await server.listen()
  t.after(() => server.close())
  await writeFile(resolve(dir, 'main.cjs'), `const {app,BrowserWindow}=require('electron'), assert=require('node:assert/strict');
    app.setPath('userData',require('node:path').join(process.cwd(),'profile'));
    app.whenReady().then(async()=>{
      const win=new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false}});
      const run=s=>win.webContents.executeJavaScript(s);
      const wait=async s=>{for(let i=0;i<250;i++){if(await run('Boolean('+s+')'))return;await new Promise(r=>setTimeout(r,50))}throw Error(s+' '+await run('document.body.innerText'))};
      const click=async s=>{const q='document.querySelector('+JSON.stringify(s)+')';await wait(q);await run(q+'.click()')};
      await win.loadURL(${JSON.stringify(server.resolvedUrls!.local[0])});
      await wait('document.querySelectorAll(".recent .tree-select").length===5 && document.body.textContent.includes("Blocked")');
      const shortcut='.recent .automation-shortcut';
      await wait('document.querySelector(".recent .automation-shortcut .reply-count")?.textContent==="2"');
      assert.equal(await run('document.querySelectorAll(".automation-shortcut").length'),1);
      assert.equal(await run('document.querySelector(".recent .tree-primary").textContent'),'Daily report');
      assert.ok(await run('document.querySelector(".automation-shortcut .tree-subtitle").textContent.includes("Automation")'));
      assert.equal(await run('document.querySelector(".automation-shortcut .tree-actions")'),null);
      await click(shortcut+' .tree-select');assert.deepEqual(await run('window.selected'),['a','cron:newer','daily']);
      await run('window.readRun(1)');
      await wait('document.querySelector(".automation-shortcut .reply-count")?.textContent==="1"');
      assert.equal(await run('document.querySelector(".recent .tree-primary").textContent'),'Design study');
      await click(shortcut+' .tree-select');assert.deepEqual(await run('window.selected'),['a','cron:older','daily']);
      await run('window.readRun(0)');
      await wait('!document.querySelector(".automation-shortcut")');
      assert.equal(await run('document.body.textContent.includes("Improve design")'),false);
      await wait('document.querySelector(".recent")?.textContent.includes("shadow") && document.querySelector(".recent")?.textContent.includes("fixture")');
      const details=selector=>run('Array.from(document.querySelectorAll('+JSON.stringify(selector+' .session-list-row')+'),row=>[".session-item-title",".session-project-label",".session-folder-chip","time"].map(s=>row.querySelector(s)?.textContent))');
      const rows=await details('.recent');
      assert.equal(rows[0][0],'Design study','unread chat leads even after the seven-day window');
      assert.deepEqual(rows.find(r=>r[0]==='Design study').slice(1,3),['Alpha','shadow']);
      assert.deepEqual(rows.find(r=>r[0]==='Resume test').slice(1,3),['Beta','fixture']);
      assert.ok(rows.find(r=>r[0]==='Design study')[3]);
      assert.equal(await run('document.querySelector(".recent .reply-count")?.textContent'),'1');
      assert.ok(await run('document.querySelector(".recent .reply-count").closest(".session-list-row").querySelector(".tree-select").ariaLabel.includes("Unread replies: 1")'));
      assert.equal(await run('document.querySelectorAll(".recent .session-list-row .tree-icon .session-activity").length'),5);
      assert.equal(await run('document.querySelectorAll(".recent .session-working-wave").length'),2);
      assert.equal(await run('document.querySelectorAll(".attention .needs-reply .i-lucide-message-circle-question").length'),1);
      assert.equal(await run('document.querySelector(".attention .session-delete")'),null);
      const recent=()=>run('[...document.querySelectorAll(".recent .tree-primary")].map(e=>e.textContent)');
      const original=await recent();assert.deepEqual(original.slice().sort(),['Design study','More A','More B','Old chat','Resume test']);
      await wait('document.querySelector(".project-fixture .edit")');
      assert.equal(await run('document.querySelectorAll(".project-fixture .edit").length'),3,'agent-only chat excluded');
      await run('document.querySelector(".project-fixture .edit").focus()');
      assert.equal(await run('getComputedStyle(document.activeElement).opacity'),'1');
      const hoverChat=async (selector,title)=>{
        await run('document.querySelector('+JSON.stringify(selector)+').closest(".hover-info-anchor").dispatchEvent(new PointerEvent("pointerenter",{pointerType:"mouse"}))');
        await wait('document.querySelector(".session-info-title")?.textContent==='+JSON.stringify(title));
      };
      await hoverChat('.project-fixture .tree-select[aria-label="agent"]','agent');
      assert.equal(await run('document.querySelector(".session-info-pin")'),null);
      const actionIcons=()=>run('[...document.querySelectorAll(".session-info-actions button")].map(b=>{const icon=b.querySelector("span[aria-hidden=true]");return icon?.offsetWidth===14&&getComputedStyle(icon).maskImage!=="none"?icon.className:null})');
      await hoverChat('.project-fixture .tree-select[aria-label="archive"]','archive');
      assert.deepEqual(await run('[...document.querySelectorAll(".session-info-actions button")].map(b=>b.textContent)'),['Open conversation','Pin','Delete conversation']);
      assert.deepEqual(await actionIcons(),['i-lucide-message-square-text','i-lucide-pin','i-lucide-trash-2']);
      for(const lang of ['zh-CN','en']) {
        await run('window.setLanguage('+JSON.stringify(lang)+')');
        await wait('document.querySelector(".session-info-pin")?.textContent==='+JSON.stringify(lang==='en'?'Pin':'固定'));
        assert.ok(await run('document.querySelector(".session-info-actions").scrollWidth<=document.querySelector(".session-info-actions").clientWidth'));
      }
      await click('.session-info-pin');
      await wait('document.querySelector(".project-fixture [aria-pressed=true]")');
      await hoverChat('.pins .tree-select','Alpha · Older A');
      assert.deepEqual(await run('[...document.querySelectorAll(".session-info-actions button")].map(b=>b.textContent)'),['Open conversation','Unpin']);
      assert.deepEqual(await actionIcons(),['i-lucide-message-square-text','i-lucide-pin-off']);
      await click('.session-info-pin');
      await wait('!document.querySelector(".pins")');
      assert.deepEqual(await run('window.selected'),['a','cron:older','daily']);
      await click('.project-fixture [aria-label="Pin chat: archive"]');
      await wait('document.querySelector(".pins")?.textContent.includes("Older A")');
      assert.equal(await run('document.querySelector(".pins").textContent.includes("Older B")'),false);
      assert.equal(await run('!!window.opened || !!window.deleted'),false);
      assert.equal(await run('document.querySelectorAll(".project-fixture .session-delete").length'),4);
      await click('.project-fixture [aria-label="Unpin chat: archive"]');
      await wait('!document.querySelector(".pins")');
      await click('.project-fixture [aria-label="Pin chat: extra"]');
      await wait('!document.querySelector(".recent").textContent.includes("More A")');
      await click('.project-fixture [aria-label="Unpin chat: extra"]');
      assert.deepEqual(await recent(),original);
      await click('.recent [aria-label="Beta · Resume test"]');assert.deepEqual(await run('window.selected'),['b','web:chat-one']);
      const feedback=()=>run('Object.keys(localStorage).filter(k=>k.startsWith("shadow:attention-feedback:")&&!k.endsWith(":opt-in")).map(k=>({...JSON.parse(localStorage[k]),enabled:localStorage[k+":opt-in"]==="yes"}))');
      assert.deepEqual(await feedback(),[]);
      assert.equal(await run('document.querySelector(".rating, .suggestions")'),null);
      await click('.feedback-toggle');
      assert.equal(await run('document.querySelector(".attention").scrollWidth<=220'),true);
      assert.equal(await run('document.querySelectorAll(".recent .rating").length'),2,'no appended current chat or other Project');
      await click('.recent .rating [aria-label="Helpful shortcut"]');
      await wait('document.querySelector(".recent .rating [aria-pressed=true]")');
      assert.equal((await feedback())[0].enabled,false);
      assert.equal(Object.values((await feedback())[0].days)[0].recent.up,1);
      assert.equal(await run('document.querySelector(".recent .rating [aria-pressed=true] span").offsetWidth'),15);
      await click('.recent .rating [aria-label="Unhelpful shortcut"]');
      await wait('document.querySelector(".recent .rating [aria-pressed=true] .i-lucide-thumbs-down")');
      assert.equal(Object.values((await feedback())[0].days)[0].recent.up,0);
      assert.equal(Object.values((await feedback())[0].days)[0].recent.down,1);
      await click('.feedback input[type=checkbox]');
      await wait('document.querySelector(".feedback").textContent.match(/Shown [1-9]/)');
      assert.equal((await feedback())[0].enabled,true);
      await click('.feedback-toggle');
      await click('.recent .tree-select[aria-label^="Alpha · More A"]');
      await run('window.move("web:chat-extra")');
      assert.equal(await run('document.querySelector(".recent .rating")'),null,'navigation does not ask for a rating');
      await click('.recent .tree-select[aria-label^="Alpha · More A"]');
      await run('window.send();window.send()');
      await click('.feedback-toggle');
      await wait('document.querySelector(".feedback").textContent.includes("Opened 1 · Continued 1")');
      await run('window.move("web:chat-legacy")');
      await click('.feedback .controls button:nth-child(2)');await click('.feedback .controls button:nth-child(2)');
      await wait('document.querySelector(".feedback").textContent.includes("Feedback cleared")');
      assert.deepEqual(await feedback(),[]);
      await click('.feedback-toggle');
      const storage='"shadow:attention:v1:"+location.origin';
      const group=[JSON.stringify(['a','ux']),{pinned:true,saved:{name:'Improve design',ids:['web:chat-one','web:chat-removed']}}];
      await run('localStorage.setItem('+storage+','+JSON.stringify(JSON.stringify([group]))+')');
      await win.loadURL(${JSON.stringify(server.resolvedUrls!.local[0])});
      await wait('document.querySelector(".pins")?.textContent.includes("Improve design") && document.querySelectorAll(".recent .tree-select").length===5');
      await click('.pins .edit');await click('form button:nth-child(3)');
      await click('.pins h2 button');await click('[aria-label^=Restore]');
      await click('.pins .edit');await run('const input=document.querySelector("form input");input.value="Better UX";input.dispatchEvent(new Event("input"))');
      await click('form button[type=submit]');
      await wait('document.querySelector(".pins")?.textContent.includes("Better UX")');
      assert.deepEqual(await recent(),original,'grouping must not take away recent shortcuts');
      assert.equal(await run('document.querySelectorAll(".pins h2 .i-lucide-pin, .recent h2 .i-lucide-history").length'),2);
      assert.equal(await run('document.querySelectorAll(".recent .session-project-label .project-mark[aria-hidden=true]").length'),original.length);
      await click('[aria-label="Pin chat: Old chat"]');await click('[aria-label="Pin chat: Resume test"]');
      await win.loadURL(${JSON.stringify(server.resolvedUrls!.local[0])});
      await wait('document.querySelectorAll(".pins .tree-select").length===3');
      assert.equal(await run('document.querySelector(".suggestion-toggle")===null'),true);
      await click('.pins [aria-label="Alpha · Old chat"]');assert.deepEqual(await run('window.selected'),['a','web:chat-legacy']);
      await click('.pins [aria-label="Alpha · Better UX"]');await wait('document.querySelector(".pins").textContent.includes("Design study")');
      assert.equal(await run('document.querySelector(".attention").scrollWidth<=220'),true);
      assert.equal(await run('document.querySelectorAll(".pins .session-list-row").length'),3);
      assert.equal(await run('!!document.querySelector(".pins .session-list-row .i-lucide-circle-check")'),true);
      assert.equal(await run('!!document.querySelector(".pins .session-delete")'),false);
      assert.deepEqual((await details('.pins')).find(r=>r[0]==='Design study').slice(1,3),['Alpha','shadow']);
      await click('.project-fixture [aria-label="Unpin chat: legacy"]');
      await wait('!document.querySelector(".pins").textContent.includes("Old chat")');
      await click('.pins .edit');await click('form button:nth-child(2)');
      await wait('!document.querySelector(".pins").textContent.includes("Better UX")');
      assert.ok(await run('document.querySelector(".pins").textContent.includes("Resume test")'));
      await click('.project-fixture [aria-label="Delete conversation archive"]');
      assert.equal(await run('window.deleted'),'web:chat-archive');
      console.log('ATTENTION_OK');app.exit(0);
    }).catch(e=>{console.error(e);app.exit(1)});`)
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(desktop('electron') as string, [resolve(dir, 'main.cjs')], { cwd: dir, env })
  let log = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { log += data })
  t.after(() => { if (child.exitCode === null) child.kill() })
  const [code] = await once(child, 'close')
  assert.equal(code, 0, log); assert.match(log, /ATTENTION_OK/)
  assert.deepEqual(workRequests, [], 'sidebar never reads the Work board or attention endpoint')
})
