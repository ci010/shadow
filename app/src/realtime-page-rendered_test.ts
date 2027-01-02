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
import { RealtimeHub } from '../../src/realtime/hub.ts'
import { attachRenderedLive } from './rendered-live-fixture.ts'

const root = fileURLToPath(new URL('../..', import.meta.url))
const desktopRequire = createRequire(new URL('../../desktop/package.json', import.meta.url))
const chatId = 'chat-rt-hub-demo'
const sessionId = `web:${chatId}`
const target = 'web:chat-release'
const original = '  请保留 “Quick Start” 的英文标题。\n\n第二段改成：Hello, Shadow!  \n'
const instruction = '  请在发布说明里补充 Windows 版的安装步骤。\n保留 FAQ 链接，谢谢！  '
const voice = '移动端回归测试进展怎么样？'
const goal = '请打开日历的周视图。'
const question = '允许这次桌面操作吗？屏幕文字仅供核对。\n\n```\n设备: 主设备（Main）\n日历 · 点击「周」按钮\n```'
const ask = {
  kind: 'input', id: 'desktop-confirm', sessionId, question,
  questions: [{ content: question, options: ['仅允许这一次', '拒绝并停止'] }],
  recipient: { kind: 'user', sessionId }, origin: { physicalId: sessionId },
  createdAt: new Date().toISOString(), deadline: null,
}

const fixture = `
  import { createResourceApp } from '/src/stores/app.ts'
  import { h } from 'vue'
  import router from '/src/router.ts'
  import Workspace from '/src/components/ProjectsWorkspace.vue'
  import { setLocalePreference } from '/src/i18n.ts'
  import '/src/styles.css'
  import 'virtual:uno.css'
  setLocalePreference('zh-CN')
  window.fixture = { starts: 0, shown: [], captures: 0 }
  window.shadowDesktop = { realtime: {
    async show(state) { fixture.shown.push(state) },
    update(state) { fixture.bar = state },
    hide() { fixture.hidden = true },
    onAction(fn) { fixture.action = fn; return () => { delete fixture.action } },
  } }
  const app = createResourceApp({ render: () => h(Workspace, {apiBase:location.origin, visible:true}) })
  app.use(router)
  await router.isReady()
  app.mount('#app')
`
const mic = `
  export const realtimeRoute = () => ({target:'http://127.0.0.1:18764', model:'wetype-offline', routeToken:'test'})
  export async function startRealtimeMic(options) {
    fixture.starts++
    if (fixture.denied) throw new DOMException('Permission denied', 'NotAllowedError')
    fixture.mic = options
    options.onLevel(0.56)
  }
`

