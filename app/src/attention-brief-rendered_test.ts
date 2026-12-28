import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'
import { createServer } from 'vite'
import { attentionBriefSchema } from '../../src/projects/attention-brief.ts'

const root = fileURLToPath(new URL('../..', import.meta.url))
const desktopRequire = createRequire(new URL('../../desktop/package.json', import.meta.url))
const sessionId = 'web:chat-shared'
const at = new Date().toISOString()
const projects = ['a', 'b', 'c'].map(id => ({ id, name: ({a:'Shadow', b:'旅行手记', c:'Studio'})[id] ?? id, createdAt: at }))

// Project C returns a structurally valid brief for a different project.
function brief(id: string) {
  return attentionBriefSchema.parse({
    projectId: id === 'c' ? 'other' : id, partial: false,
    items: [{
      id: 'topic:one', kind: 'topic', state: 'in_progress', at, version: 'a'.repeat(64), sessionIds: [sessionId],
      title: id === 'c' ? 'Wrong project' : `Release ${id}`,
      markdown: `**Progress ${id}**\n\nReference: ${'x'.repeat(120)}`,
    }],
  })
}

const fixture = `
  import {createResourceApp} from '/src/stores/app.ts'
  import {useLiveTransportStore} from '/src/stores/live.ts'
  import {h} from 'vue'
  import {createRouter,createMemoryHistory} from 'vue-router'
  import Workspace from '/src/components/ProjectsWorkspace.vue'
  import {setLocalePreference} from '/src/i18n.ts'
  import '/src/styles.css'
  import 'virtual:uno.css'
  setLocalePreference('en')
  window.chinese=()=>setLocalePreference('zh-CN')
  const router=createRouter({history:createMemoryHistory(),routes:Object.entries({
    projects:'/projects',attention:'/attention',chat:'/projects/:projectId/chat/:sessionId?',
    'project-board':'/projects/:projectId/board','project-workflows':'/projects/:projectId/workflows',
    'project-settings':'/projects/:projectId/settings/:section?',agents:'/projects/:projectId/agents',
    settings:'/settings/:section?',usage:'/usage'
  }).map(([name,path])=>({name,path,component:{render:()=>null}}))})
  const app=createResourceApp({render:()=>h(Workspace,{apiBase:location.origin,visible:true})})
  const listeners=new Set()
  window.invalidateHome=()=>{for(const observer of listeners)observer.event({payload:{event:'invalidate',changes:['metadata']}})}
  useLiveTransportStore(app.config.globalProperties.$pinia).pool={
    onDispose:()=>()=>{},observeHost:(_base,callback)=>{callback({phase:'live'});return()=>{}},
    client:()=>({subscribe:(topic,observer)=>{
      if(topic.kind==='sessions' && topic.projectId==='a')listeners.add(observer)
      return {close(){listeners.delete(observer)},ready:async()=>{}}
    }})
  }
  const fetchOriginal = window.fetch.bind(window)
  window.fetch=async (...args)=>{
    const response=await fetchOriginal(...args)
    if(window.changeBrief==='pictures' && response.url.endsWith('/api/work/briefing')){
      const projectId=response.url.split('/projects/')[1].split('/')[0]
      const items=projectId==='a'?[{...(await response.json()).items[0], id:'request:choice',kind:'request',state:'waiting',title:'选择关注界面',markdown:'哪一种更适合你？',previews:['uploads/a.png','uploads/b.png']}]:[]
      return Response.json({projectId,items,partial:false})
    }
    if(window.changeBrief==='edition' && response.url.endsWith('/api/work/briefing')){
      const projectId = response.url.split('/projects/')[1].split('/')[0]
      if(projectId==='c')return Response.json({projectId,items:[],partial:false})
      const first=(await response.json()).items[0]
      const articles=projectId==='a'?[
        ['多图发送失败，怎么重试？','三张图片中有一张上传失败。建议保留已上传的两张、原顺序和配文，只重传失败的那一张。第二次上传仍然失败，要保留整条草稿，还是允许跳过这张图？','blocked'],
        ['横屏时，关闭按钮还会被挡住吗？','预览页已调整顶部安全距离，等你在手机上确认效果。','reported_complete'],
        ['别忘了弱网测试','断网再恢复，确认重试不会发出两份。','in_progress'],
        ['按住说话，松开发送','桌面快捷键已经接通，手机端还需要验证误触。','in_progress']
      ]:[
        ['第一卷胶片里的冬日海岸','从清晨的码头到傍晚的鱼市，选出了六张照片作为开篇。','reported_complete'],
        ['声音地图：记录潮水退去的时刻','码头和防波堤的两段录音已经标注了潮位，仍缺少夜间的样本。','in_progress'],
        ['给照片配上手写地名','试印时对照两种纸张，看看细小的笔画能否保留。','in_progress']
      ]
      return Response.json({projectId,partial:false,items:articles.map(([title,markdown,state],index)=>({
        ...first,id:'topic:story'+index,title,markdown,state,
        ...(projectId==='a' && index===1 && !window.hidePassage ? {homeMarkdown:'在 @chat[1] 中，助手报告已调整顶部安全距离。还没有你的真机反馈。\\n\\n::steps[打开预览|转到横屏|检查关闭按钮]\\n::note[试试在横屏下关闭图片，看看按钮是否容易点到。]'} : {}),
        group:projectId==='a'?['移动端','图片预览','弱网测试','语音输入'][index]:'摄影手记',
        ...(projectId==='a' && (index===0 || index===2) ? {kind:'work', id:'work:00000000-0000-0000-0000-00000000000'+index,workKey:'work:00000000-0000-0000-0000-00000000000'+index,sessionIds:index===0?[...first.sessionIds,'web:chat-weak']:['web:chat-weak']} : {})
      }))})
    }
    if(!window.changeBrief || !response.url.endsWith('/projects/b/api/work/briefing'))return response
    const value=await response.json()
    if(window.changeBrief==='removed')value.items=[]
    else Object.assign(value.items[0],{version:'b'.repeat(64),title:'Changed release'})
    return Response.json(value)
  }
  window.routes=[]
  router.afterEach(to=>window.routes.push([to.name,to.params.projectId,to.params.sessionId]))
  await router.push({name:'chat',params:{projectId:'a',sessionId:${JSON.stringify(sessionId)}}})
  app.use(router)
  await router.isReady()
  app.mount('#app')
  window.visible=selector=>Array.from(document.querySelectorAll(selector)).find(el=>el.checkVisibility())
  window.card=id=>visible('.attention-page article.brief-item[data-project-id="'+id+'"]')
  window.panel=()=>visible('.attention-inspector')
  window.seenControl=()=>panel()?.querySelector('.brief-seen')?.textContent.trim()
  window.frames=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))
`

