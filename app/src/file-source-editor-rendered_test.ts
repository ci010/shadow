import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { getRequestListener } from '@hono/node-server'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import { folderFixture } from '../../src/folders/test-fixtures.ts'
import { serveEditableText } from '../../src/gateway/edit-text.ts'

const appRoot = fileURLToPath(new URL('..', import.meta.url))
const requireDesktop = createRequire(new URL('../../desktop/package.json', import.meta.url))

test('Monaco source editor finds text, explicitly saves complete source and retains edits on conflict', {
  timeout: 90_000,
  skip: process.platform === 'win32' ? 'Safe source editing is unavailable on Windows.' : process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'Electron requires a display server.' : false,
}, async t => {
  const { root, folders } = await folderFixture(t)
  const file = join(folders, 'file.ts')
  const original = '\ufeffconst first = "needle"\r\nconst second = "needle"\r\n'
  await writeFile(file, original)
  const api = new Hono()
  let saves = 0
  api.on(['GET', 'PUT'], '/api/sessions/fixture/files/source', c => {
    if (c.req.method === 'PUT') saves++
    return serveEditableText(c, async () => folders)
  })
  api.get('/api/sessions/fixture/preview', c => c.json({ binary: false, size: original.length, content: original.slice(1) }))
  let firstSave: string | undefined
  api.post('/external-change', async c => { firstSave = await readFile(file, 'utf8'); await writeFile(file, 'external\n'); return c.text('ok') })
  await mkdir(join(root, 'vite'))
  const server = await createServer({ configFile: false, envDir: false, root: appRoot, logLevel: 'error', cacheDir: join(root, 'vite'),
    optimizeDeps: { noDiscovery: true, include: ['vue'] }, plugins: [vue(), {
      name: 'source-editor-fixture',
      resolveId: id => id === '/fixture.ts' ? '\0source-editor-fixture' : undefined,
      load(id) {
        if (id !== '\0source-editor-fixture') return
        return `import {createApp,h} from 'vue'; import Modal from '/src/components/files/FilePreviewModal.vue'; import '/src/styles.css'; import {setLocalePreference} from '/src/i18n.ts'; setLocalePreference('en'); createApp({render:()=>h(Modal,{apiBase:location.origin,sessionId:'fixture',dir:'',entry:{name:'file.ts',ext:'.ts',type:'file',size:50}})}).mount('#app');`
      },
      configureServer(server) {
        const listener = getRequestListener(api.fetch)
        server.middlewares.use((req, res, next) => {
          if (req.url?.startsWith('/api/') || req.url === '/external-change') { void listener(req, res); return }
          if (req.url !== '/') { next(); return }
          res.setHeader('Content-Type', 'text/html')
          res.end('<html><body><div id="app"></div><script type="module" src="/fixture.ts"></script></body></html>')
        })
      },
    }], server: { host: '127.0.0.1', port: 0 }, worker: { format: 'es' } })
  await server.listen()
  t.after(() => server.close())
  const url = server.resolvedUrls?.local[0]
  assert(url)
  const script = `const assert=require('node:assert/strict'); const {app,BrowserWindow}=require('electron'); const {setTimeout:delay}=require('node:timers/promises');
  app.setPath('userData',require('node:path').join(process.cwd(),'profile'));
  (async()=>{
    await app.whenReady();
    const win=new BrowserWindow({show:false,width:900,height:700,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
    win.webContents.on('console-message',event=>console.log(event.message));
    const run=async s=>{try{return await win.webContents.executeJavaScript(s)}catch(error){console.error(s);throw error}};
    const wait=async s=>{for(let i=0;i<240;i++){if(await run(s))return;await delay(50)}throw Error(s+' not met: '+await run('document.body.innerText'))};
    const click=label=>run('[...document.querySelectorAll("button")].find(b=>b.textContent.trim()==='+JSON.stringify(label)+').click()');
    await win.loadURL(${JSON.stringify(url)});
    await wait('document.body.innerText.includes("Open source editor")');
    assert.equal(await run('!!document.querySelector(".monaco-editor")'), false);
    await click('Open source editor');
    await wait('document.querySelector(".monaco-editor")?.getBoundingClientRect().height > 100');
    win.setSize(390, 700);
    await run('document.documentElement.classList.add("dark")');
    await wait('!!document.querySelector(".monaco-editor.vs-dark") && innerWidth <= 390 && document.documentElement.scrollWidth <= innerWidth');
    win.setSize(900, 700);
    await click('Find in file');
    await wait('!!document.querySelector(".find-widget.visible .find-part :is(textarea,input)")');
    await run('const field=document.querySelector(".find-widget.visible .find-part :is(textarea,input)");field.focus();field.select()');
    await win.webContents.insertText('needle');
    await wait('document.querySelector(".find-widget .matchesCount")?.textContent.includes("of 2")');
    await run('document.querySelector(".find-widget .button.codicon-widget-close")?.click()');
    await run('document.querySelector(".monaco-editor :is(textarea.inputarea,.native-edit-context)").focus()');
    await win.webContents.insertText('// edit');
    await wait('document.body.innerText.includes("Unsaved changes")');
    await click('Save');
    await wait('document.querySelector(".source-toolbar [role=status]").textContent === "Saved"');
    assert.equal(await run('fetch("/external-change",{method:"POST"}).then(r=>r.text())'), 'ok');
    await run('document.querySelector(".monaco-editor :is(textarea.inputarea,.native-edit-context)").focus()');
    await win.webContents.insertText('again');
    await wait('document.body.innerText.includes("Unsaved changes")');
    await click('Save');
    await wait('document.querySelector(".source-editor [role=alert]")?.textContent.includes("changed on disk")');
    assert.equal(await run('document.body.innerText.includes("Unsaved changes")'), true);
    await run('window.confirm=()=>false;undefined'); await click('Back to source preview');
    assert.equal(await run('!!document.querySelector(".monaco-editor")'), true);
    await run('window.confirm=()=>true;undefined'); await click('Back to source preview');
    await wait('!document.querySelector(".monaco-editor")');
    app.exit(0);
  })().catch(error=>{console.error(error);app.exit(1)});`
  const main = join(root, 'source-editor.cjs')
  await writeFile(main, script)
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(requireDesktop('electron') as string, [main], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', chunk => { log += chunk })
  t.after(() => { if (child.exitCode === null) child.kill() })
  const [code] = await once(child, 'close')
  assert.equal(code, 0, log)
  assert.equal(saves, 2)
  assert.ok(firstSave?.startsWith('\ufeff'))
  assert.ok(firstSave?.includes('// edit'))
  assert.equal(firstSave?.match(/\r\n/g)?.length, 2)
  assert.equal(await readFile(file, 'utf8'), 'external\n')
})
