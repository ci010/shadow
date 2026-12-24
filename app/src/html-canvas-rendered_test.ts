import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { getRequestListener } from '@hono/node-server'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import { folderFixture } from '../../src/folders/test-fixtures.ts'
import { HtmlPreviewLeases } from '../../src/gateway/html-preview.ts'
import { WebChannel } from '../../src/channels/web.ts'
import { Bus } from '../../src/bus/bus.ts'
import type { SessionManager } from '../../src/sessions/session-manager.ts'
import { sessionWorkspacePath } from '../../src/utils/paths.ts'

const appRoot = fileURLToPath(new URL('..', import.meta.url))
const requireDesktop = createRequire(new URL('../../desktop/package.json', import.meta.url))

test('answer HTML opens one live Canvas, preserves interaction and only quotes a confirmed selection', {
  timeout: 90_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY,
}, async t => {
  const { root, workspace } = await folderFixture(t)
  const sessionId = 'web:chat-fixture'
  const base = sessionWorkspacePath(workspace, sessionId)
  await mkdir(join(base, 'notes'), { recursive: true })
  const page = '<!doctype html><button id="probe" onclick="this.textContent++">0</button><script src="lesson.js"></script>'
  await writeFile(join(base, 'notes/探针.html'), page)
  await writeFile(join(base, 'notes/lesson.js'), 'document.querySelector("#probe").textContent = 7')
  await writeFile(join(base, 'notes/lazy.js'), 'window.lazyAsset = 12')
  await mkdir(join(base, 'uploads'))
  await writeFile(join(base, 'uploads/report.htm'), '<h1>Report</h1><script>document.body.dataset.ready = "yes"</script>')
  const api = new Hono()
  const channel = new WebChannel(new Bus(), { workspace, authorize: () => true, sessionManager: { getSessionState: () => ({ sessionId }) } as unknown as SessionManager })
  await channel.start(api)
  t.after(() => channel.stop())
  const leases = new HtmlPreviewLeases()
  let created = 0, revoked = 0
  api.post('/api/sessions/:id/workspace/html-preview', async c => {
    created++
    return c.json(await leases.create(base, c.req.query('path')!, new URL(c.req.url).origin, async () => base))
  })
  api.get('/api/sessions/:id/workspace/preview', c => c.json({ binary: false, size: page.length, content: page }))
  api.get('/api/html-preview/*', async c => (await leases.serve(c.req.raw))!)
  api.delete('/api/html-preview-leases/:token', c => { revoked++; leases.revoke(c.req.param('token')); return c.body(null, 204) })
  const server = await createServer({ configFile: false, envDir: false, root: appRoot, logLevel: 'error', cacheDir: join(root, 'vite'),
    optimizeDeps: { noDiscovery: true, include: ['vue', 'vue-router'] }, plugins: [vue(), {
      name: 'html-canvas-fixture',
      resolveId: id => id === '/fixture.ts' ? '\0html-canvas-fixture' : id === 'virtual:shadow-pdf-assets' ? '\0fixture-pdf-assets' : undefined,
      load(id) {
        if (id === '\0fixture-pdf-assets') return 'export const cMapUrl="", standardFontDataUrl="", wasmUrl=""'
        if (id !== '\0html-canvas-fixture') return
        return `import {createResourceApp} from '/src/stores/app.ts'; import {h,ref} from 'vue';
          import {createRouter,createMemoryHistory} from 'vue-router'; import '/src/styles.css';
          import Attachments from '/src/components/MessageAttachments.vue'; import Bench from '/src/components/files/FileWorkbench.vue';
          import {createEditorGroups,EditorGroupsKey} from '/src/editor-groups.ts'; import {setLocalePreference} from '/src/i18n.ts';
          setLocalePreference('en'); const groups=window.groups=createEditorGroups();
          for (const side of ['left','right']) groups.targets.set('p:'+side,document.getElementById(side));
          const router=createRouter({history:createMemoryHistory(), routes:[{path:'/',name:'chat',component:{render:()=>null}}]});
          const props={apiBase:location.origin,sessionId:'web:chat-fixture'}; const bench=ref();
          const app=createResourceApp({render:()=>h(Bench,{...props,ref:bench,active:true,contextKey:'fixture',projectId:'p',canQuote:true,onQuote:text=>window.quote=text},
            {default:()=>h(Attachments,{...props,htmlCanvas:true,paths:['notes/探针.html',${JSON.stringify(join(base, 'uploads/report.htm'))}],onOpen:file=>bench.value.openLinkedFile(file)})})});
          app.provide(EditorGroupsKey,groups);app.use(router);router.isReady().then(()=>app.mount('#app'));`
      },
      configureServer(server) {
        const listener = getRequestListener(api.fetch)
        server.middlewares.use((req, res, next) => {
          if (req.url?.startsWith('/api/')) { void listener(req, res); return }
          if (req.url !== '/') return next()
          res.setHeader('Content-Type', 'text/html')
          res.end('<!doctype html><style>#left,#right{display:flex;flex-direction:column;height:620px;flex:1;min-width:0}#right:empty{display:none}</style><div id="app"></div><main style="display:flex"><div id="left"></div><div id="right"></div></main><script type="module" src="/fixture.ts"></script>')
        })
      },
    }], server: { host: '127.0.0.1', port: 0 } })
  await server.listen()
  t.after(() => server.close())
  const main = join(root, 'canvas.cjs')
  await writeFile(main, `const assert=require('node:assert/strict'); const {app,BrowserWindow}=require('electron'); const {setTimeout:delay}=require('node:timers/promises');
  app.setPath('userData',require('node:path').join(process.cwd(),'profile'));
  (async()=>{
    await app.whenReady(); const win=new BrowserWindow({show:false,width:1200,height:720,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
    win.webContents.on('console-message',event=>console.log(event.message));
    const run=s=>win.webContents.executeJavaScript(s);
    const wait=async s=>{for(let i=0;i<200;i++){if(await run(s))return;await delay(50)}throw Error(s+' not met: '+await run('document.body.innerText'))};
    const open=async i=>run('document.querySelectorAll(".attachment-main")['+i+'].click()');
    await win.loadURL(${JSON.stringify(server.resolvedUrls!.local[0])});
    await wait('document.querySelector(".attachment-main")?.textContent.includes("HTML Canvas")');
    await open(0); await wait('document.querySelector("#right .canvas-inspect")?.offsetWidth > 0');
    const frame=win.webContents.mainFrame.frames[0];
    assert.equal(await frame.executeJavaScript('origin'),'null');
    assert.equal(await frame.executeJavaScript('probe.click();probe.textContent'),'8');
    await open(1); await wait('document.querySelector("iframe[srcdoc]")?.offsetWidth > 0');
    await wait('document.querySelectorAll(".canvas-inspect").length===2');
    assert.equal(await win.webContents.mainFrame.frames.find(f=>f!==frame).executeJavaScript('document.body.dataset.ready'),'yes');
    await open(0); await wait('document.querySelector("#right iframe[src]")?.offsetWidth > 0');
    assert.equal(await run('document.querySelectorAll("iframe").length'),2);
    assert.equal(await frame.executeJavaScript('probe.textContent'),'8');
    assert.equal(await frame.executeJavaScript('import("./lazy.js").then(()=>window.lazyAsset)'),12);
    await run('document.querySelector(".canvas-inspect").click()');
    await frame.executeJavaScript('new Promise(resolve=>setTimeout(()=>{probe.click();resolve()},50))');
    await wait('document.querySelector(".canvas-target")?.textContent.includes("#probe")');
    assert.equal(await run('window.quote'),undefined);
    assert.equal(await frame.executeJavaScript('probe.textContent'),'8');
    await run('document.querySelector(".canvas-selection button").click()');
    assert.match(await run('window.quote'),/notes\\/探针.html.*#probe/s);
    const toggle=()=>run('document.querySelector("#right .file-modal-actions button:not(.canvas-inspect)").click()');
    await toggle(); await wait('document.querySelector(".file-modal-text")?.offsetWidth>0');
    await run('[...document.querySelectorAll("button")].find(b=>b.textContent.trim()==="Preview").click()');
    await wait('document.querySelector("iframe[src]")?.offsetWidth > 0');
    assert.equal(await frame.executeJavaScript('probe.textContent'),'8');
    await run('document.querySelector(".file-reload-btn").click()');
    await wait('document.querySelector("#right .canvas-inspect")?.offsetWidth > 0');
    assert.equal(await win.webContents.mainFrame.frames.find(f=>f.url.includes("/html-preview/")).executeJavaScript('probe.textContent'),'7');
    win.setSize(420,720);
    await win.loadURL(${JSON.stringify(server.resolvedUrls!.local[0])});
    await wait('document.querySelector(".attachment-main")?.offsetWidth > 0 && innerWidth<600');
    await open(0); await wait('document.querySelector("#left .canvas-inspect")?.offsetWidth > 0');
    assert.equal(await run('document.querySelector("#right iframe")'),null);
    assert.equal(await run('document.querySelector("iframe").getBoundingClientRect().right <= innerWidth'),true);
    app.exit(0);
  })().catch(error=>{console.error(error);app.exit(1)});`)
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(requireDesktop('electron') as string, [main], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', chunk => { log += chunk })
  t.after(() => { if (child.exitCode === null) child.kill() })
  const [code] = await once(child, 'close')
  assert.equal(code, 0, log)
  assert.equal(created, 3)
  assert.ok(revoked >= 1)
})