test('Attention aggregates scoped briefs and returns to the owning conversation without sending', {
  timeout: 90_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'Electron requires a display server.' : false,
}, async t => {
  const directory = resolve(root, '.test-artifacts', `attention-${randomUUID()}`)
  await mkdir(directory, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }))
  const requests: { path: string; method: string }[] = []
  const server = await createServer({
    configFile: false, envDir: false, root: resolve(root, 'app'), logLevel: 'error', cacheDir: resolve(directory, 'cache'),
    optimizeDeps: { noDiscovery: true, include: ['vue', 'vue-router', '@vue-flow/core'] },
    server: { host: '127.0.0.1', port: 0 },
    plugins: [vue(), UnoCSS({ configFile: resolve(root, 'app/unocss.config.ts') }), {
      name: 'attention-brief-fixture',
      resolveId: id => id === '/fixture.ts' ? '\0attention-brief-fixture' : undefined,
      load: id => id === '\0attention-brief-fixture' ? fixture : undefined,
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const url = new URL(req.url!, 'http://127.0.0.1')
          const path = url.pathname
          if (path === '/') {
            res.setHeader('Content-Type', 'text/html')
            res.end('<!doctype html><html><body><div id="app"></div><script type="module" src="/fixture.ts"></script></body></html>')
            return
          }
          if (!/^\/(?:projects\/[^/]+\/)?(?:api|debug)\//.test(path)) return next()
          requests.push({ path, method: req.method! })
          const id = path.split('/')[2]!
          const json = (value: unknown) => {
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify(value))
          }
          const history = [{ role: 'assistant', timestamp: at, content: `Original conversation ${id}` }]
          if (path === '/api/projects') return json({ projects })
          if (path.endsWith('/api/work/briefing')) return json(brief(id))
          if (path.endsWith('/api/media')) {
            assert.equal(id, 'a')
            assert.equal(url.searchParams.get('sessionId'), sessionId)
            assert.ok(!url.searchParams.has('chatId'))
            res.setHeader('Content-Type','image/png')
            res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2QAAAAASUVORK5CYII=', 'base64'))
            return
          }
          if (path.endsWith('/api/sessions/summary')) return json({ nodes: [], sessions: id === 'c' ? [] : [
            { projectId: id, sessionId, title: id === 'a' ? '移动端图片上传笔记' : '相册排版', mode: 'session', lastActivityAt: at, lastUserMessageAt: at },
            ...(id === 'a' ? [{projectId:id,sessionId:'web:chat-weak',title:'弱网环境下的附件测试',mode:'session',lastActivityAt:at}] : []),
          ] })
          if (path.endsWith('/api/chat/session')) return json({
            revision: id.repeat(64), historyRevision: id.repeat(64),
            metadataVersions: Object.fromEntries(['systemPrompt', 'tools', 'commandResults', 'decisionRecords'].map(field => [field, 'c'.repeat(64)])),
            data: { chatId: url.searchParams.get('chatId'), currentPhysicalId: `segment-${id}`, previousPhysicalId: null,
              segmentIndex: 0, history, systemPrompt: '', tools: [], commandResults: [], decisionRecords: [] },
          })
          if (decodeURIComponent(path).endsWith(`/api/sessions/${sessionId}`)) return json({ currentPhysicalId: `segment-${id}`, previousPhysicalId: null, messages: history })
          if (path.endsWith('/details')) return json({ sessionId, name: null, workdir: { kind: 'local', displayPath: '/synthetic' }, usage: null, usageScope: 'session', context: { usedTokens: null, windowTokens: null } })
          if (path.endsWith('/api/config')) return json({ agent: { model: 'fixture', workspace: '/synthetic', temperature: 0.5 } })
          if (path.endsWith('/api/work')) return json({ items: [], sessions: [], requests: [], effects: [] })
          if (path.endsWith('/background-tasks')) return json({ sessionId, total: 0, tasks: [] })
          if (path.endsWith('/status')) return json({ state: 'ready' })
          json({ sessions: [], nodes: [], activity: {}, jobs: [], requests: [], messages: [], tools: [], models: ['fixture'], providers: [], folders: [], commands: [], entries: [] })
        })
      },
    }],
  })
  t.after(() => server.close())
  await server.listen()
  const url = server.resolvedUrls?.local[0]
  assert(url)
  const entry = resolve(directory, 'main.cjs')
  await writeFile(entry, `
    const assert=require('node:assert/strict')
    const {app,BrowserWindow}=require('electron')
    const {setTimeout:delay}=require('node:timers/promises')
    const path=require('node:path')
    app.setPath('userData',path.join(process.cwd(),'profile'))
    async function main(){
      await app.whenReady()
      const win=new BrowserWindow({show:false,width:1280,height:850,webPreferences:{sandbox:true,backgroundThrottling:false}})
      const run=s=>win.webContents.executeJavaScript(s)
      const wait=async s=>{
        for(let i=0;i<300;i++){
          if(await run('Boolean('+s+')'))return
          await delay(50)
        }
        throw new Error('Timeout '+s+' '+await run('JSON.stringify(window.routes)+document.body.innerText'))
      }
      const capture=async name=>{
        if(process.env.ATTENTION_SCREENSHOTS && process.env.SHADOW_SESSION_DATA_DIR){
          const file=path.join(process.env.SHADOW_SESSION_DATA_DIR,'attention-'+name+'.png')
          require('node:fs').writeFileSync(file,(await win.webContents.capturePage()).toPNG())
        }
      }
      await win.loadURL(${JSON.stringify(url)})
      await wait('window.visible && visible("button.attention-entry") && document.body.innerText.includes("Original conversation a")')
      await run('visible("button.attention-entry").click()')
      await wait('routes.at(-1)[0]==="attention" && card("a") && card("b")')
      for(const id of ['a','b'])assert.equal(await run('card("'+id+'").querySelector(".brief-title").textContent.includes("Release '+id+'")'),true)
      await run('card("a").querySelector(".brief-title").click()')
      await wait('panel()?.innerText.includes("Progress a") && seenControl()')
      const before=await run('seenControl()')
      await capture('detail')
      await run('panel().querySelector(".brief-seen").click()')
      await wait('!panel() && card("b")')
      assert.equal(await run('card("b").innerText.includes("Progress a")'),false)
      await run('card("b").querySelector(".brief-title").click()')
      await wait('panel()?.innerText.includes("Progress b") && panel().querySelector(".brief-open")')
      assert.equal(await run('seenControl()'),before,'marking A read must not mark B read')
      win.setContentSize(390,844)
      await wait('innerWidth===390 && panel()')
      await run('frames()')
      await capture('narrow-detail')
      assert.equal(await run('visible(".attention-page").textContent.includes("Wrong project") || !!card("c")'),false)
      assert.equal(await run('[document.documentElement,visible(".attention-page"),panel()].every(el=>el.scrollWidth<=el.clientWidth+1 && el.getBoundingClientRect().right<=innerWidth+1)'),true,'mobile overflow')
      await run('window.routes.length=0;panel().querySelector(".brief-open").click()')
      await wait('routes.at(-1)?.[0]==="chat" && document.body.innerText.includes("Original conversation b")')
      assert.deepEqual(await run('routes.at(-1)'),['chat','b',${JSON.stringify(sessionId)}])
      assert.equal(await run('routes.some(([name,id])=>name==="chat" && id!=="b") || document.body.innerText.includes("Original conversation a")'),false)
      win.setContentSize(1280,850)
      await wait('visible("button.attention-entry")')
      await run('visible("button.attention-entry").click()')
      await wait('card("b")')
      await run('card("b").querySelector(".brief-title").click()')
      await wait('visible(".follow-form textarea")')
      await run('const box=visible(".follow-form textarea");box.value="Verify beta on my phone";box.dispatchEvent(new Event("input",{bubbles:true}))')
      await run('window.changeBrief="removed";visible(".follow-form button[type=submit]").click()')
      await wait('visible(".detached-draft textarea")?.value==="Verify beta on my phone"')
      assert.equal(await run('routes.at(-1)[0]'),'attention')
      await run('window.changeBrief="updated";visible(".brief-controls button.btn").click()')
      await wait('visible(".follow-form p[role=alert]") && card("b").innerText.includes("Changed release")')
      await run('panel().querySelector(".inspector-close").click()')
      await wait('!visible(".follow-form textarea")')
      await run('card("b").querySelector(".brief-title").click()')
      await wait('visible(".follow-form button[type=submit]")?.disabled && visible(".follow-form textarea").value==="Verify beta on my phone"')
      await run('visible(".follow-form p[role=alert] button").click()')
      await wait('!visible(".follow-form button[type=submit]").disabled')
      await run('visible(".follow-form button[type=submit]").click()')
      await wait('visible(".composer-input .reference-composer")?.textContent.includes("Verify beta on my phone")')
      assert.deepEqual(await run('routes.at(-1)'),['chat','b',${JSON.stringify(sessionId)}])
      assert.equal(await run('location.href.includes("Verify")'),false)
      await run('window.chinese();window.changeBrief="edition";visible("button.attention-entry").click()')
      await wait('card("a") && !visible(".brief-controls button.btn").disabled && !panel()')
      await run('frames()')
      const count='document.querySelectorAll(".attention-page .brief-item").length'
      await wait(count+'>=3')
      await capture('desktop')
      const leadTitle=await run('visible(".brief-title").textContent')
      assert.deepEqual((await run('Array.from(document.querySelectorAll(".chapter"),e=>e.dataset.project)')).sort(),['a','b'])
      assert.equal(await run('document.querySelectorAll(".prose button[data-chat]").length'),1)
      assert.equal(await run('visible(".prose button").innerText'), '移动端图片上传笔记')
      assert.equal(await run('document.querySelectorAll(".step").length'),3)
      assert.ok(await run('!!visible(".margin .note")'))
      await run('visible(".navigation .jump").click();frames()')
      await wait('visible(".brief-item.located")')
      await run('visible(".reader").scrollTop=0;frames()')
      await run('document.documentElement.classList.remove("dark");frames()')
      await capture('light')
      await run('visible(".brief-item.lead .actions button.primary").click();frames()')
      await wait('visible(".inline-form textarea") && !panel()')
      await capture('inline')
      await run('window.scratch=visible(".inline-form textarea");scratch.value="Stay put";scratch.dispatchEvent(new Event("input",{bubbles:true}));window.hidePassage=true;invalidateHome()')
      await wait('!visible(".prose button[data-chat]") && visible(".inline-form textarea")?.value==="Stay put"')
      await run('window.hidePassage=false;invalidateHome()')
      await wait('!!visible(".prose button[data-chat]")')
      await run('visible(".inline-form .form-actions button[type=button]").click();frames()')
      await run('visible(".brief-item.lead .brief-title").click()')
      await wait('panel() && visible(".brief-item.selected")')
      assert.equal(await run('getComputedStyle(visible(".brief-title")).borderRadius'), '0px')
      await run('frames()')
      await run('window.compose=visible(".follow-form textarea");compose.value="保留草稿。先试一下网络恢复后，只重传失败的那一张。";compose.dispatchEvent(new Event("input",{bubbles:true}));compose.focus();frames()')
      await capture('inspector')
      await run('visible(".inspector-expand").click()')
      await wait('visible(".attention-inspector.fullscreen")')
      await run('visible(".inspector-expand").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))')
      await wait('panel() && !visible(".attention-inspector.fullscreen")')
      await run('visible(".inspector-close").click();frames()')
      await run('visible(".brief-item.lead .actions button:not(.primary)").click()')
      await wait('visible(".attention-inspector.fullscreen")')
      await run('visible(".inspector-close").click();frames()')
      await run('visible(".brief-controls button[aria-label=搜索关注事项]").click();frames()')
      await run('window.enterQuery=value=>{const el=visible(".attention-page input[type=search]");el.value=value;el.dispatchEvent(new Event("input",{bubbles:true}))};enterQuery("手写地名");frames()')
      await wait(count+'===1 && visible(".brief-title").innerText.includes("手写地名")')
      await run('enterQuery("顶部安全距离");frames()')
      await wait(count+'===1 && visible(".brief-title").innerText.includes("关闭按钮")')
      await run('visible(".brief-controls button[aria-label=搜索关注事项]").click();frames()')
      await wait('document.querySelectorAll(".chapter").length===2')
      assert.equal(await run('visible(".brief-title").textContent'),leadTitle,'filtering must not change the lead')
      await run('visible(".reader").scrollTop=140;frames()')
      assert.ok(await run('visible(".reader").scrollTop>0'))
      await run('visible(".reader").scrollTop=0;frames()')
      win.setContentSize(390,844)
      await wait('innerWidth===390 && visible(".brief-title")')
      await run('frames()')
      assert.equal(await run('visible(".attention-page").scrollWidth<=visible(".attention-page").clientWidth+1'),true)
      await capture('mobile')
      await run('visible(".draft-jump").click();frames()')
      await wait('visible(".follow-form textarea")?.value.startsWith("保留草稿")')
      await capture('mobile-inspector')
      await run('visible(".inspector-close").click();frames()')
      await run('visible(".brief-controls button[aria-label=搜索关注事项]").click()')
      await wait('visible(".attention-page input[type=search]")')
      await run('enterQuery("手写地名");frames()')
      await wait(count+'===1 && visible(".brief-title").innerText.includes("手写地名")')
      await run('visible(".brief-title").click();frames()')
      assert.equal(await run('panel().clientWidth >= 380'),true)
      await run('visible(".inspector-close").click();frames()')
      await run('window.changeBrief="pictures";enterQuery("选择关注界面");invalidateHome()')
      await wait('document.querySelectorAll(".previews img").length===2 && Array.from(document.querySelectorAll(".previews img")).every(img=>img.naturalWidth)')
      await run('visible(".brief-title").click();frames()')
      assert.equal(await run('!!panel().querySelector(".follow-form")'), false)
      assert.equal(await run('panel().querySelector(".brief-open").textContent.trim()'), '回到对话答复')
      await run('visible(".inspector-close").click();frames()')
      await run('window.homeTarget=id=>{const el=visible(".mast select");el.value=id;el.dispatchEvent(new Event("change",{bubbles:true}))};homeTarget("a");frames()')
      await run('window.idea=visible(".mast input");idea.value="Private draft A";idea.dispatchEvent(new Event("input",{bubbles:true}));frames()')
      await run('homeTarget("b");frames()')
      assert.equal(await run('idea.value'),'')
      await run('homeTarget("a");frames()')
      assert.equal(await run('idea.value'),'Private draft A')
      await run('visible(".mast button[type=submit]").click();frames()')
      await wait('visible(".compose-first .reference-composer")?.textContent.includes("Private draft A")')
      assert.equal(await run('location.href.includes("Private")'),false)
      win.close()
      console.log('ATTENTION_BRIEF_OK')
      app.quit()
    }
    main().catch(error=>{console.error(error);app.exit(1)})
  `)
  const child = spawn(desktopRequire('electron') as string, [entry], {
    cwd: directory, env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const timer = setTimeout(() => child.kill(), 80_000)
  t.after(() => { clearTimeout(timer); if (child.exitCode === null) child.kill() })
  const [code] = await once(child, 'close')
  assert.equal(code, 0, output)
  assert.match(output, /ATTENTION_BRIEF_OK/)
  assert.deepEqual(requests.filter(r => r.method !== 'GET'), [], 'reading and navigating must not prepare or send a message')
  const briefs = requests.filter(r => r.path.endsWith('/work/briefing')).map(r => r.path)
  assert.deepEqual(new Set(briefs), new Set(projects.map(({ id }) => `/projects/${id}/api/work/briefing`)))
})
