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
import { pdfViewerAssets } from '../pdf-viewer-assets.ts'

const root = fileURLToPath(new URL('../..', import.meta.url))
const desktopRequire = createRequire(new URL('../../desktop/package.json', import.meta.url))
const { build } = desktopRequire('esbuild') as typeof import('esbuild')

for (const scenario of ['handoff', 'timeline', 'streaming', 'unread', 'automation']) test(scenario === 'handoff'
  ? 'ChatTab opens a summary-only handoff at the latest messages of one preceding segment'
  : scenario === 'automation'
  ? 'ChatTab reads fresh success and failure cards separately even without a job catalog'
  : scenario === 'unread'
  ? 'ChatTab opens at the first unloaded unread reply, tracks progress and jumps to latest'
  : scenario === 'timeline'
  ? 'continuous ChatTab prepends, preserves boundaries and handles live rollover while reading'
  : 'ChatTab streaming preserves DOM identity, selection and bottom following', {
  timeout: 90_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'Electron requires a display server.' : false,
}, async t => {
  const directory = resolve(root, '.test-artifacts', `persistence-${randomUUID()}`)
  await mkdir(directory, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }))
  let rejectSend = false
  let rollover = false
  let extraLive = false
  let sleeping = false
  const replyRows = [2, 14, 24, 29]
  const finalReplyTimes = scenario === 'unread' ? replyRows.map((_, minute) => `2026-03-01T00:0${minute}:00.000Z`) : undefined
  const attentionAt = '2026-03-01T00:02:00.000Z'
  const runs = ['completed', 'failed'].map(status => ({ sessionId: 'cron:' + status, mode: 'task', executionStatus: status,
    automation: { jobId: 'daily', runId: status, name: 'Daily', startedAt: '2026-03-01T00:00:00Z', contextMode: 'fresh',
      config: { source: 'cron', schedule: 'every 1h' }, attentionAt },
    finalReplyTimes: status === 'completed' ? [attentionAt] : [],
  }))
  const initial = Array.from({length:30}, (_, i) => ({role:'assistant', content:'Current message '+i+'. '.repeat(40),
    ...(finalReplyTimes && replyRows.includes(i) ? { timestamp: finalReplyTimes[replyRows.indexOf(i)] } : {})}))
  initial.push({role:'assistant',content:'',tool_calls:[{id:'current-tool-one',type:'function',function:{name:'exec',arguments:'{"script":"first tool"}'}}]} as never,
    {role:'tool',tool_call_id:'current-tool-one',content:'First tool result'} as never,
    {role:'assistant',content:'',reasoning_content:'Unique-current-tool-search-result',tool_calls:[{id:'current-tool-two',type:'function',function:{name:'exec',arguments:'{"script":"second tool"}'}}]} as never,
    {role:'tool',tool_call_id:'current-tool-two',content:'Second tool result'} as never,
    {role:'user',content:'<event type="session-handoff" source="fixture" event-id="handoff-fixture" title="Recorded handoff transition" />\nActual recorded handoff context.'})
  if (scenario === 'handoff') initial.splice(0, initial.length, { role: 'user', name: '__context_handoff__', content: 'Fresh summary' } as never)
  const old = (prefix: string) => Array.from({length:20}, (_, i) => ({role:'assistant',content:prefix+' message '+i+'. '.repeat(40)}))
  const html = '<!doctype html><html><body style="margin:0">Synthetic HTML preview</body></html>'
  const server = await createServer({
    configFile: false, root: resolve(root, 'app'), logLevel: 'error', cacheDir: resolve(directory, 'vite-cache'),
    optimizeDeps: { noDiscovery:true, exclude:['emf-converter', '@napi-rs/canvas'], include:['vue', 'vue-router', 'marked', 'dompurify', 'zod', 'katex', '@open-file-viewer/core', '@monaco-editor/loader'] },
    plugins: [pdfViewerAssets(), vue(), UnoCSS({ configFile: resolve(root, 'app', 'unocss.config.ts') }), {
      name: 'conversation-persistence',
      resolveId: id => id === '/persistence.ts' ? '\0persistence' : undefined,
      load(id) {
        if (id !== '\0persistence') return
        return `import 'uno.css'; import '/src/styles.css';
          import {createResourceApp as createApp} from '/src/stores/app.ts'; import {h, ref, watch } from 'vue';
          import { createRouter, createWebHistory } from 'vue-router';
          import Chat from '/src/components/ChatTab.vue';
          const router = createRouter({history:createWebHistory(),routes:[
            {name:'chat',path:'/projects/:projectId/chat/:sessionId?',component:{}},
            {name:'project-settings',path:'/projects/:projectId/settings/:section?',component:{}},
            {name:'agents',path:'/projects/:projectId/agents',component:{}},
            {name:'settings',path:'/settings/:section?',component:{}}
          ]});
          const app = createApp({setup() {
            const sessionId = ref('');
            const visible = ref(true);
            window.__setVisible = value => { visible.value = value }
            watch(router.currentRoute, route => {
              if (route.name === 'chat') sessionId.value = route.params.sessionId || '';
            }, {immediate:true});
            return () => { const route = router.currentRoute.value;
              return h(Chat, {key:sessionId.value || 'draft', managed:true, projectId:route.params.projectId,
                sessionId:sessionId.value, apiBase:location.origin + '/projects/' + route.params.projectId,
                visible:visible.value, style:'height:100vh',
                knowledgeRequest:route.query.panel === 'knowledge' ? {entryId:route.query.entry} : undefined,
                onPrepared:sessionId => router.replace({name:'chat',params:{projectId:route.params.projectId,sessionId}}),
                onKnowledgeNavigation:(active, entry) => {
                  if (active) router.replace({query:{...route.query,panel:'knowledge',entry,diagnosis:undefined}});
                  else if (route.query.panel === 'knowledge') router.replace({query:{...route.query,panel:undefined,entry:undefined}});
                },
              });
            };
          }});
          app.provide(Symbol.for('shadow.live-client-pool'), {onDispose:()=>()=>{},observeHost:(_base, callback) => { callback({phase:'live'}); return () => {}; },client:() => ({
            subscribe:(scope, handlers) => {
              if(scope.kind === 'chat') window.__chatLive = handlers;
              if(scope.kind === 'session-summary') window.__summaryLive = handlers;
              return {close(){},ready:async()=>{}}
            }
          })});
          app.use(router); await router.isReady(); app.mount('#app');
          window.__navigate = url => router.push(url);`
      },
      configureServer(server) {
        server.middlewares.use(async (request, response, next) => {
          const url = new URL(request.url!, 'http://127.0.0.1')
          const path = url.pathname
          const historyStart = finalReplyTimes && !url.searchParams.has('historyFrom') ? 12 : 0
          const json = (value: unknown, status = 200) => {
            response.statusCode = status
            response.setHeader('Content-Type', 'application/json')
            response.end(JSON.stringify(value))
          }
          if (/^\/projects\/[^/]+\/chat(?:\/[^/]+)?$/.test(path)) {
            response.setHeader('Content-Type', 'text/html')
            response.end('<!doctype html><html><body style="margin:0"><div id="app"></div><script type="module" src="/persistence.ts"></script></body></html>')
          } else if (path === '/fixture-reject') { rejectSend = url.searchParams.get('value') === 'true'; json({ ok: true }) }
          else if (path.endsWith('/api/sessions/summary')) json({ sessions: scenario === 'automation' ? runs : ['web:chat-one', 'web:chat-two'].map(sessionId => ({ sessionId, mode: 'session', finalReplyTimes })), nodes: [] })
          else if (path.endsWith('/api/sessions/stages')) json({ activity: {} })
          else if (path === '/fixture-append') { extraLive = true; json({ok:true}) }
          else if (path === '/fixture-sleep') { extraLive = false; sleeping = true; json({ok:true}) }
          else if (path === '/fixture-rollover') { rollover = true; json({ok:true}) }
          else if (path.endsWith('/input-delivery')) json([])
          else if (path.endsWith('/api/chat/session')) json({revision:(rollover?'b':'a').repeat(64), historyRevision:(rollover?'b':'a').repeat(64),
            metadataVersions:Object.fromEntries(['systemPrompt','tools','commandResults','decisionRecords'].map(field => [field,'c'.repeat(64)])),
            data:{ chatId:'chat-one', segmentIndex:rollover?1:0, historyStart, commandResults:[], decisionRecords:[], history: rollover ? [{role:'user',name:'__compaction_summary__',content:'New actual compaction summary'}, ...(sleeping ? [] : [{role:'assistant',content:'New live answer'}]), ...(extraLive ? old('Latest live') : [])] : initial.slice(historyStart), previousPhysicalId:rollover?'closed-current':'old-one', currentPhysicalId:rollover?'live-new':'closed-current', systemPrompt:'Synthetic prompt', tools:[] }})
          else if (path.endsWith('/static/layout.html')) {
            response.setHeader('Content-Type', 'text/html')
            response.end(html)
          }
          else if (path.endsWith('/preview')) json({ content: html, size: Buffer.byteLength(html), sourcePath: 'layout.html', binary: false })
          else if (path.endsWith('/background-tasks')) json({ sessionId: 'web:chat-one', total: 0, tasks: [] })
          else if (path.endsWith('/api/chat/send')) {
            const chunks: Buffer[] = []
            for await (const chunk of request) chunks.push(Buffer.from(chunk))
            const body = JSON.parse(Buffer.concat(chunks).toString())
            json(rejectSend ? { error: 'synthetic send failure' } : { chatId: body.chatId, requestId: 'request-fixture' }, rejectSend ? 503 : 200)
          } else if (path.endsWith('/details')) {
            const sessionId = decodeURIComponent(path.split('/').at(-2)!)
            json({ sessionId, name: null, workdir: { kind: 'local', displayPath: '/synthetic' }, usage: null,
              usageScope: 'session', context: { usedTokens: null, windowTokens: null } })
          } else if (path.endsWith('/files')) json({ path: '', entries: [] })
          else if (path.endsWith('/api/projects')) json({ projects: [{ id: 'a', name: 'Project A', createdAt: '2026-01-01T00:00:00Z' }] })
          else if (path.endsWith('/api/config')) json({ agent: { model: 'synthetic', workspace: '/synthetic', temperature: 0.7 } })
          else if (path.endsWith('/git/status')) json({ available: false, reason: 'not_repository' })
          else if (path.endsWith('/v1/query/session-spans')) json({ sessionId: url.searchParams.get('sessionId'), physicalSessionId: 'segment', hasMore: false, entries: [] })
          else if (/\/api\/sessions\/[^/]+$/.test(path)) {
            const id = decodeURIComponent(path.split('/').at(-1)!)
            if (runs.some(run => run.sessionId === id)) return json({ currentPhysicalId: id + '-0', previousPhysicalId: null,
              messages: id === 'cron:completed' ? [{ role: 'assistant', timestamp: attentionAt, content: 'Published report' }]
                : [{ role: 'user', content: 'Report' }] })
            if (id === 'web:chat-one') return json({ currentPhysicalId:'closed-current', previousPhysicalId:'old-one', messages:initial })
            if (id === 'old-zero' || id === 'old-one') await new Promise(resolve => setTimeout(resolve, 350))
            json({currentPhysicalId:id,previousPhysicalId:id==='old-one'?'old-zero':null,messages:id==='closed-current'?initial:id==='old-one'?[{role:'user',name:'__compaction_summary__',content:'Older actual summary'},...old('Old one')]:old('Old zero')})
          }
          else if (path.endsWith('/api/slash-commands')) json({ commands: [] })
          else if (path.startsWith('/projects/') && path.includes('/api/')) json({})
          else next()
        })
      },
    }],
    server: { host: '127.0.0.1', port: 0, hmr: false },
  })
  await server.listen()
  t.after(() => server.close())
  const url = server.resolvedUrls?.local[0]
  assert.ok(url)
  await build({ stdin: { contents: smoke, resolveDir:root, sourcefile:'timeline-smoke.ts' },
    outfile: resolve(directory, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs', target: 'node24', external: ['electron'], logLevel: 'silent' })
  const env: NodeJS.ProcessEnv = { PERSISTENCE_URL: url, SCENARIO: scenario }
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'Path', 'ComSpec', 'PATHEXT', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'TEMP', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) env[key] = directory
  const child = spawn(desktopRequire('electron') as string, [resolve(directory, 'main.cjs')], { cwd: directory, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk })
  const timer = setTimeout(() => child.kill(), 75_000)
  t.after(() => { clearTimeout(timer); if (child.exitCode === null) child.kill() })
  const [code] = await once(child, 'close')
  assert.equal(code, 0, log)
  assert.match(log, /TIMELINE_SMOKE_OK/)
})

