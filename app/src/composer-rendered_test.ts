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
import { Hono } from 'hono'
import { getRequestListener } from '@hono/node-server'
import { registerAudioRoutes } from '../../src/audio-cpp/routes.ts'
import { AudioCppService } from '../../src/audio-cpp/service.ts'
import vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'

const root = fileURLToPath(new URL('../..', import.meta.url))
const desktopRequire = createRequire(new URL('../../desktop/package.json', import.meta.url))
const { build } = desktopRequire('esbuild') as typeof import('esbuild')

for (const mode of ['member', 'voice', 'realtime', 'photos', 'composer', 'follow-up']) test(mode === 'member' ? 'team member is read-only except for Stop and a pending user answer'
  : mode === 'follow-up' ? 'selected project follow-up appends safely without sending'
  : mode === 'photos' ? 'rendered photo uploads: standard, original, cancel and safe retry'
  : mode === 'realtime' ? 'Realtime Agent sends only text and stops only its own request'
  : mode === 'voice' ? 'final voice transcript sends plain text only to the active session'
  : 'rendered composer distinguishes queue actions and routes custom question answers with attachments', {
  timeout: 90_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'Electron requires a display server.' : false,
}, async t => {
  const voice = mode === 'voice'
  const directory = resolve(root, '.test-artifacts', `composer-${randomUUID()}`)
  await mkdir(directory, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }))
  const audio = new AudioCppService(directory)
  const project = new Hono(), api = new Hono()
  const routes = registerAudioRoutes(project, audio, directory, () => true, { localInferenceAllowed: false })
  t.after(() => routes.close())
  api.route('/projects/fixture', project)
  let transcriptions = 0
  api.post('/v1/audio/transcriptions', async c => {
    const body = await c.req.formData(), file = body.get('file')
    if (body.get('model') !== 'test-asr' || !(file instanceof File) || (await file.slice(0, 4).text()) !== 'RIFF') return c.text('invalid input', 400)
    transcriptions++
    return c.json({ text: '语音转写结果' })
  })
  const server = await createServer({
    configFile: false, root: resolve(root, 'app'), logLevel: 'error', cacheDir: resolve(directory, 'vite-cache'),
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{
      name: 'synthetic-composer', enforce: 'pre',
      resolveId: id => (voice || mode === 'realtime') && id === '../audio-input' ? '\0fixture-mic' : id === '/composer-fixture.ts' ? '\0composer-fixture' : undefined,
      load(id) {
        if (id === '\0fixture-mic') return `export * from '/src/audio-input.ts';
          import {pcmWav} from '/src/audio-input.ts';
          export function prepareMicrophone() { return { cancel(){} } }
          export async function recordMicrophone(signal, options) {
            if (options.streamOnly) window.__composerFixture.speak = () => {
              options.onSamples(Float32Array.from({length:16000}, (_,i) => .2*Math.sin(i*(.07+.03*Math.sin(i/2000)))),16000);
              options.onSamples(new Float32Array(16000),16000);
            };
            const pcm = Float32Array.from({length:3200}, (_, i) => 0.1 * Math.sin(i / 10));
            return {stop:async()=>pcmWav(pcm,16000), cancel(){}};
          }`
        if (id.replaceAll('\\', '/').endsWith('/components/files/FileWorkbench.vue')) {
          return `<template><main style="display:flex;flex:1;min-height:0;flex-direction:column"><slot/><slot name="composer"/></main></template>
            <script setup>defineExpose({showConversation(){},openLinkedFile(){}})</script>`
        }
        if (id.replaceAll('\\', '/').includes('/components/') && id.endsWith('.vue')
          && !(mode === 'member' && ['SessionMessageDisclosure', 'MessagePreviewCard', 'MarkdownContent', 'MessageTimestamp'].some(name => id.endsWith(`/${name}.vue`)))
          && !['ProjectConversation', 'ChatWorkspace', 'ChatTab', 'ComposeFirst', 'ComposeProjects', 'ComposeModelSelector', 'ComposeWorkspaces', 'DraftHeading', 'MessageComposer', 'ReferenceComposer', 'HoverInfo', 'YieldQuestion', 'ComposerPopover', 'OverlayTransition', 'SlashCommandMenu', 'SessionReferenceMenu', 'AudioSetupButton', 'AudioInputSettings', 'UiSelect', 'ComposerAttachments', 'MessageAttachments', 'ModelSelector', 'ReasoningControls', 'MobileSheet'].some(name => id.endsWith(`/${name}.vue`))) {
          return '<template><span/></template><script setup>defineExpose({dismiss(){},show(){},rename(){},showDetails(){}})</script>'
        }
        if (id !== '\0composer-fixture') return
        return `import 'uno.css'; import '/src/styles.css';
          import {createResourceApp as createApp} from '/src/stores/app.ts'; import {h, ref} from 'vue';
          import { createRouter, createMemoryHistory } from 'vue-router';
          import { provideMobileChrome } from '/src/composables/useMobileChrome.ts';
          import { provideModelSelection } from '/src/model-selection.ts';
          import AudioInputSettings from '/src/components/AudioInputSettings.vue';
          import ComposeFirst from '/src/components/ComposeFirst.vue';
          import ChatTab from '/src/components/ChatTab.vue';
          import ProjectConversation from '/src/components/ProjectConversation.vue';
          import YieldQuestion from '/src/components/YieldQuestion.vue';
          const sessionId = 'web:chat-composer-fixture';
          const qqId = 'bot:fixture:bot:qq:group%3Afixture';
          const channelIds = [qqId, 'bot:fixture:bot:discord:fixture', 'bot:fixture:bot:feishu:fixture', 'discord:legacy', 'feishu:legacy'];
          const selectedSession = ref(sessionId);
          const view = ref();
          const dedicated = ref(false), audioSettings = ref(false);
          const first = ref(false), text = ref(''), target = ref(), files = ref([]);
          const fixture = {firstMessages:[], showFirst() {first.value=true;}, sent:[], answers:[], uploads:[], patches:[], configs:{}, question:null, reject:false, rejectSettings:false, sequence:0,
            get config() {return this.configs[selectedSession.value] ??= {};},
            state:() => ${mode === 'follow-up'} ? view.value.$.setupState.workspace.$.setupState.primary.$.setupState : view.value.$.setupState,
            followUp:(id,text) => view.value.appendFollowUp(id,text),
            navigate:target => router.replace(target),
            audioSettings:visible => {audioSettings.value=visible;},
            showDedicated:() => {dedicated.value=true;},
            showQQ:() => {fixture.question=null; selectedSession.value=qqId;},
            showChannel:id => {fixture.question=null; selectedSession.value=id;},
            showWeb:() => {selectedSession.value=sessionId;},
            reset() {const state=this.state(); state.requestControls.clear(); state.streaming=false; state.sessionStages={[sessionId]:'idle'}; state.currentWorkdir={kind:'local',displayPath:'C:\\\\fixture',available:true};},
            ask(kind='decision') {
              this.reset();
              this.question={id:'question-' + (++this.sequence),sessionId,question:'Which approach should I use?',
                recipient:{kind:'user',sessionId},createdAt:new Date().toISOString(),deadline:null,
                ...(kind === 'input' ? {kind,origin:{physicalId:'fixture-0',toolCallId:'ask'}}
                  : {options:['Minimal change','Full refactor'],defaultOption:'Minimal change'})};
              this.state().sessionStages={[sessionId]:'waiting'};
            }};
          const nativeFetch=window.fetch.bind(window);
          window.fetch=async (input, init={}) => {
            const url=new URL(String(input),location.origin);
            if (!url.pathname.includes('/api/')) return nativeFetch(input,init);
            const json=(data,status=200) => Promise.resolve(Response.json(data,{status}));
            if (${voice} && url.pathname.includes('/api/audio/')) {
              if (url.pathname.endsWith('/status')) await new Promise(resolve => setTimeout(resolve, 120));
              return nativeFetch(input,init);
            }
            if (url.pathname.endsWith('/audio/status')) return json({asr:{ready:true,route:'local'},tts:{ready:false,route:'local'}})
            if (url.pathname.endsWith('/folders')) return json({folders:Array.from({length:12},(_,i)=>({
              name:i?'Repository '+i:'Shadow',id:'repo-'+i,createdAt:'2026-01-01',path:'/synthetic/workspaces/'+(i?'repo-'+i:'shadow'),
              ...(i?{}:{kind:'remote',identity:{version:1,rootId:'a'.repeat(64),ancestorIds:[]},
                workdir:{version:2,nodeId:'12345678-1234-1234-1234-123456789abc',workdirId:'remote'}}),
            }))});
            if (url.pathname.endsWith('/cancel')) { fixture.cancel=JSON.parse(init.body); return json({sessionId,status:'idle'}); }
            if (url.pathname.endsWith('/summary') && ${mode === 'member'} && !fixture.loaded) {
              await new Promise(resolve => {fixture.load=resolve}); fixture.loaded=true;
            }
            if (url.pathname.endsWith('/summary')) return json({nodes:[],sessions:[
              {sessionId,mode:'session',segmentIndex:0,label:'Composer fixture',...(${mode === 'member'} ? {teamParentSessionId:'web:chat-lead'} : {})},
              ...(${mode === 'member'} ? [{sessionId:'web:chat-lead',mode:'session',createdBySessionId:'web:chat-old',title:'Lead'}] : []),
              ...channelIds.map(id=>({sessionId:id,mode:'session',segmentIndex:0,label:'Channel fixture',inferenceOverrides:fixture.configs[id] ?? {},
                inferenceDefaults:{model:'gpt-agent@fixture',thinking:{type:'enabled'},reasoningEffort:'low',contextWindow:400000}})),
            ]});
            if (url.pathname.endsWith('/config') && init.method === 'PATCH') {
              const key=decodeURIComponent(url.pathname.split('/').at(-2));
              const patch=JSON.parse(init.body);fixture.patches.push({key,patch});
              if (fixture.rejectSettings) return json({error:'Synthetic settings conflict'},409);
              const config=fixture.configs[key] ??= {};
              for (const [name,value] of Object.entries(patch)) {if(value===null) delete config[name];else config[name]=value;}
              return json({key,config});
            }
            if (url.pathname.includes('/bot-package/reviews/')) return json({projectId:'fixture',reviews:[]});
            if (url.pathname.endsWith('/stages')) return json({activity:{[sessionId]:fixture.running ? {stage:'llm',activeRequestId:'running'} : {stage:fixture.question?'waiting':'idle'}}});
            if (url.pathname.endsWith('/ask')) {
              if (init.method === 'POST') {
                const body=JSON.parse(init.body); fixture.answers.push(body);
                if (fixture.reject) return json({message:'Synthetic answer conflict'},409);
                const answer={requestId:body.requestId,answeredBy:'user',answeredAt:new Date().toISOString(),
                  ...(body.text !== undefined ? {text:body.text} : {option:body.customText ?? body.option,...(body.customText !== undefined ? {custom:true}: {})}),
                  ...(body.media ? {media:body.media}: {})};
                fixture.question=null;
                return json({answer});
              }
              return json({request:fixture.question});
            }
            if (url.pathname.endsWith('/upload')) {
              const file=init.body.get('file'); fixture.uploads.push(file.name); fixture.uploadedText=await file.text();
              return json({path:'C:\\\\fixture\\\\uploads\\\\' + file.name});
            }
            if (url.pathname.endsWith('/send')) {
              const body=JSON.parse(init.body); fixture.sent.push(body);
              if (fixture.reject) return json({error:'rejected'},409);
              if (fixture.delaySend) await new Promise(resolve=>{fixture.releaseSend=resolve});
              return json({chatId:body.chatId,requestId:'turn-' + fixture.sent.length});
            }
            if (url.pathname.endsWith('/chat/session')) {
              const history={history:[],decisionRecords:[],commandResults:[],systemPrompt:'',tools:[]};
              return json(${mode === 'follow-up' || mode === 'member'} ? {revision:'a'.repeat(64),data:{...history,chatId:url.searchParams.get('chatId'),
                currentPhysicalId:'fixture-0',previousPhysicalId:null,segmentIndex:0}} : history);
            }
            return json({sessionId,segmentIndex:0,messages:[],decisionRecords:[],commandResults:[],workdir:{kind:'local',displayPath:'C:\\\\fixture',available:true}});
          };
          const router=createRouter({history:createMemoryHistory(),routes:[{path:'/chat/:projectId/:sessionId?',name:'chat',component:{render:() => null}}]});
          await router.push('/chat/fixture/' + sessionId);
          const app=createApp({setup() {
            provideMobileChrome();
            provideModelSelection({current:ref('gpt-project@fixture'),defaultReasoning:ref({reasoningEffort:'medium'}),
              options:ref(['gpt-agent@fixture','gpt-override@fixture']),disabled:ref(false),loading:ref(false),error:ref(''),
              select:async()=>{throw new Error('Conversation controls must not change project defaults');}});
            return () => first.value
              ? h(ComposeFirst,{ref:view,apiBase:location.origin,active:true,busy:false,error:'',currentProjectId:'fixture',
                  projects:[{id:'fixture',name:'Default'},...Array.from({length:7},(_,i)=>({id:'other'+i,name:'Project '+i}))],
                  settings:{model:'gpt-5.4@fixture',reasoningEffort:'high'},
                  modelValue:text.value,'onUpdate:modelValue':v=>text.value=v,files:files.value,'onUpdate:files':v=>files.value=v,
                  target:target.value,'onUpdate:target':v=>target.value=v,onSubmit:v=>fixture.firstMessages.push([v.projectId,text.value])})
              : audioSettings.value
              ? h(AudioInputSettings,{apiBase:location.origin,projects:[{id:'fixture',name:'Fixture'}]})
              : dedicated.value
              ? h(YieldQuestion,{sessionId,apiBase:location.origin + '/projects/fixture',active:true,stage:'waiting',canAnswer:true})
              : ${mode === 'follow-up'}
              ? h(ProjectConversation,{ref:view,visible:true,selectedOwner:true,keyboardActive:true,projectName:'Fixture',projectId:'fixture',sessionId,apiBase:location.origin + '/projects/fixture'})
              : h(ChatTab,{key:selectedSession.value,ref:view,managed:true,onNavigate:id=>{selectedSession.value=id;},projectId:'fixture',sessionId:selectedSession.value,apiBase:location.origin + '/projects/fixture'});
          }});
          app.provide(Symbol.for('shadow.live-client-pool'),{observeHost:(_base, callback) => { callback({phase:'live'}); return () => {}; },client:() => ({subscribe:() => ({ready:async()=>{},close(){}})}),dispose(){}});
          app.use(router).mount('#app');
          window.__composerFixture=fixture;`
      },
      configureServer(server) {
        const listen = getRequestListener(api.fetch)
        if (voice) server.middlewares.use((req, res, next) => {
          if (req.url?.startsWith('/projects/fixture/api/audio/') || req.url === '/v1/audio/transcriptions') return listen(req, res)
          next()
        })
        server.middlewares.use((request, response, next) => {
          if (request.url !== '/__composer') return next()
          response.setHeader('Content-Type', 'text/html')
          response.end('<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="app" style="height:100dvh;display:flex"></div><script type="module" src="/composer-fixture.ts"></script></body></html>')
        })
      },
    }, vue(), UnoCSS({ configFile: resolve(root, 'app', 'unocss.config.ts') })],
    server: { host: '127.0.0.1', port: 0 },
  })
  await server.listen()
  t.after(() => server.close())
  if (voice) await audio.configureRemote('asr', { model: 'test-asr', baseUrl: new URL('/v1', server.resolvedUrls!.local[0]).href })
  await build({
    ...(mode === 'member' || mode === 'realtime' ? { stdin: { contents: memberSmoke.replace('/* realtime */', mode === 'realtime' ? realtimeExercise : '') } } : {
      entryPoints: [resolve(root, 'desktop', 'tests', 'fixtures', 'composer-smoke.ts')],
    }),
    outfile: resolve(directory, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs',
    target: 'node24', external: ['electron'], logLevel: 'silent',
  })
  const env: NodeJS.ProcessEnv = { FOLLOW_UP_ONLY: mode === 'follow-up' ? '1' : '0', PHOTO_ONLY: mode === 'photos' ? '1' : '0', VOICE_ONLY: voice ? '1' : '0', COMPOSER_SMOKE_URL: server.resolvedUrls!.local[0], COMPOSER_SCREENSHOTS: process.env.COMPOSER_SCREENSHOTS }
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'Path', 'ComSpec', 'PATHEXT', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'TEMP', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) env[key] = directory
  const child = spawn(desktopRequire('electron') as string, [resolve(directory, 'main.cjs')], { cwd: directory, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk })
  const timer = setTimeout(() => child.kill(), 75_000)
  t.after(() => { clearTimeout(timer); if (child.exitCode === null) child.kill() })
  const [code] = await once(child, 'close')
  assert.equal(code, 0, output)
  assert.match(output, /COMPOSER_SMOKE_OK/)
  if (voice) assert.equal(transcriptions, 6, 'four manual recordings plus two dictation segments')
})