test('实时助手：从项目侧栏进入，原文直发、提议确认、麦克风与桌面授权互相独立', {
  timeout: 90_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'Electron requires a display server.' : false,
}, async t => {
  const directory = resolve(root, '.test-artifacts', `realtime-page-${randomUUID()}`)
  await mkdir(directory, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }))
  const screenshots = process.env.REALTIME_SCREENSHOTS && resolve(process.env.REALTIME_SCREENSHOTS)
  if (screenshots) await mkdir(screenshots, { recursive: true })
  const projects = [{ id: 'default', name: '产品工作台', createdAt: '2026-01-01' }]
  const sessions = [
    { sessionId: 'web:chat-mobile', title: '移动端回归测试', busy: true, status: 'running', summary: '正在核对窄屏下的消息布局' },
    { sessionId: target, title: '整理新版发布说明', busy: false, status: 'idle', summary: '已整理功能列表，安装说明待补充。' },
    { sessionId: 'web:chat-notes', title: '周会纪要与待办', busy: false, status: 'idle', summary: '已按负责人归类下周的跟进事项。' },
  ]
  const history = [
    { role: 'user', text: '发布说明准备得怎么样了？' },
    { role: 'assistant', text: '功能列表已经整理好了，还需要补充安装说明。' },
  ]
  let proposal: { id: string; kind: string; text: string; sessionId: string } | undefined
  let waiting = false
  const calls: { path: string; method: string; body: unknown }[] = []
  const hub = new RealtimeHub()
  hub.registerProject('default')
  const server = await createServer({
    configFile: false, envDir: false, root: resolve(root, 'app'), logLevel: 'error', cacheDir: resolve(directory, 'cache'),
    optimizeDeps: { noDiscovery: true, include: ['vue', 'vue-router', '@vue-flow/core'] },
    plugins: [vue(), UnoCSS({ configFile: resolve(root, 'app/unocss.config.ts') }), {
      name: 'realtime-page-fixture', enforce: 'pre',
      resolveId(id) {
        if (id === '/fixture.ts') return '\0fixture'
        if (id === '../realtime-mic.ts') return '\0mic'
      },
      load(id) { return id === '\0fixture' ? fixture : id === '\0mic' ? mic : undefined },
      configureServer(server) {
        attachRenderedLive(t, server, hub)
        server.middlewares.use(async (req, res, next) => {
          const url = new URL(req.url!, 'http://127.0.0.1')
          const path = decodeURIComponent(url.pathname)
          const json = (body: unknown) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)) }
          if (path === '/') {
            res.setHeader('Content-Type', 'text/html; charset=utf-8')
            res.end('<!doctype html><html lang="zh-CN"><body><div id="app"></div><script type="module" src="/fixture.ts"></script></body></html>')
            return
          }
          if (path === '/fixture-calls') return json(calls)
          if (!/^\/(?:projects\/[^/]+\/)?(?:api|debug)\//.test(path)) return next()
          const method = req.method!
          let raw = ''
          for await (const chunk of req) raw += chunk
          const body = raw ? JSON.parse(raw) : {}
          if (method !== 'GET') calls.push({ path, method, body })
          const api = path.replace(/^\/projects\/default\/api\//, '')
          if (api === 'chat/realtime/open' && method === 'POST') return json({ chatId, sessionId, target: 'local', model: 'deepseek-flash@deepseek' })
          if (api === 'chat/realtime/status' && method === 'GET' && url.searchParams.get('chatId') === chatId) {
            return json({ model: 'deepseek-flash@deepseek', busy: waiting, requestId: waiting ? 'desktop-turn' : undefined, stage: waiting ? 'waiting' : 'idle', sessions, history, proposal })
          }
          if (api === 'chat/realtime/dispatch' && method === 'POST') {
            proposal = undefined
            return json({ sessionId: body.sessionId ?? 'web:chat-new' })
          }
          if (api === 'chat/send' && method === 'POST') {
            waiting = body.realtimeDesktop === true
            history.push({ role: 'user', text: body.content })
            if (body.content === instruction) {
              proposal = { id: 'assistant-turn', kind: 'instruct', sessionId: target, text: 'ignored rewrite' }
              history.push({ role: 'assistant', text: '请确认。' })
            } else if (!waiting) history.push({ role: 'assistant', text: '还在核对窄屏下的消息布局。' })
            return json({ chatId, requestId: waiting ? 'desktop-turn' : 'assistant-turn' })
          }
          if (api === `sessions/${sessionId}/ask` && method === 'GET') return json({ request: waiting ? ask : undefined })
          if (api === `sessions/${sessionId}/cancel` && method === 'POST') { waiting = false; return json({ sessionId, status: 'idle' }) }
          if (path === '/api/projects') return json({ projects })
          if (path === '/api/inbox') return json({ threads: [] })
          if (path.endsWith('/api/audio/status')) return json({ asr: { ready: true, route: 'local' }, tts: { ready: false, route: 'local' } })
          if (path.endsWith('/status')) return json({ state: 'ready' })
          if (path.endsWith('/api/config')) return json({ agent: { model: 'deepseek-flash@deepseek', workspace: '/synthetic/home', temperature: 0.5 } })
          if (path.endsWith('/api/models')) return json({ models: ['deepseek-flash@deepseek'], providers: [] })
          if (path.endsWith('/api/service-groups')) return json({ revision: 'r1', agents: [], groups: [] })
          json({ projects, folders: [], sessions: [], nodes: [], activity: {}, jobs: [], requests: [], messages: [], tools: [], providers: [] })
        })
      },
    }], server: { host: '127.0.0.1', port: 0 },
  })
  await server.listen()
  t.after(() => server.close())
  const url = server.resolvedUrls?.local[0]; assert(url)
  const script = String.raw`
    const {app, BrowserWindow} = require('electron')
    const assert = require('node:assert/strict')
    const {setTimeout: delay} = require('node:timers/promises')
    const {join} = require('node:path')
    const {writeFile} = require('node:fs/promises')
    const {url, screenshots, original, instruction, voice, goal, target, chatId} = ${JSON.stringify({ url, screenshots, original, instruction, voice, goal, target, chatId })}
    app.setPath('userData', join(process.cwd(), 'profile'))
    app.on('window-all-closed', () => {})
    ;(async () => {
      await app.whenReady()
      const win = new BrowserWindow({show:false, width:1360, height:850, useContentSize:true,
        webPreferences:{sandbox:true, contextIsolation:true, nodeIntegration:false, backgroundThrottling:false}})
      const wc = win.webContents
      const unexpected = []
      wc.session.setPermissionRequestHandler((_, name, respond) => { unexpected.push(name); respond(false) })
      wc.session.setDisplayMediaRequestHandler((_, respond) => { unexpected.push('capture'); respond({}) })
      wc.session.webRequest.onBeforeRequest(({url: request}, respond) => {
        const blocked = /^https?:/.test(request) && !request.startsWith(url)
        if (blocked) unexpected.push(request)
        respond({cancel:blocked})
      })
      wc.on('console-message', event => console.error('Renderer:',event.message))
      const run = source => wc.executeJavaScript(source, true)
      const wait = async source => {
        for (let i=0; i<200; i++) {
          if (await run('Boolean(' + source + ')')) return
          await delay(50)
        }
        throw Error('Timeout: '+source+'\n'+await run('document.body.innerText'))
      }
      const el = selector => '[...document.querySelectorAll('+JSON.stringify(selector)+')].find(e => e.getClientRects().length && !e.disabled)'
      const click = async selector => {
        await wait(el(selector))
        if (!selector.startsWith('.rt-mic')) return run(el(selector)+'.click()')
        win.show(); win.focus(); wc.focus()
        await wait('document.hasFocus()')
        const pos = await run('((e)=>{e.scrollIntoView({block:"nearest"});const r=e.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})('+el(selector)+')')
        for (const type of ['mouseDown','mouseUp']) wc.sendInputEvent({type,...pos,button:'left',clickCount:1})
      }
      const type = async text => {
        await wait(el('textarea.rt-input'))
        await run('((e) => {e.value='+JSON.stringify(text)+';e.dispatchEvent(new Event("input",{bubbles:true}))})('+el('.rt-input')+')')
      }
      const shot = async name => {
        if (!screenshots) return
        await run('document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true)))))')
        await delay(250)
        const image = await wc.capturePage()
        assert.ok(!image.isEmpty())
        await writeFile(join(screenshots, name+'.png'), image.toPNG())
      }
      const writes = async path => (await (await fetch(url+'fixture-calls')).json()).filter(c=>c.path.endsWith('/'+path)).map(c=>c.body)
      const sent = async (path, count) => {
        for (let i=0; i<100; i++) {
          if ((await writes(path)).length >= count) return
          await delay(50)
        }
        throw Error('Missing '+path+'\n'+await run('document.body.innerText'))
      }
      await win.loadURL(url)
      await click('.projects-sidebar .realtime-entry')
      await wait(el('.rt-page .rt-session'))
      assert.equal(await run('location.pathname'), '/realtime')
      assert.equal(await run('fixture.starts'), 0)
      await wait(el('.rt-mic'))
      await shot('01-home')
      await click('.rt-settings')
      await shot('01-settings')
      await click('.rt-settings')

      await click('.rt-mode-forward')
      await click('.rt-target [role=combobox]')
      assert.equal(await run('document.querySelector(".rt-target select").options[0].value'), '')
      await wait('document.querySelectorAll(".ui-select-popup [role=option]").length > 2')
      await run('[...document.querySelectorAll(".ui-select-popup [role=option]")].find(e=>e.textContent.includes("整理新版发布说明")).click()')
      await type(original)
      await shot('02-forward')
      await click('.rt-send')
      await sent('realtime/dispatch',1)
      assert.deepEqual(await writes('realtime/dispatch'), [{chatId, sessionId:target, text:original}])
      assert.deepEqual(await writes('chat/send'), [])
      await wait(el('.rt-receipt'))
      await shot('02-queued')

      await click('.rt-mode-assistant')
      await type(instruction)
      await click('.rt-send')
      await wait(el('.rt-approve'))
      assert.equal((await writes('realtime/dispatch')).length, 1)
      assert.equal(await run('document.querySelector(".rt-quote").textContent'),instruction)
      await shot('02-approve')
      await click('.rt-approve')
      await sent('realtime/dispatch',2)
      assert.deepEqual((await writes('realtime/dispatch'))[1], {chatId, sessionId:target, text:instruction})
      await wait('!'+el('.rt-approve'))

      await click('.rt-mic')
      await wait(el('.rt-consent .rt-mic-allow'))
      assert.equal(await run('fixture.starts'), 0)
      await shot('03-consent')
      await click('.rt-mic-allow')
      await wait('fixture.mic && !fixture.mic.signal.aborted')
      assert.equal(await run('fixture.mic.routeToken'), 'test')
      await click('.rt-popout')
      await wait('fixture.shown.length===1')
      assert.equal(await run('fixture.shown[0].phase'), 'listening')
      await shot('03-listening')
      await run('fixture.mic.onText('+JSON.stringify(voice)+',fixture.mic.getTurn())')
      await sent('chat/send',2)
      await wait('!document.querySelector(".rt-stop")')
      await run('fixture.action("stop")')
      await wait('fixture.mic.signal.aborted')
      const sends = await writes('chat/send')
      assert.deepEqual(sends.map(b=>b.content), [instruction, voice])
      for(const b of sends) {
        assert.equal(b.realtime, true)
        assert.equal(b.delivery, 'realtime')
        assert.equal(b.realtimeModel,'deepseek-flash@deepseek')
        assert.equal(b.chatId, chatId)
        assert.ok(!('realtimeDesktop' in b || 'realtimeTarget' in b))
      }
      await click('.rt-create')
      await click('.rt-mic')
      await click('.rt-mic-allow')
      await wait('fixture.starts===2 && !fixture.mic.signal.aborted')
      await run('fixture.mic.onText('+JSON.stringify(original)+',fixture.mic.getTurn())')
      await wait(el('.rt-approve'))
      assert.equal(await run('document.querySelector(".rt-quote").textContent'),original)
      assert.equal(await run('fixture.mic.signal.aborted'),true)
      assert.equal((await writes('realtime/dispatch')).length,2)
      await shot('03-voice-forward')
      await click('.rt-approve')
      await sent('realtime/dispatch',3)
      assert.deepEqual((await writes('realtime/dispatch'))[2],{chatId,text:original})
      assert.equal((await writes('chat/send')).length,2)
      await wait(el('.rt-receipt'))
      await click('.rt-mode-assistant')
      await run('fixture.denied=true')
      await click('.rt-mic')
      await click('.rt-mic-allow')
      await wait('/权限|Permission denied/.test(document.querySelector(".rt-page").innerText) && fixture.starts===3')

      await shot('03-denied')
      await click('.rt-popout')
      await click('.rt-mode-desktop')
      await type(goal)
      await click('.rt-send')
      await wait(el('.rt-approve'))
      assert.equal((await writes('chat/send')).length,2)
      await shot('04-desktop-access')
      await click('.rt-approve')
      await wait('document.querySelector(".rt-page").innerText.includes("仅允许这一次")')
      const desktop = (await writes('chat/send'))[2]
      assert.equal(desktop.content, goal)
      assert.equal(desktop.realtimeDesktop, true)
      assert.equal(desktop.realtimeTarget, 'local')
      await shot('04-desktop-confirm')
      assert.deepEqual(await writes('ask'), [])
      win.setContentSize(390,844)
      await wait('innerWidth===390')
      await wait(el('.rt-page'))
      await shot('05-mobile')
      await click('.rt-stop')
      await sent('cancel',1)
      assert.deepEqual((await writes('cancel')).at(-1),{requestId:'desktop-turn'})
      await wait('!document.querySelector(".rt-stop")')
      await click('.rt-mode-assistant')
      await shot('05-mobile-home')
      assert.equal(await run('document.querySelector(".rt-layout").scrollWidth<=document.querySelector(".rt-layout").clientWidth'),true)
      assert.deepEqual(unexpected, [])
      win.close()
      console.log('REALTIME_PAGE_OK')
      app.exit(0)
    })().catch(error=>{console.error(error); app.exit(1)})
  `
  const main = resolve(directory, 'main.cjs')
  await writeFile(main, script)
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(desktopRequire('electron') as string, [main], { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', chunk => { log += chunk })
  const timer = setTimeout(() => child.kill(), 75_000)
  t.after(() => { clearTimeout(timer); if (child.exitCode === null) child.kill() })
  const [code] = await once(child, 'close')
  assert.equal(code, 0, log)
  assert.match(log, /REALTIME_PAGE_OK/)
  assert.deepEqual(calls.filter(call => !['chat/realtime/open', 'chat/realtime/dispatch', 'chat/send', `sessions/${sessionId}/cancel`]
    .some(api => call.path === `/projects/default/api/${api}` && call.method === 'POST')), [])
})