// Drive the real chat subscription and Vue template; do not mount a second,
// simplified renderer just for the streaming test.
async function exerciseStream() {
  const check = (ok: unknown, label: string) => { if (!ok) throw Error(label) }
  const frame = () => new Promise<number>(resolve => requestAnimationFrame(resolve))
  const settle = async () => { await frame(); await frame() }
  const event = (payload: unknown) => (window as any).__chatLive.event({ payload })
  const container = document.querySelector<HTMLElement>('.chat-messages')!
  const bottom = () => container.scrollHeight - container.scrollTop - container.clientHeight
  const draft = { turnId: 'turn', responseId: 'turn:0', attemptId: 'one', sequence: 1, startedAt: 10,
    text: '## Live title\n\n**Streaming**', summary: '', tools: [] as unknown[] }
  const send = (text: string) => event({ event: 'generation', kind: 'delta', preview: { ...draft, sequence: ++draft.sequence, text } })
  const commit = () => event({ event: 'generation', kind: 'clear', committed: true,
    responseId: draft.responseId, attemptId: draft.attemptId, sequence: draft.sequence + 1 })
  await settle()
  event({ event: 'generation', kind: 'snapshot', preview: { ...draft } })
  await frame()
  const bubble = container.querySelector<HTMLElement>('.chat-assistant[aria-busy=true]')!
  check(bubble?.querySelector('h2') && bubble.querySelector('strong'), 'first frame Markdown')
  const width = bubble.offsetWidth
  const paragraph = '\n\nLong prose and 中文 with emoji 🌿 '.repeat(25)
  send(paragraph)
  await new Promise(resolve => setTimeout(resolve, 240))
  check(bottom() < 3, 'follow actual text growth')
  const selection = document.getSelection()!
  selection.selectAllChildren(bubble.querySelector('h2')!)
  const position = container.scrollTop
  send(paragraph)
  await new Promise(resolve => setTimeout(resolve, 240))
  check(Math.abs(container.scrollTop - position) < 2 && selection.toString().includes('Live title'), 'selection and viewport stay put')
  selection.removeAllRanges()
  container.scrollTop -= 120
  await settle()
  const scrolled = container.scrollTop
  send('\n\n[link](https://example.invalid)\n\n![test](image.png)')
  await new Promise(resolve => setTimeout(resolve, 200))
  check(!bubble.querySelector('a,img') && container.scrollTop === scrolled, 'inert preview and no scroll theft')
  document.querySelector<HTMLElement>('.timeline-latest')!.click()
  await settle()
  check(bottom() < 3, 'return to latest')
  commit()
  await settle()
  check(bubble.isConnected, 'no empty handoff frame')
  selection.selectAllChildren(bubble.querySelector('h2')!)
  // A nonterminal assistant message is flushed into history by the next call.
  event({ event: 'response', content: draft.text + paragraph + paragraph, done: false })
  await settle()
  check(selection.toString().includes('Live title'), 'selection survives confirmation')
  selection.removeAllRanges()
  document.querySelector<HTMLElement>('.timeline-latest')?.click()
  await settle()
  check(bubble.isConnected && bubble.querySelector('.chat-footer') && bubble.offsetWidth === width, 'same confirmed bubble')
  Object.assign(draft, { responseId: 'turn:1', attemptId: 'two', sequence: 1, text: '',
    tools: [{ index: 0, name: 'write', characters: 40, done: false, preview: 'a\nb', basename: 'live.ts', lines: 2 }] })
  event({ event: 'generation', kind: 'snapshot', preview: { ...draft } })
  await settle()
  const group = Array.from(container.querySelectorAll('.tool-activity')).at(-1)!
  check(group.textContent?.includes('live.ts'), 'tool in activity group')
  commit()
  await settle()
  event({ event: 'tool_call', toolName: 'write', toolCallId: 'tool-1', toolCall: { name: 'write', arguments: { path: 'live.ts', content: 'a\nb' } } })
  await settle()
  check(group.isConnected && !group.querySelector('.draft') && group.textContent?.includes('live.ts'), 'tool group promoted in place')
  event({ event: 'tool_result', content: 'OK', toolName: 'write', toolCallId: 'tool-1' })
  await settle()
  check(group.hasAttribute('open'), 'no auto-collapse between calls')
  Object.assign(draft, { responseId: 'turn:2', attemptId: 'three', sequence: 1 })
  event({ event: 'generation', kind: 'snapshot', preview: { ...draft } })
  await settle()
  check(group.querySelector('.draft'), 'next tool stays in the same group')
  group.querySelector<HTMLElement>('.draft summary')!.click()
  await settle()
  check(group.querySelector('.draft pre code')?.textContent === 'a\nb', 'expand live write')
  check(container.scrollWidth <= container.clientWidth + 1, 'no horizontal overflow')
}