const realtimeExercise = `
    {
      await wait(()=>window.__composerFixture?.state()?.mounted && !window.__composerFixture.state().loadingHistory, 'chat mounted')
      const f=window.__composerFixture, s=f.state(), id=s.activeSessionId
      document.hasFocus=()=>true
      Object.defineProperty(document,'hidden',{value:false})
      f.reset()
      const capture=new AbortController()
      const say=text=>s.composer.$.setupState.audio.$emit('realtimeText',text,id,capture.signal)
      s.inputText='/keep'
      s.pendingDraftSettings={model:'other'}
      s.sessionStages={[id]:'llm'}
      let ordinaryStops=0
      s.requestControls.set(id,{state:{phase:'active',requestId:'ordinary'},stop:()=>{ordinaryStops++}})
      const key='shadow.audio.realtime:'+location.origin+'/projects/fixture'
      localStorage.setItem(key,'true'); window.dispatchEvent(new StorageEvent('storage',{key}))
      await wait(()=>el('.realtime-button:not(:disabled)'), 'voice opt-in')
      await s.composer.$.setupState.audio.$.setupState.toggleContinuous({button:0,isTrusted:true},true)
      await wait(()=>el('.realtime-button[aria-pressed=true] .i-lucide-mic-off'), 'distinct microphone stop')
      say('busy'); check(s.composerError && !f.sent.length,'busy')
      check(el('.composer-stop:not(:disabled)'), 'ordinary stop remains available while listening')
      el('.realtime-button').click()
      await wait(()=>el('.realtime-button[aria-pressed=false]'), 'microphone stopped')
      check(!ordinaryStops && !f.cancel,'voice stop ignores ordinary request')
      el('.composer-stop').click(); check(ordinaryStops===1,'ordinary stop targets ordinary request')
      f.reset(); say('/help'); check(s.composerError && !f.sent.length,'slash')
      s.sendRealtimeText('wrong','web:chat-other',capture.signal); check(!f.sent.length,'wrong chat')
      f.reject=true; say('hello')
      await wait(()=>f.sent.length===1 && !s.submissionBusy,'rejection')
      const body=f.sent[0]
      check(body.realtime===true && body.delivery==='realtime' && body.content==='hello' && body.chatId==='chat-composer-fixture' && Object.keys(body).length===6,'text-only payload')
      check(s.composerError && s.inputText==='/keep' && s.pendingDraftSettings.model==='other','preserve draft')
      check(!s.canResend && s.messages.at(-1)?.realtime,'optimistic marker')
      s.retryLastRequest(); s.resendLastMessage(); await s.retryDelivery(s.messages.at(-1))
      check(f.sent.length===1,'no ordinary retries')
      s.messages=s.collapseHistory([{role:'user',content:'from history',realtime:true}]); check(!s.canResend,'history marker')
      f.reject=false; f.delaySend=true; say('new')
      await wait(()=>!!f.releaseSend,'admission pending')
      say('busy again'); check(f.sent.length===2,'no guidance')
      capture.abort(); check(!f.cancel,'wait for identity'); f.releaseSend()
      await wait(()=>f.cancel?.requestId==='turn-2','stop matching request')
      check(s.inputText==='/keep' && s.pendingDraftSettings.model==='other','draft after success')
      f.reset(); f.cancel=null; f.releaseSend=null
      const switching=new AbortController()
      s.sendRealtimeText('old session',id,switching.signal)
      await wait(()=>!!f.releaseSend,'pending on navigation')
      let unrelated=0
      s.requestControls.set(id,{state:{phase:'active',requestId:'unrelated'},stop:()=>{unrelated++}})
      s.resetConversation(); switching.abort(); f.releaseSend()
      await wait(()=>f.cancel?.requestId==='turn-3','navigation cancels original request by receipt')
      check(unrelated===0 && s.messages.length===0,'late receipt does not touch next chat')
      return 'done'
    }
`

