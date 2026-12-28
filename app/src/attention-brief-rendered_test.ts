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
const projects = ['a', 'b', 'c'].map(id => ({ id, name: `Project ${id.toUpperCase()}`, createdAt: at }))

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
  useLiveTransportStore(app.config.globalProperties.$pinia).pool={
    onDispose:()=>()=>{},observeHost:(_base,callback)=>{callback({phase:'live'});return()=>{}},
    client:()=>({subscribe:()=>({close(){},ready:async()=>{}})})
  }
  const fetchOriginal = window.fetch.bind(window)
  window.fetch=async (...args)=>{
    const response=await fetchOriginal(...args)
    if(window.changeBrief==='edition' && response.url.endsWith('/api/work/briefing')){
      const projectId = response.url.split('/projects/')[1].split('/')[0]
      if(projectId==='c')return Response.json({projectId,items:[],partial:false})
      const first=(await response.json()).items[0]
      const articles=projectId==='a'?[
        ['海边的旧仓库，如何变成一座图书馆？','改造方案保留了原来的木屋架和南侧高窗。午后的阳光从屋顶落到阅览桌上，靠海的一侧留给儿童阅读区。新的平面图里，入口到书架之间的台阶已经改成缓坡。下一次现场踏勘，需要确认轮椅能否在转角处顺利通过。','completed'],
        ['为周末的读书会留一扇门','闭馆后，社区可以从东侧小门进入活动室，不必开放整个阅览区。','in_progress'],
        ['雨天的屋顶会有多响？','两种隔音材料的样品已经送到，等下一场雨再比较。','in_progress'],
        ['样书清单和借阅规则','第一批书单以海洋和沿岸生活为主题。','in_progress']
      ]:[
        ['第一卷胶片里的冬日海岸','从清晨的码头到傍晚的鱼市，选出了六张照片作为开篇。','reported_complete'],
        ['声音地图：记录潮水退去的时刻','码头和防波堤的两段录音已经标注了潮位，仍缺少夜间的样本。','in_progress'],
        ['给照片配上手写地名','试印时对照两种纸张，看看细小的笔画能否保留。','in_progress']
      ]
      return Response.json({projectId,partial:false,items:articles.map(([title,markdown,state],index)=>({
        ...first,id:'topic:story'+index,title,markdown,state,group:projectId==='a'?'社区图书馆':'摄影手记'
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
  window.seenControl=id=>{
    const button=card(id)?.querySelector('.brief-seen')
    return button ? JSON.stringify([button.disabled,button.ariaPressed,button.textContent.trim(),button.className,button.ariaLabel]) : null
  }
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
          if (path.endsWith('/api/sessions/summary')) return json({ nodes: [], sessions: id === 'c' ? [] : [
            { projectId: id, sessionId, title: `Chat ${id}`, mode: 'session', lastActivityAt: at, lastUserMessageAt: at },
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
      await wait('card("a").innerText.includes("Progress a") && seenControl("a")')
      const before=await run('[seenControl("a"),seenControl("b")]')
      await capture('detail')
      await run('card("a").querySelector(".brief-seen").click()')
      await wait('seenControl("a")!=='+JSON.stringify(before[0]))
      assert.equal(await run('seenControl("b")'),before[1],'marking A read also changed B')
      assert.equal(await run('card("b").innerText.includes("Progress a")'),false)
      await run('card("b").querySelector(".brief-title").click()')
      await wait('card("b").innerText.includes("Progress b") && card("b").querySelector(".brief-open")')
      assert.equal(await run('seenControl("b")'),before[0],'B should still offer the same unread action as A originally did')
      win.setContentSize(390,844)
      await wait('innerWidth===390 && card("b")')
      await run('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))')
      await capture('narrow-detail')
      assert.equal(await run('visible(".attention-page").textContent.includes("Wrong project") || !!card("c")'),false)
      assert.equal(await run('[document.documentElement,visible(".attention-page"),card("b")].every(el=>el.scrollWidth<=el.clientWidth+1 && el.getBoundingClientRect().right<=innerWidth+1)'),true,'mobile overflow')
      await run('window.routes.length=0;card("b").querySelector(".brief-open").click()')
      await wait('routes.at(-1)?.[0]==="chat" && document.body.innerText.includes("Original conversation b")')
      assert.deepEqual(await run('routes.at(-1)'),['chat','b',${JSON.stringify(sessionId)}])
      assert.equal(await run('routes.some(([name,id])=>name==="chat" && id!=="b") || document.body.innerText.includes("Original conversation a")'),false)
      win.setContentSize(1280,850)
      await wait('visible("button.attention-entry")')
      await run('visible("button.attention-entry").click()')
      await wait('card("b") && card("b").querySelector(".brief-follow")')
      await run('card("b").querySelector(".brief-follow").click()')
      await wait('visible(".follow-form textarea")')
      await run('const box=visible(".follow-form textarea");box.value="Verify beta on my phone";box.dispatchEvent(new Event("input",{bubbles:true}))')
      await run('window.changeBrief="removed";visible(".follow-form button[type=submit]").click()')
      await wait('visible(".detached-draft textarea")?.value==="Verify beta on my phone"')
      assert.equal(await run('routes.at(-1)[0]'),'attention')
      await run('window.changeBrief="updated";visible(".brief-controls button.btn").click()')
      await wait('visible(".follow-form p[role=alert]") && card("b").innerText.includes("Changed release")')
      await run('card("b").querySelector(".brief-follow").click()')
      await wait('!visible(".follow-form textarea")')
      await run('card("b").querySelector(".brief-follow").click()')
      await wait('visible(".follow-form button[type=submit]")?.disabled && visible(".follow-form textarea").value==="Verify beta on my phone"')
      await run('visible(".follow-form p[role=alert] button").click()')
      await wait('!visible(".follow-form button[type=submit]").disabled')
      await run('visible(".follow-form button[type=submit]").click()')
      await wait('visible(".composer-input .reference-composer")?.textContent.includes("Verify beta on my phone")')
      assert.deepEqual(await run('routes.at(-1)'),['chat','b',${JSON.stringify(sessionId)}])
      assert.equal(await run('location.href.includes("Verify")'),false)
      await run('window.chinese();window.changeBrief="edition";visible("button.attention-entry").click()')
      await wait('card("a") && card("a").innerText.includes("图书馆") && visible(".folio .next") && !visible(".brief-controls button.btn").disabled')
      const count='document.querySelectorAll(".attention-page .brief-item").length'
      await wait(count+'===5')
      assert.equal(await run('visible(".dispatches").getBoundingClientRect().left >= visible(".feature").getBoundingClientRect().right-1'),true)
      await capture('desktop')
      await run('document.documentElement.classList.remove("dark");new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))')
      await capture('light')
      await run('visible(".folio .next").click()')
      await wait(count+'===2 && visible(".folio .next").disabled')
      const chosen=await run('visible(".dispatches .brief-title").textContent')
      await run('visible(".dispatches .brief-title").click()')
      await wait(count+'===1 && visible(".spread.single .expanded .brief-body") && visible(".return")')
      assert.equal(await run('visible(".brief-title").textContent'),chosen)
      await run('visible(".return").click()')
      await wait(count+'===2 && visible(".folio .next").disabled')
      assert.equal(await run('document.activeElement.textContent'),chosen)
      await run('visible(".folio .previous").click()')
      await wait(count+'===5')
      win.setContentSize(390,844)
      await wait('innerWidth===390 && '+count+'===3')
      assert.equal(await run('visible(".attention-page").scrollWidth<=visible(".attention-page").clientWidth+1'),true)
      await capture('mobile')
      await run('visible(".brief-controls button[aria-label=搜索关注事项]").click()')
      await wait('visible(".attention-page input[type=search]")')
      await run('const field=visible(".attention-page input[type=search]");field.value="手写地名";field.dispatchEvent(new Event("input",{bubbles:true}))')
      await wait(count+'===1 && visible(".brief-title").innerText.includes("手写地名")')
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