const smoke = `
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {app, BrowserWindow} from 'electron';
app.setPath('userData', join(process.cwd(),'profile'));
app.on('window-all-closed',()=>{});
async function main(){
 await app.whenReady();
 const win=new BrowserWindow({show:false,width:1000,height:800,webPreferences:{contextIsolation:true,sandbox:true,backgroundThrottling:false}});
 win.webContents.on('console-message',d=>console.log(d.level,d.message));
 const run=s=>win.webContents.executeJavaScript(s);
 const wait=async s=>{for(let i=0;i<350;i++){if(await run(s)) return;await delay(50)} throw Error('Timeout '+s+' '+await run('document.body.innerText'))};
 try {
 if (process.env.SCENARIO === 'automation') {
   const receipt = id => 'localStorage.getItem(' + JSON.stringify('shadow.reply-reads.v1:'+JSON.stringify(['a','cron:'+id])) + ')';
   await win.loadURL(new URL('projects/a/chat/cron:completed',process.env.PERSISTENCE_URL).href);
   await wait("document.querySelector('.automation-result-message')?.textContent.includes('Published report')");
   await wait(receipt('completed'));
   assert.equal(await run(receipt('failed')), null);
   await run("window.__navigate('/projects/a/chat/cron:failed')");
   await wait("document.querySelector('.automation-result-message .failed')?.textContent.includes('Failed')");
   await wait(receipt('failed'));
   assert.deepEqual(JSON.parse(await run(receipt('failed'))), ['2026-03-01T00:02:00.000Z']);
   console.log('TIMELINE_SMOKE_OK');
   return;
 }
 await win.loadURL(new URL('projects/a/chat/web:chat-one',process.env.PERSISTENCE_URL).href);
 if (process.env.SCENARIO === 'handoff') {
   await wait("document.body.innerText.includes('Old one message 19') && document.querySelector('.chat-history').getAttribute('aria-busy')==='false'");
   await wait("(()=>{const c=document.querySelector('.chat-messages');return c.scrollHeight>c.clientHeight && c.scrollHeight-c.scrollTop-c.clientHeight<2})()");
   await wait("document.querySelector('.compaction-summary') && !document.body.textContent.includes('Old one message 0.')");
   await run("const handoff=document.querySelector('.chat-messages'); handoff.scrollTop=550")
   await wait("document.body.innerText.includes('Old one message 0.') && document.querySelector('.compaction-summary')");
   assert.equal(await run("document.body.textContent.includes('Old zero message')"),false);
   console.log('TIMELINE_SMOKE_OK');
   return;
 }
 if (process.env.SCENARIO !== 'unread') await wait("document.body.innerText.includes('Current message 29') && document.querySelector('.chat-history').getAttribute('aria-busy')==='false'");
 if (process.env.SCENARIO === 'unread') {
   const readTimes = 'JSON.parse(localStorage.getItem("shadow.reply-reads.v1:"+JSON.stringify(["a","web:chat-one"])) || "[]")';
   await wait(readTimes + '.length > 0');
   assert.deepEqual(await run(readTimes), ['2026-03-01T00:00:00.000Z'], 'the visible suffix was not marked before paging')
   await run("const c=document.querySelector('.chat-messages'); const divider=()=>c.querySelector('.unread-divider'); const count=()=>document.querySelector('.timeline-latest.has-unread')?.textContent.trim();")
   assert.equal(await run("divider().parentElement.textContent.includes('Current message 2.')"), true)
   await wait("Math.abs(divider()?.getBoundingClientRect().top-c.getBoundingClientRect().top-12) < 5 && count()?.startsWith('3')")
   // Keep DOM connected, like an inactive cached pane. A programmatic scroll
   // through later cards must not acknowledge them while hidden.
   await run("window.__setVisible(false)")
   await run("c.scrollTop=c.scrollHeight")
   await run("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))")
   assert.deepEqual(await run(readTimes), ['2026-03-01T00:00:00.000Z'])
   await run("window.__setVisible(true)")
   await wait("Math.abs(divider()?.getBoundingClientRect().top-c.getBoundingClientRect().top-12) < 5")
   await run("(async()=>{for(let i=0;i<15&&!c.textContent.includes('Current message 14.');i++){c.scrollTop+=c.clientHeight/2;await new Promise(requestAnimationFrame)}})()")
   await run("[...c.querySelectorAll('.chat-assistant')].find(el=>el.textContent.includes('Current message 14.')).scrollIntoView({block:'center',behavior:'instant'})")
   await wait("count()?.startsWith('2')")
   assert.equal(await run("!!divider()"), false)
   await run("document.querySelector('.timeline-latest').click()")
   await wait("!count() && c.scrollHeight-c.clientHeight-c.scrollTop < 2")
   assert.ok((await run(readTimes)).includes('2026-03-01T00:03:00.000Z'))
   assert.equal(await run("!!divider()"), false)
   // Simulate an unread set appearing while the retained tab follows the tail.
   await run("window.__setVisible(false)")
   await run("localStorage.removeItem('shadow.reply-reads.v1:'+JSON.stringify(['a','web:chat-one'])); window.dispatchEvent(new StorageEvent('storage'))")
   await wait("count()?.startsWith('4')")
   await run("window.__setVisible(true)")
   await wait("count()?.startsWith('3') && Math.abs(divider()?.getBoundingClientRect().top-c.getBoundingClientRect().top-12) < 5")
   assert.deepEqual(await run(readTimes), ['2026-03-01T00:00:00.000Z'])
   // Browser-tab visibility changes independently of the workbench pane.
   await run("document.querySelector('.timeline-latest').click()")
   await wait("!count() && c.scrollHeight-c.clientHeight-c.scrollTop < 2")
   await run("Object.defineProperty(document, 'hidden', { configurable:true, value:true }); document.dispatchEvent(new Event('visibilitychange'))")
   await run("localStorage.removeItem('shadow.reply-reads.v1:'+JSON.stringify(['a','web:chat-one'])); window.dispatchEvent(new StorageEvent('storage'))")
   await wait("count()?.startsWith('4')")
   await run("delete document.hidden; document.dispatchEvent(new Event('visibilitychange'))")
   await wait("count()?.startsWith('3') && Math.abs(divider()?.getBoundingClientRect().top-c.getBoundingClientRect().top-12) < 5")
   assert.deepEqual(await run(readTimes), ['2026-03-01T00:00:00.000Z'])
   // Another owner device advanced while we were reading. Update the count,
   // not the position. Then simulate a stale history missing the next target.
   await run(\`const position=c.scrollTop; const pushRead=(minute, last)=>{
     const times=Array.from({length:last+1},(_,i)=>'2026-03-01T00:0'+i+':00.000Z');
     window.__summaryLive.projectionSnapshot({event:'snapshot',revision:'read-'+minute+'-'+last,
       data:{sessions:[{sessionId:'web:chat-one',mode:'session',finalReplyTimes:times,readThrough:times[minute]}]}})
   }; pushRead(2,3)\`);
   await wait("count()?.startsWith('1')")
   assert.ok(await run('Math.abs(c.scrollTop-position)<2'))
   await run("document.querySelector('.timeline-latest').click()")
   await wait("!count() && c.scrollHeight-c.clientHeight-c.scrollTop < 2")
   await run('window.__setVisible(false); pushRead(3,4)')
   await wait("count()?.startsWith('1')")
   await run('window.__setVisible(true)')
   await run('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))')
   await run('pushRead(4,4)')
   await wait("!document.querySelector('.timeline-latest')")
   console.log('TIMELINE_SMOKE_OK');
   return;
 }
 if (process.env.SCENARIO === 'streaming') {
   const exercise = ${JSON.stringify(`((__name) => (${exerciseStream.toString()})())(fn => fn)`)};
   await run(exercise);
   win.setContentSize(390, 820);
   await new Promise(resolve=>{win.webContents.once('did-finish-load',resolve);win.reload()});
   await wait("document.body.innerText.includes('Current message 29') && document.querySelector('.chat-history').getAttribute('aria-busy')==='false'");
   await run(exercise);
   console.log('TIMELINE_SMOKE_OK');
   return;
 }
 await run("const c=document.querySelector('.chat-messages'); c.scrollTop=60; c.dispatchEvent(new Event('scroll'))");
 await wait("document.body.innerText.includes('Current message 0.') && document.querySelector('.chat-history').getAttribute('aria-busy')==='true'");
 await run("window.captureAnchor=()=>{const c=document.querySelector('.chat-messages'); window.anchor=[...c.querySelectorAll('.chat-message-entry')].find(x=>x.getBoundingClientRect().bottom>c.getBoundingClientRect().top); if(!window.anchor) throw Error('No visible row at '+c.scrollTop); window.anchorKey=window.anchor.dataset.timelineKey; window.anchorY=anchor.getBoundingClientRect().top}; captureAnchor()");
 await wait("document.body.innerText.includes('Old one message 19') && document.querySelector('.chat-history').getAttribute('aria-busy')==='false'");
 assert.equal(await run("document.body.innerText.includes('Current message 29')"),false);
 assert.equal(await run("anchor.dataset.timelineKey===anchorKey && anchor.isConnected"),true);
 assert.ok(Math.abs(await run("anchor.getBoundingClientRect().top-anchorY"))<2);
 assert.deepEqual(await run("[...document.querySelectorAll('[data-history-boundary]')].map(x=>x.dataset.historyBoundary)"),[]);
 // Search reasoning inside a collapsed current tool group after lazy prepend.
 await run("document.querySelector('.reference-composer').dispatchEvent(new KeyboardEvent('keydown',{key:'f',ctrlKey:true,bubbles:true,cancelable:true}))");
 await wait("!!document.querySelector('.conversation-search input')");
 await run("const input=document.querySelector('.conversation-search input'); input.value='Unique-current-tool-search-result'; input.dispatchEvent(new Event('input',{bubbles:true}))");
 await wait("document.querySelector('.search-count')?.textContent==='1 / 1' && CSS.highlights.get('shadow-conversation-active')?.size>0");
 assert.equal(await run("document.querySelector('.tool-entry.reasoning-item')?.open"),true);
 assert.equal(await run("[...document.querySelectorAll('.tool-entry')].find(x=>x.textContent.includes('first tool'))?.open"),false);
 await run("document.querySelector('.conversation-search input').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))");
 await wait("!document.querySelector('.conversation-search')");
 await run("const scroller=document.querySelector('.chat-messages');scroller.scrollTop=60; scroller.dispatchEvent(new Event('scroll'))");
 // Move during the pending prepend, and invalidate live history before it resolves.
 await wait("document.querySelector('.chat-history').getAttribute('aria-busy')==='true' && document.body.innerText.includes('Old one message 0.')");
 await run("scroller.scrollTop-=30; captureAnchor(); fetch('/fixture-rollover').then(()=>window.__chatLive.event({requestId:'roll',payload:{event:'turn_finished',done:true,status:'completed',turnId:'roll'}}))");
 await wait("document.body.innerText.includes('Old zero message 19') && document.querySelector('.chat-history').getAttribute('aria-busy')==='false'");
 assert.equal(await run("document.body.innerText.includes('Current message 29')"),false);
 assert.equal(await run("anchor.dataset.timelineKey===anchorKey && anchor.isConnected"),true);
 assert.ok(Math.abs(await run("anchor.getBoundingClientRect().top-anchorY"))<2);
 assert.deepEqual(await run("[...document.querySelectorAll('[data-history-boundary]')].map(x=>x.dataset.historyBoundary)"),[]);
 assert.equal(await run("document.querySelector('.compaction-summary-title')?.textContent"),'Previous Conversation Summary');
 assert.equal(await run("!!document.querySelector('.timeline-latest')"),true);
 assert.equal(await run("document.querySelector('.reference-composer').getAttribute('aria-disabled') === 'true'"),false);
 await run("document.querySelector('.timeline-latest').click()");
 await wait("!document.querySelector('.timeline-latest') && document.body.innerText.includes('New live answer')");
 assert.equal(await run("document.querySelector('.compaction-summary-title')?.textContent"),'Previous Conversation Summary');
 assert.equal(await run("document.querySelector('[data-event-id=handoff-fixture] strong')?.textContent"),'Recorded handoff transition');
 assert.ok(await run("(()=>{const c=document.querySelector('.chat-messages');return c.scrollHeight-c.scrollTop-c.clientHeight<2})()"));
 await run("fetch('/fixture-append').then(()=>window.__chatLive.event({requestId:'append',payload:{event:'turn_finished',done:true,status:'completed',turnId:'append'}}))");
 await wait("document.body.innerText.includes('Latest live message 19')");
 await delay(80);
 assert.ok(await run("(()=>{const c=document.querySelector('.chat-messages');return c.scrollHeight-c.scrollTop-c.clientHeight<2})()"));
 assert.equal(await run("document.querySelectorAll('[data-history-boundary]').length"),0);
 // Reopening after sleep compaction starts from the persisted handoff, but
 // automatically seeds recent history above it without a boundary control.
 await run("fetch('/fixture-sleep')");
 await new Promise(resolve=>{win.webContents.once('did-finish-load',resolve);win.reload()});
 await wait("document.body.innerText.includes('Current message 29') && document.querySelector('.compaction-summary') && document.querySelector('.chat-history').getAttribute('aria-busy')==='false'");
 assert.equal(await run("document.querySelectorAll('[data-history-boundary]').length"),0);
 assert.equal(await run("!!document.querySelector('.timeline-latest')"),false);
 assert.equal(await run("(()=>{const rows=[...document.querySelectorAll('.chat-message-entry')];return rows.findIndex(x=>x.textContent.includes('Current message 29')) < rows.findIndex(x=>x.querySelector('.compaction-summary'))})()"),true);
 console.log('TIMELINE_SMOKE_OK');
 }finally{win.destroy()}
}
main().then(()=>app.exit(0),e=>{console.error(e);app.exit(1)});
`;