const memberSmoke = `
const { app, BrowserWindow } = require('electron')
app.setPath('userData', require('node:path').join(process.cwd(), 'profile'))
app.whenReady().then(async () => {
  const win = new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false,offscreen:true}})
  await win.loadURL(new URL('__composer', process.env.COMPOSER_SMOKE_URL).href)
  const result = await win.webContents.executeJavaScript('(' + exercise.toString() + ')()')
  if (result !== 'done') throw Error(result)
  console.log('COMPOSER_SMOKE_OK'); app.exit(0)
}).catch(error => {console.error(error); app.exit(1)})
async function exercise() {
  const el = selector => document.querySelector(selector)
  const check = (ok, label) => { if (!ok) throw Error(label + ': ' + document.body.innerText) }
  const wait = async (test,label) => {
    for (let i=0; i<250; ++i) { if (test()) return; await new Promise(r=>setTimeout(r,20)) }
    check(false,label)
  }
  try {
    /* realtime */
    await wait(()=>window.__composerFixture?.load, 'cold start')
    const f=window.__composerFixture, s=f.state(), id=s.activeSessionId
    await s.sendMessage('cold'); check(!el('.composer-input') && !f.sent.length, 'unresolved ID')
    f.load()
    await wait(()=>s.mounted && !s.loadingHistory && el('.member-footer button'), 'read-only footer')
    s.messages=s.collapseHistory([
      {role:'user',content:[{type:'text',text:'<sender id="web:chat-lead" source="session" />'},
        {type:'text',text:'Delegation team:'+'a'.repeat(64)+'. Use call for leaf work, not asynchronous delegation during this assignment. Finish with report({content, success}); no duplicate message.\\nCheck the evidence.'}]},
      {role:'assistant',tool_calls:[{id:'report-1',function:{name:'report',arguments:'{"content":"Verified."}'}}]},
      {role:'tool',name:'report',content:'Final result accepted.',tool_call_id:'report-1'},
      {role:'assistant',content:'Verified.'},
    ])
    await wait(()=>el('.team-report-status[data-status="submitted"]') && el('.session-message .markdown-body'), 'work log')
    check(el('.session-message').textContent.includes('Lead') && el('.session-message').textContent.includes('Check the evidence.') && !el('.session-message').textContent.includes('Delegation team:'), 'assignment body')
    check(s.messages[0].content.startsWith('Delegation team:'), 'source retained')
    s.sessionRecoveries={[id]:{id:'recovery'}}
    await s.appendDraft('not allowed'); await s.sendMessage('direct'); await s.sendMessage('queued',{queue:true})
    await s.resumeCurrentRequest(); s.retryLastRequest(); s.sendTranscript('voice')
    check(!s.inputText && !s.canQuoteSelection && !s.sendNow && !el('.composer-input,.resume-button,.retry-btn,.resend-btn,.send-now,.dictation-button'), 'ordinary controls')
    f.running=true; await s.refreshSessionActivity()
    await wait(()=>el('.member-footer .i-lucide-square'), 'stop')
    el('.member-footer .i-lucide-square').closest('button').click()
    await wait(()=>f.cancel?.requestId==='running', 'cancel identity')
    f.running=false; await s.refreshSessionActivity(); f.ask('input')
    await wait(()=>el('.composer-reply-context'), 'answer editor')
    s.inputText='answer'; await s.sendMessage(undefined,{queue:true}); check(!f.answers.length,'queue')
    await s.sendMessage(); await wait(()=>f.answers[0]?.text==='answer' && !el('.composer-input'), 'structured response')
    const rows=s.allSessions; s.allSessions=[]; await s.sendMessage('missing'); check(!s.canStartTurn,'missing')
    s.allSessions=rows; await wait(()=>el('.member-footer button'),'restored')
    el('.member-footer button').click()
    await wait(()=>f.state().activeSessionId==='web:chat-lead' && el('.composer-input'),'legacy peer writable')
    const peer=f.state()
    peer.activeSessionId=id; await peer.sendMessage('mismatched'); check(!peer.canStartTurn,'switched session')
    check(!f.sent.length,'no direct turns'); return 'done'
  } catch(error) { return String(error) }
}`
