import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'
const root = fileURLToPath(new URL('../..', import.meta.url))
const desktopRequire = createRequire(new URL('../../desktop/package.json', import.meta.url))
test('isolated project tools keep read receipts explicit and completed history accessible', { timeout: 90000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'Electron requires a display.' : false,
}, async t => {
  const directory = resolve(root, '.test-artifacts', `work-completions-${randomUUID()}`)
  await mkdir(directory, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }))
  const server = await createServer({ configFile: false, root: resolve(root, 'app'), logLevel: 'error', cacheDir: resolve(directory, 'vite-cache'),
    optimizeDeps: { noDiscovery: true, include: ['vue', 'vue-router', 'vue-i18n', 'zod', 'dompurify'] },
    plugins: [{ name: 'isolate-unrelated-panels', enforce: 'pre', transform(source, id) {
      if (!id.replaceAll('\\', '/').endsWith('/components/ProjectWorkbench.vue')) return
      return source.replace(/import (QuickActions|ProjectGitHub|ProjectMicroApps|ProjectUsage) from '[^']+'/g, 'const $1 = { render: () => null }')
    } }, vue(), UnoCSS({ configFile: resolve(root, 'app/unocss.config.ts') }), {
      name: 'completion-fixture', resolveId: id => id === '/completion-entry.ts' ? '\0completion-entry' : undefined,
      load: id => id !== '\0completion-entry' ? undefined : `
        import '/src/styles.css'; import 'uno.css';
        import {createResourceApp as createApp} from '/src/stores/app.ts'; import {useProjectResourceStore} from '/src/stores/project.ts'; import {h, reactive} from 'vue'; import {createRouter,createMemoryHistory} from 'vue-router';
        import ProjectWorkbench from '/src/components/ProjectWorkbench.vue'; import {i18n} from '/src/i18n.ts';
        const record={key:'work:e3359114-1432-5d52-97f5-be58a6456acd', revision:1,sequence:2,
          definition:'Finished outcome',origin:'human',changedBy:'human',changedAt:'2026-01-01T00:00:00Z',
          title: 'Finished outcome', manager:null,assignee:null,assignmentRevision:1,status:'done',dependencies:[],summary:'Actual measured result',artifacts:[],authority:{manager:null,executor:null,active:false},history:[]};
        const item={key:record.key,title:'Finished outcome',revision:1,sequence:2,status:'done',parentKey:null,dependencies:[],blockedReason:null,manager:null,assignee:null,changedAt:record.changedAt,kind:record.kind,summary:record.summary,artifacts:record.artifacts,basis:record.basis};
        const state=reactive({value:{items:[item,{...item,key:'work:b5efcced-8e25-5449-924c-06d716158f13',title:'Current work',status:'in_progress',summary:''}],sessions:[],requests:[],effects:[]},revision:1,loading:false});
        const completions=[{key:item.key,completionId:'first',sequence:2,completedAt:'2026-01-02T00:00:00Z',unread:true}];
        window.writes=[]; window.state=state; window.record=record; window.completions=completions;
        window.setLocale=value=>{i18n.global.locale.value=value};
        window.requestPaths=[];
        window.fetch=async(url,options)=>{
          window.requestPaths.push(String(url));
          if(String(url).endsWith('/api/work/completions')) {
            if(options?.method==='POST'){if(window.failReads)return new Response('{}',{status:500});const body=JSON.parse(options.body);window.writes.push(body);for(const ref of body.items){const item=completions.find(item=>item.key===ref.key&&item.completionId===ref.completionId);if(item)item.unread=false;}}
            return new Response(JSON.stringify({items:completions}));
          }
          return new Response(JSON.stringify({records:[record],effects:[]}));
        };
        const router=createRouter({history:createMemoryHistory(),routes:[{path:'/projects/:projectId/dashboard',name:'project-dashboard',component:{render:()=>null}},{path:'/projects/:projectId/board',name:'project-board',component:{render:()=>null}}]});
        await router.push('/projects/test/board');await router.isReady();
        window.fixture=reactive({visible:true});window.router=router;
        const app=createApp({render:()=>h(ProjectWorkbench,{apiBase:location.origin,projectId:'test',visible:window.fixture.visible,onCompose:text=>window.draft=text})});
        app.use(router);useProjectResourceStore(app.config.globalProperties.$pinia).owner.acquireProject=()=>({work:{state,refresh:async()=>{}},release(){}});
        app.provide(Symbol.for('shadow.live-client-pool'),{client:()=>({subscribe:()=>({ready:async()=>{},close(){}})})});app.mount('#app');`,
      configureServer(server) { server.middlewares.use((request,response,next)=>{
        if(request.url!=='/__completions')return next();response.setHeader('Content-Type','text/html');response.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="app" style="height:100vh;display:flex"></div><script type="module" src="/completion-entry.ts"></script></body></html>')
      }) },
    }], server: { host: '127.0.0.1', port: 0, watch: null, hmr: false } })
  t.after(()=>server.close());await server.listen()
  const main=resolve(directory,'main.cjs')
  await writeFile(main, `
    const {app,BrowserWindow}=require('electron');const assert=require('node:assert/strict');
    app.setPath('userData',${JSON.stringify(directory)});
    app.whenReady().then(async()=>{try{
      const win=new BrowserWindow({show:false,width:1250,height:950,webPreferences:{contextIsolation:true,nodeIntegration:false,offscreen:true,backgroundThrottling:false}});
      await win.loadURL(${JSON.stringify(new URL('__completions',server.resolvedUrls!.local[0]).href)});
      const run=fn=>win.webContents.executeJavaScript('('+fn.toString()+')()');
      const capture=async name=>{if(!process.env.WORK_COMPLETION_SCREENSHOTS)return;await new Promise(r=>setTimeout(r,200));const fs=require('node:fs/promises');await fs.mkdir(process.env.WORK_COMPLETION_SCREENSHOTS,{recursive:true});await fs.writeFile(require('node:path').join(process.env.WORK_COMPLETION_SCREENSHOTS,name+'.png'),(await win.webContents.capturePage()).toPNG(),{flag:'wx'});};
      const wait=async fn=>{for(let i=0;i<200;i++){if(await run(fn))return;await new Promise(r=>setTimeout(r,50));}throw new Error('Timed out: '+fn.toString()+' BODY '+await run(()=>document.body.innerText.slice(0,2000)));};
      await wait(()=>!!document.querySelector('.completion-entry'));
      assert.deepEqual(await run(()=>window.writes),[]);
      await wait(()=>document.querySelector('.follow-up-notes')?.textContent.includes('Finished outcome'));
      assert.equal(await run(()=>document.querySelector('.note-row span:last-child').textContent),'Done');
      assert.deepEqual(await run(()=>window.writes),[],'Listing notes is not reading their details');
      await run(()=>document.querySelector('.work-filters button').click());
      await wait(()=>window.draft?.includes('organize a new work item'));
      await run(()=>{
        window.originalItems=window.state.value.items;
        const base=window.originalItems[0];
        window.state.value.items=Array.from({length:3000},(_,i)=>({...base,key:'work:44444444-4444-4444-8444-'+String(i).padStart(12,'0'),title:'Note '+i}));
      });
      await wait(()=>document.querySelectorAll('.note-row').length===30);
      await run(()=>document.querySelector('.follow-up-notes > button:last-child').click());
      await wait(()=>document.querySelectorAll('.note-row').length===60);
      assert.equal(await run(()=>document.activeElement===document.querySelectorAll('.note-row')[30]),true);
      await run(()=>{const input=document.querySelector('.work-search input');input.value='note 2999';input.dispatchEvent(new Event('input',{bubbles:true}));});
      await wait(()=>document.querySelectorAll('.note-row').length===1);
      assert.equal(await run(()=>document.querySelector('.note-row span').textContent),'Note 2999');
      await run(()=>document.querySelector('.note-row').click());
      await wait(()=>window.requestPaths.some(path=>path.endsWith('/api/work/work%3A44444444-4444-4444-8444-000000002999')));
      assert.equal(await run(()=>window.router.currentRoute.value.query.work), 'work:44444444-4444-4444-8444-000000002999');
      assert.deepEqual(await run(()=>window.writes),[],'Unrelated detail must not acknowledge the original completion');
      await run(()=>document.querySelector('.discuss-work').click());
      await wait(()=>window.draft?.includes('000000002999'));
      await run(()=>document.querySelector('[aria-label="Close coordination panel"]').click());
      await run(()=>{const input=document.querySelector('.work-search input');input.value='';input.dispatchEvent(new Event('input',{bubbles:true}));});
      await wait(()=>document.querySelectorAll('.note-row').length===30);
      for(const width of [1250,390]){
        win.setSize(width,950);
        for(const dark of [false,true]){
          await win.webContents.executeJavaScript('document.documentElement.classList.toggle("dark",'+dark+')');
          await new Promise(r=>setTimeout(r,200));
          assert.equal(await run(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth),true);
          assert.equal(await run(()=>{const main=document.querySelector('.workbench-main');return main.clientHeight>100&&main.scrollHeight>main.clientHeight&&main.scrollWidth<=main.clientWidth}),true);
          assert.notEqual(await run(()=>getComputedStyle(document.querySelector('.work-search input')).backgroundColor),'rgba(0, 0, 0, 0)');
          await capture('project-tools-'+width+'-'+(dark?'dark':'light'));
        }
      }
      win.setSize(1250,950);
      await run(()=>{document.documentElement.classList.remove('dark');window.state.value.items=window.originalItems;});
      await wait(()=>document.querySelector('.follow-up-notes').textContent.includes('Finished outcome'));
      await run(()=>document.querySelector('.completion-entry').click());
      await wait(()=>!!document.querySelector('.completion-history article'));
      assert.match(await run(()=>document.querySelector('.completion-history').textContent),/Actual measured result/);
      await capture('unread-results-1250-en');
      assert.deepEqual(await run(()=>window.writes),[]);
      await run(()=>document.querySelector('.result-heading button').click());
      await wait(()=>window.writes.length===1);
      assert.equal(await run(()=>window.writes[0].items[0].completionId),'first');
      await run(()=>[...document.querySelectorAll('button')].find(el=>el.getAttribute('aria-label')==='Close coordination panel').click());
      await run(()=>[...document.querySelectorAll('.completion-history button')].find(el=>el.textContent==='Unread only').click());
      await wait(()=>!!document.querySelector('.completion-history article'));
      assert.equal(await run(()=>window.writes.length),1);
      await run(()=>{window.completions[0]={...window.completions[0],completionId:'second',sequence:3,unread:true};window.state.revision++;});
      await wait(()=>!!document.querySelector('.completion-entry'));
      assert.equal(await run(()=>window.writes.length),1);
      await run(()=>document.querySelector('.result-heading button').click());
      await wait(()=>!!document.querySelector('.alignment-heading'));
      await new Promise(r=>setTimeout(r,200));
      assert.equal(await run(()=>window.writes.length),1,'A detail snapshot older than the completion must not mark it read');
      await run(()=>[...document.querySelectorAll('button')].find(el=>el.getAttribute('aria-label')==='Close coordination panel').click());
      await run(()=>{window.failReads=true;[...document.querySelectorAll('button')].find(el=>el.textContent==='Mark all as read').click();});
      await wait(()=>!!document.querySelector('.workbench-error'));
      assert.equal(await run(()=>window.writes.length),1);
      await run(()=>{window.failReads=false;document.querySelector('.workbench-error button').click();});
      await wait(()=>!document.querySelector('.workbench-error'));
      await run(()=>[...document.querySelectorAll('button')].find(el=>el.textContent==='Mark all as read').click());
      await wait(()=>window.writes.length===2);
      assert.equal(await run(()=>window.writes[1].items[0].completionId),'second');
      await run(()=>document.querySelector('.result-heading button').click());
      await run(()=>{window.fixture.visible=false});
      await run(()=>{window.record.sequence=4;window.completions[0]={...window.completions[0],completionId:'third',sequence:4,unread:true};window.state.revision++;});
      await new Promise(r=>setTimeout(r,200));
      assert.equal(await run(()=>window.writes.length),2,'A hidden detail must not acknowledge background completion');
      await run(()=>{window.fixture.visible=true});
      await wait(()=>window.writes.length===3);
      await run(()=>[...document.querySelectorAll('button')].find(el=>el.getAttribute('aria-label')==='Close coordination panel').click());
      await run(()=>[...document.querySelectorAll('.workbench-controls button')].find(el=>el.textContent.trim()==='Back').click());
      await wait(()=>!!document.querySelector('.follow-up-notes')&&!document.querySelector('.completion-entry'));
      await run(()=>[...document.querySelectorAll('.workbench-controls button')].find(el=>el.textContent.trim()==='Completed work').click());
      await wait(()=>!!document.querySelector('.completion-history article'));
      assert.equal(await run(()=>window.writes.length),3,'History is accessible without unread work or new receipts');
      for(const width of [1250,390]){win.setSize(width,950);for(const locale of ['en','zh-CN']){
        await win.webContents.executeJavaScript('window.setLocale('+JSON.stringify(locale)+')');await run(()=>document.documentElement.classList.toggle('dark'));
        await new Promise(r=>setTimeout(r,150));assert.equal(await run(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth),true);
        if(width===390)assert.ok(await run(()=>document.querySelector('.result-heading button').getBoundingClientRect().height)>=44);
        await capture('completed-history-'+width+'-'+locale);
      }}
      console.log('WORK_COMPLETIONS_OK');app.exit(0);
    }catch(error){console.error(error);app.exit(1);}});
  `)
  const child=spawn(desktopRequire('electron') as string,[main],{cwd:root,env:{...process.env,ELECTRON_RUN_AS_NODE:undefined},stdio:['ignore','pipe','pipe']})
  let output='';child.stdout.setEncoding('utf8').on('data',chunk=>{output+=chunk});child.stderr.setEncoding('utf8').on('data',chunk=>{output+=chunk})
  const timer=setTimeout(()=>child.kill(),80000);t.after(()=>{clearTimeout(timer);if(child.exitCode===null)child.kill()})
  const [code]=await once(child,'close');assert.equal(code,0,output);assert.match(output,/WORK_COMPLETIONS_OK/)
})
