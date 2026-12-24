import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'
import { pdfViewerAssets } from '../pdf-viewer-assets.ts'

const root = fileURLToPath(new URL('../..', import.meta.url))
const desktop = createRequire(new URL('../../desktop/package.json', import.meta.url))

// Exercise the real workbench, router, conversation resources and both composers.
// Only this isolated renderer injects an in-memory result-reply adapter.
const entry = `
import 'uno.css'; import '/src/styles.css';
import { h, shallowRef } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { createResourceApp } from '/src/stores/app.ts';
import { useLiveTransportStore } from '/src/stores/live.ts';
import { useProjectResourceStore } from '/src/stores/project.ts';
import { setLocalePreference } from '/src/i18n.ts';
import { AutomationRepliesKey } from '/src/automation-reply.ts';
import ProjectsWorkspace from '/src/components/ProjectsWorkspace.vue';
setLocalePreference('zh-CN');
const router = createRouter({history:createMemoryHistory(),routes:[
  ['chat','/projects/:projectId/chat/:sessionId?'], ['projects','/projects'],
  ['project-settings','/projects/:projectId/settings/:section?'], ['agents','/projects/:projectId/agents'],
  ['project-workflows','/projects/:projectId/workflows'], ['project-board','/projects/:projectId/board'],
  ['settings','/settings/:section?']
].map(([name,path])=>({name,path,component:{render:()=>null}}))});
const projectId = 'xmcl', jobId = 'cron:production', jobName = 'Together 云服务器巡检';
const runSessionId = 'cron:published', sessionId = 'web:chat-7c013d13-700a-42b2-a3d7-e616de9d162c';
const now = Date.now(), stamp = minutes => new Date(now-minutes*60000).toISOString();
const publishedAt = stamp(4), title = '核实付款与开通状态';
const excerpt = '生产日志查询失败，暂时无法核实付款情况。尚无证据表明支付失败。';
const report = ['### 生产日志查询失败，暂时无法核实付款情况',
  'Together 云服务器最近 75 分钟的日志查询返回 HTTP 400，重试后仍然失败。',
  '目前无法确认用户付款后是否正常开通服务。**尚无证据表明支付失败。**',
  '建议先检查日志查询参数，再核对这段时间的付款和开通记录。'].join('\\n\\n');
const answer = '**还不能确定。** 返回 400 的是日志查询请求，不是用户的付款请求。\\n\\n要判断付款是否成功，需要先核对支付记录，再和服务开通记录逐笔比对。';
const link = shallowRef(), history = [], listeners = new Set();
const runs = ['latest','published'].map((id,i)=>({id,sessionId:'cron:'+id,startedAt:stamp(i?6:2),status:'completed',title:jobName}));
const rows = runs.map((run,i)=>({sessionId:run.sessionId,projectId,mode:'task',executionStatus:'completed',
  title:jobName,automation:{contextMode:'fresh',jobId,name:jobName,runId:run.id,startedAt:run.startedAt,
  config:{source:'cron',schedule:'every 1h',attention:{mode:'auto'}},...(i?{attentionAt:publishedAt}:{})},
  finalReplyTimes:i?[publishedAt]:[]}));
const fixture = window.fixture = {router, history, attempts:0, fail:false, posted:[], answer(){
  history.push({role:'assistant',content:answer,timestamp:stamp(0)});
  for(const listener of listeners) listener.event({payload:{event:'conversation_history_changed'}});
  return syncInventory();
}};
const app = createResourceApp({render:()=>h(ProjectsWorkspace,{apiBase:location.origin,visible:true})});
async function syncInventory(){
  const store=useProjectResourceStore(app.config.globalProperties.$pinia).owner;
  const lease=store.acquireProject(location.origin,projectId);
  try { await lease.refresh() } finally { lease.release() }
}
useLiveTransportStore(app.config.globalProperties.$pinia).pool = {
  onDispose:()=>()=>{}, observeHost:(_,cb)=>{cb({phase:'live'});return()=>{}},
  client:()=>({subscribe(topic,observer){
    if(topic.kind==='chat' && topic.sessionId===sessionId) listeners.add(observer);
    return {ready:async()=>{},close:()=>listeners.delete(observer)};
  }})
};
const http = fixture.http = location.search === '?http';
fixture.posts=[]; fixture.reads=[];
if(!http) app.provide(AutomationRepliesKey, {
  find(project,id){return project===projectId && [sessionId,runSessionId].includes(id)?link.value:undefined},
  async send(project,id,message){
    fixture.attempts++;
    if(fixture.fail || project!==projectId || id!==runSessionId || link.value) throw Error('fixture refused');
    history.push({role:'user',content:message,timestamp:stamp(0)});
    link.value={projectId,jobId,jobName,publishedAt,runSessionId,sessionId,excerpt,title};
    await syncInventory();
    return link.value;
  }
});
const nativeFetch = window.fetch;
window.fetch = async(input,init)=>{
  const url=new URL(typeof input==='string'?input:input.url||input.href,location.href);
  const p=decodeURIComponent(url.pathname.replace(/^\\/projects\\/xmcl/,''));
  const json=data=>Response.json(data);
  if(!p.startsWith('/api/') && !p.startsWith('/debug/')) return nativeFetch(input,init);
  if(init?.method && init.method!=='GET') fixture.posted.push(p);
  if(p==='/api/projects') return json({projects:[{id:projectId,name:'XMCL',createdAt:stamp(100)}]});
  if(p==='/api/automation-replies' && url.pathname==='/projects/xmcl/api/automation-replies') {
    if(init?.method==='POST') {
      const body=JSON.parse(init.body);
      fixture.posts.push(body); fixture.attempts++;
      if(fixture.fail) throw TypeError('offline');
      if(body.runSessionId!==runSessionId || link.value) throw Error('unexpected post');
      history.push({role:'user',content:body.message,timestamp:stamp(0)});
      link.value={projectId,jobId,jobName,publishedAt,runSessionId,sessionId,excerpt,title};
    } else fixture.reads.push(url.searchParams.get('sessionId'));
    const id=url.searchParams.get('sessionId');
    if(id && id!==runSessionId && id!==sessionId) return json({discussion:null});
    const publication=fixture.old && id===runSessionId?{jobId,runId:'published',startedAt:stamp(6),publishedAt,status:'completed',timedOut:false}:undefined;
    if(fixture.deleted) return json({discussion:null,deleted:true,publication});
    return json({publication,deliveryUnknown:fixture.old || undefined,discussion:fixture.missing?{...link.value,sourceMissing:true,jobName:'',excerpt:''}:link.value??null});
  }
  if(p==='/api/sessions/summary') return json({nodes:[],sessions:[...(fixture.old?rows.slice(0,1):rows),
    ...(link.value?[{sessionId,title,mode:'session',projectId,automationReplyTo:runSessionId,lastUserMessageAt:stamp(0),lastActivityAt:stamp(0)}]:[])]});
  if(p==='/api/sessions/stages') return json({activity:link.value?{[sessionId]:{stage:history.length===1?'llm':'idle'}}:{}});
  if(p==='/api/credential-requests') return json({request:null});
  if(p==='/api/audio/status') return json({asr:{ready:false,route:'local'},tts:{ready:false,route:'local'}});
  if(p==='/api/automations') return json({automations:[{id:jobId,name:jobName,session:'fresh',schedule:'every 1h',source:'cron',enabled:true,task:'检查云服务器运行情况'}]});
  if(p.endsWith('/runs')) return json({runs:fixture.old?runs.slice(0,1):runs,total:runs.length,offset:0});
  if(p==='/api/workflows') return json({version:1,kind:'full',cursor:'demo',snapshot:{projectId,definitions:[],runs:[]}});
  if(p==='/api/config') return json({agent:{model:'demo:default',workspace:'synthetic',temperature:0.7}});
  if(p==='/api/models') return json({models:['demo:default']});
  if(p==='/api/inbox') return json({threads:[]});
  if(p==='/api/folders') return json({folders:[]});
  if(p==='/api/channels') return json({channels:[]});
  if(p==='/api/service-groups') return json({revision:'demo',agents:[],groups:[]});
  if(p.endsWith('/details')) return json({sessionId:p.split('/').at(-2),name:p.includes(sessionId)?title:jobName,
    workdir:{kind:'local',displayPath:'/XMCL'},usage:null,usageScope:'session',context:{usedTokens:null,windowTokens:null}});
  if(p.endsWith('/input-delivery')) return json([]);
  if(p.endsWith('/work')) return json({records:[],effects:[]});
  if(p.endsWith('/files')) return json({path:'',entries:[]});
  if(p.endsWith('/git/status')) return json({available:false,reason:'not_repository',entries:[]});
  if(p.endsWith('/background-tasks')) return json({sessionId:p.split('/').at(-2),total:0,tasks:[]});
  if(p.endsWith('/scheduled-tasks')) return json({sessionId:p.split('/').at(-2),tasks:[]});
  if(p.endsWith('/slash-commands')) return json({commands:[]});
  if(p.endsWith('/request')) return json({request:null});
  if(p==='/api/chat/session') {
    const revision=(history.length>1?'b':'a').repeat(64);
    return json({revision,historyRevision:revision,metadataVersions:Object.fromEntries(['systemPrompt','tools','commandResults','decisionRecords'].map(k=>[k,'c'.repeat(64)])),
      data:{chatId:url.searchParams.get('chatId'),history:http?[{role:'user',content:[
        {type:'text',text:'<event type="automation-result" source="automation" event-id="fixture" />'},
        {type:'text',text:JSON.stringify({summary:'RAW_AUTOMATION_BACKGROUND',excerpt})}
      ]},...history]:history,currentPhysicalId:'thread',previousPhysicalId:null,segmentIndex:0,historyStart:0,systemPrompt:'',tools:[],commandResults:[],decisionRecords:[]}});
  }
  if(p.startsWith('/api/sessions/cron:')) return json({currentPhysicalId:'receipt',previousPhysicalId:null,
    messages:[{role:'assistant',timestamp:publishedAt,content:p.endsWith(runSessionId)?report:'另一轮巡检'}]});
  return json({});
};
await router.push({name:'projects'});
app.use(router).mount('#app');
`

for (const http of [false, true]) test(`published automation (${http ? 'HTTP' : 'injected'}): open original, reply once, return and resume the same ordinary conversation`, {
  timeout: 90_000, skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY,
}, async t => {
  const directory = resolve(root, '.test-artifacts', 'automation-reply-' + randomUUID())
  await mkdir(directory, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }))
  const server = await createServer({ configFile: false, envDir: false, root: resolve(root, 'app'), logLevel: 'error',
    cacheDir: resolve(directory, 'vite-cache'), server: { host: '127.0.0.1', port: 0, watch: null, hmr: false },
    optimizeDeps: { noDiscovery: true, exclude: ['emf-converter', '@napi-rs/canvas'], include: ['vue', 'vue-router', 'marked', 'dompurify', 'zod', 'katex', '@open-file-viewer/core', '@monaco-editor/loader'] },
    plugins: [pdfViewerAssets(), vue(), UnoCSS({ configFile: resolve(root, 'app/unocss.config.ts') }), {
      name: 'automation-reply-test', resolveId: id => id === '/reply-entry.ts' ? '\0reply-entry' : undefined,
      load: id => id === '\0reply-entry' ? entry : undefined,
      configureServer(server) { server.middlewares.use((req, res, next) => {
        if (req.url !== '/__reply' && req.url !== '/__reply?http') return next()
        res.setHeader('Content-Type', 'text/html')
        res.end('<!doctype html><html><body><div id="app" style="height:100dvh;display:flex"></div><script type="module" src="/reply-entry.ts"></script></body></html>')
      }) },
    }],
  })
  await server.listen()
  t.after(async () => { server.httpServer?.closeAllConnections(); await server.close() })
  const main = resolve(directory, 'main.cjs')
  await writeFile(main, smoke)
  const env: NodeJS.ProcessEnv = { REPLY_URL: new URL(http ? '__reply?http' : '__reply', server.resolvedUrls!.local[0]).href,
    SHADOW_REPLY_SHOTS: http ? undefined : process.env.SHADOW_REPLY_SHOTS }
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'Path', 'ComSpec', 'PATHEXT', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'TEMP', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) env[key] = directory
  const child = spawn(desktop('electron') as string, [main], { cwd: directory, windowsHide: true, env, stdio: ['ignore','pipe','pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const timer = setTimeout(() => child.kill(), 75000)
  t.after(() => { clearTimeout(timer); if (child.exitCode === null) child.kill() })
  const [code] = await once(child, 'close')
  assert.equal(code, 0, output)
  assert.match(output, /AUTOMATION_REPLY_OK/)
})

const smoke = String.raw`
const {app,BrowserWindow}=require('electron');
const assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path');
app.setPath('userData',__dirname);
app.commandLine.appendSwitch('force-device-scale-factor','1');
app.dock?.hide();
app.whenReady().then(async()=>{
  const win=new BrowserWindow({show:false,width:1220,height:800,frame:false,webPreferences:{backgroundThrottling:false}});
  const wc=win.webContents, js=s=>wc.executeJavaScript(s);
  const pause=ms=>new Promise(r=>setTimeout(r,ms));
  const capture=process.env.SHADOW_REPLY_SHOTS;
  const shot=async name=>{
    if(!capture)return;
    await pause(180);
    fs.writeFileSync(path.join(capture,name+'.png'),(await wc.capturePage()).toPNG());
  };
  const wait=async s=>{for(let i=0;i<100;i++){if(await js('!!('+s+')'))return;await pause(60)}throw Error('Timeout: '+s)};
  const click=async selector=>{
    await wait('document.querySelector('+JSON.stringify(selector)+')?.getClientRects().length');
    const pos=await js('(()=>{const r=document.querySelector('+JSON.stringify(selector)+').getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()');
    if(capture)fs.appendFileSync(path.join(capture,'clicks.jsonl'),JSON.stringify({selector,...pos})+'\n');
    for(const type of ['mouseMove','mouseDown','mouseUp'])wc.sendInputEvent({type,...pos,button:'left',clickCount:1});
    await pause(80);
  };
  const oneTab=async()=>{
    await wait("document.querySelectorAll('.editor-tab [role=tab]').length===1");
    assert.equal(await js("document.querySelectorAll('.credential-request [role=alert],.composer-error').length"),0);
  };
  wc.on('console-message',event=>{if(event.level==='error'||event.level==='warning')console.error(event.message.slice(0,600))});
  try{
    await win.loadURL(process.env.REPLY_URL);
    await wait("document.querySelector('.automation-shortcut')");
    await shot('01-unread');
    await click('.automation-shortcut');
    await wait("document.querySelector('.automation-reply .reference-composer')");
    assert.equal(await js('fixture.attempts'),0);
    assert.ok(await js("document.querySelector('.automation-result-message').textContent.includes('生产日志查询失败')"));
    await shot('02-report');
    win.setContentSize(412,830);
    await wait("innerWidth===412 && document.querySelector('.automation-reply .composer-send').getBoundingClientRect().right<=innerWidth");
    await shot('narrow-report');
    win.setContentSize(1220,800);
    await wait('innerWidth===1220');
    await click('.automation-reply .reference-composer');
    const question='所以用户付款失败了吗？';
    for(const text of ['所以','用户付款','失败了吗？']){await wc.insertText(text);await pause(60);await shot('03-'+text.length+'-'+text.charCodeAt(0))}
    if(!capture){
      await js('fixture.fail=true');
      await click('.automation-reply .composer-send');
      await wait("document.querySelector('.automation-reply [role=alert]')");
      assert.equal(await js("document.querySelector('.automation-reply .reference-composer').textContent"),question);
      await js('fixture.fail=false');
    }
    await click('.automation-reply .composer-send');
    await wait("document.querySelector('.discussion-link.source') && document.querySelector('.chat-user')");
    assert.deepEqual(await js('fixture.history.map(m=>m.content)'),[question]);
    assert.equal(await js('fixture.router.currentRoute.value.params.sessionId'),'web:chat-7c013d13-700a-42b2-a3d7-e616de9d162c');
    await oneTab();
    if(await js('fixture.http')) {
      assert.equal(await js("document.body.textContent.includes('RAW_AUTOMATION_BACKGROUND')"),false);
      const [first,retry]=await js('fixture.posts');
      assert.deepEqual(first,retry);
      assert.match(first.requestId,/^[0-9a-f-]{36}$/);
      assert.deepEqual(first,{requestId:first.requestId,runSessionId:'cron:published',message:question});
      assert.deepEqual([...new Set(await js('fixture.reads'))],['cron:published','web:chat-7c013d13-700a-42b2-a3d7-e616de9d162c']);
    }
    await shot('04-sent');
    await js('fixture.old=fixture.http; fixture.answer()');
    await wait("document.body.innerText.includes('还不能确定')");
    await shot('05-answer');
    await click('.discussion-link.source button');
    await wait("document.querySelector('.discussion-link:not(.source) button')");
    assert.equal(await js('fixture.router.currentRoute.value.params.sessionId'),'cron:published');
    assert.equal(await js('fixture.router.currentRoute.value.query.attentionRun'),'1');
    await oneTab();
    if(await js('fixture.http')) {
      await wait("document.querySelector('.discussion-link:not(.source) .delivery-warning')");
      assert.ok(await js("document.querySelector('.automation-result-message').textContent.includes('生产日志查询失败')"));
      assert.equal(await js("!!document.querySelector('.automation-reply')"),false);
    }
    await shot('06-return');
    await click('.discussion-link:not(.source) button');
    await wait("document.body.innerText.includes('还不能确定')");
    assert.equal(await js('fixture.router.currentRoute.value.params.sessionId'),'web:chat-7c013d13-700a-42b2-a3d7-e616de9d162c');
    assert.equal(await js('fixture.history.length'),2);
    assert.equal(await js('fixture.attempts'),capture?1:2);
    assert.equal(await js("fixture.posted.includes('/api/chat/send')"),false);
    await oneTab();
    if(await js('fixture.http')) await wait("document.querySelector('.discussion-link.source .delivery-warning')");
    await shot('07-resume');
    win.setContentSize(412,830);
    await wait("innerWidth===412 && document.querySelector('.discussion-link.source button').getBoundingClientRect().right<=innerWidth");
    await shot('narrow-chat');
    if(await js('fixture.http')) {
      await js('fixture.missing=true');
      await click('.discussion-link.source button');
      await wait("document.querySelector('.discussion-link.source')?.innerText.includes('原运行已删除')");
      assert.equal(await js("!!document.querySelector('.discussion-link.source button,.discussion-link.source .excerpt')"),false);
      assert.equal(await js("document.body.textContent.includes('RAW_AUTOMATION_BACKGROUND')"),false);
      assert.equal(await js('fixture.router.currentRoute.value.params.sessionId'),'web:chat-7c013d13-700a-42b2-a3d7-e616de9d162c');
      await js("fixture.missing=false; fixture.deleted=true; fixture.router.push({name:'chat',params:{projectId:'xmcl',sessionId:'cron:published'},query:{automation:'cron:production',attentionRun:'1'}})");
      await wait("document.querySelector('.automation-reply input[type=checkbox]')");
      await click('.automation-reply .reference-composer');
      await wc.insertText('重新讨论');
      assert.ok(await js("document.querySelector('.automation-reply .composer-send').disabled"));
      await click('.automation-reply input[type=checkbox]');
      await wait("!document.querySelector('.automation-reply .composer-send').disabled");
      assert.equal(await js('fixture.attempts'),2);
      await js("fixture.router.push({name:'chat',params:{projectId:'xmcl',sessionId:'cron:latest'},query:{automation:'cron:production',attentionRun:'1'}})");
      await wait("fixture.reads.includes('cron:latest') && document.body.innerText.includes('另一轮巡检')");
      assert.equal(await js("[...document.querySelectorAll('.automation-reply,.discussion-link')].some(e=>e.getClientRects().length)"),false);
    }
    console.log('AUTOMATION_REPLY_OK');app.exit(0);
  }catch(error){await shot('error'); console.error(await js('document.body.innerText.slice(0,1500)'));throw error}
}).catch(e=>{console.error(e);app.exit(1)});
`
