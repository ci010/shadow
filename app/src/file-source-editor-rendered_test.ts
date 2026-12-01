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
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'Electron requires a display server.' : false,
}, async t => {
  const { root, folders } = await folderFixture(t)
  const file = join(folders, 'file.ts')
  const original = '\ufeffconst first = "needle"\r\nconst second = "needle"\r\n'
  const json = '{"name":"value","count":42,"ok":true}'
  await writeFile(file, original)
  await writeFile(join(folders, 'settings.JSON'), json)
  const api = new Hono()
  let saves = 0
  const sourceReads: Array<string | undefined> = []
  api.on(['GET', 'PUT'], '/api/sessions/fixture/files/source', c => {
    if (c.req.method === 'PUT') saves++
    else sourceReads.push(c.req.query('path'))
    if (c.req.query('path') === 'unsupported.ts') return c.json({ error: 'source_edit_rejected', message: 'Safe source editing is unavailable.' }, 501)
    return serveEditableText(c, async () => folders)
  })
  api.get('/api/sessions/fixture/preview', c => {
    const path = c.req.query('path')
    const content = path === 'readme.md' ? '# Rendered Markdown' : path === 'settings.JSON' ? json : original.slice(1)
    return c.json({ binary: false, size: path === 'large.ts' ? 300_000 : content.length, content, truncated: path === 'large.ts' })
  })
  let firstSave: string | undefined
  api.post('/external-change', async c => { firstSave = await readFile(file, 'utf8'); await writeFile(file, 'external\n'); return c.text('ok') })
  await mkdir(join(root, 'vite'))
  const server = await createServer({ configFile: false, envDir: false, root: appRoot, logLevel: 'error', cacheDir: join(root, 'vite'),
    optimizeDeps: { noDiscovery: true, include: ['vue'] }, plugins: [vue(), {
      name: 'source-editor-fixture',
      resolveId: id => id === '/fixture.ts' ? '\0source-editor-fixture' : undefined,
      load(id) {
        if (id !== '\0source-editor-fixture') return
        return `import {createApp,h} from 'vue'; import Modal from '/src/components/files/FilePreviewModal.vue'; import '/src/styles.css'; import {setLocalePreference} from '/src/i18n.ts'; setLocalePreference('en'); const [name,mode]=(location.hash.slice(1)||'file.ts').split(':'); const inline=mode==='inline'; createApp({render:()=>h('div',{style:inline?'display:flex;width:280px;height:500px':undefined},[h(Modal,{inline,apiBase:location.origin,sessionId:'fixture',remote:name==='remote.ts',dir:'',entry:{name,ext:name.slice(name.lastIndexOf('.')),type:'file',size:50}})])}).mount('#app');`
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
    const click=label=>run('[...document.querySelectorAll("button")].find(b=>(b.getAttribute("aria-label")||b.textContent.trim())==='+JSON.stringify(label)+').click()');
    const open=async name=>{await win.loadURL('about:blank');await win.loadURL(${JSON.stringify(url)}+'#'+name)};
    await open('unsupported.ts');
    await wait('!!document.querySelector(".file-modal-text") && document.body.innerText.includes("needle")');
    await open('large.ts');
    await wait('document.body.innerText.includes("Preview truncated")');
    await open('remote.ts');
    await wait('!!document.querySelector(".file-modal-text") && document.body.innerText.includes("needle")');
    await open('readme.md');
    await wait('document.querySelector(".file-markdown h1")?.textContent === "Rendered Markdown"');
    await open('file.ts');
    if(process.platform === 'win32'){
      await wait('!!document.querySelector(".file-modal-text") && document.body.innerText.includes("needle")');
      app.exit(0); return;
    }
    await wait('document.querySelector(".monaco-editor")?.getBoundingClientRect().height > 100');
    const distinctTokenColors=(...tokens)=>'(() => { const spans=[...document.querySelectorAll(".monaco-editor .view-line span[class^=mtk]")]; const matches='+JSON.stringify(tokens)+'.map(token=>spans.find(span=>span.textContent===token)); return matches.every(Boolean) && new Set(matches.map(span=>getComputedStyle(span).color)).size===matches.length })()';
    await wait(distinctTokenColors('const', '"needle"'));
    win.setSize(320, 700);
    await run('document.documentElement.classList.add("dark")');
    await wait('!!document.querySelector(".monaco-editor.vs-dark") && innerWidth <= 320 && document.documentElement.scrollWidth <= innerWidth');
    const headerIsSingleRow = \`(() => {
      const header = document.querySelector('.file-modal-header');
      const required = ['.file-modal-title', '[aria-keyshortcuts="Control+F Meta+F"]', '[aria-keyshortcuts="Control+S Meta+S"]', '[aria-label="Back to source preview"]', 'a[download]'];
      const controls = [...header.querySelectorAll('button,a[download],.file-modal-title')];
      const rect = header.getBoundingClientRect();
      return required.every(selector => header.querySelector(selector)) && !document.querySelector('.source-toolbar') && controls.every(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.left >= rect.left && r.right <= rect.right && Math.abs(r.top + r.height / 2 - (rect.top + rect.height / 2)) <= 1;
      });
    })()\`;
    await wait(headerIsSingleRow);
    assert.equal(await run('getComputedStyle(document.querySelector(".file-action-label")).display'), 'none');
    assert.equal(await run('document.querySelector(".file-editor-save").disabled'), true);
    await click('Find in file');
    await wait('!!document.querySelector(".find-widget.visible .find-part :is(textarea,input)")');
    await run('const field=document.querySelector(".find-widget.visible .find-part :is(textarea,input)");field.focus();field.select()');
    await win.webContents.insertText('needle');
    await wait('document.querySelector(".find-widget .matchesCount")?.textContent.includes("of 2")');
    await run('document.querySelector(".find-widget .button.codicon-widget-close")?.click()');
    win.setSize(900, 700);
    await wait(headerIsSingleRow);
    await wait('getComputedStyle(document.querySelector(".file-action-label")).display !== "none"');
    await run('document.querySelector(".monaco-editor :is(textarea.inputarea,.native-edit-context)").focus()');
    await win.webContents.insertText('// edit');
    await wait('document.body.innerText.includes("Unsaved changes")');
    await click('Save');
    await wait('document.querySelector(".source-editor [role=status]").textContent === "Saved"');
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
    await wait('!!document.querySelector(".file-modal-text") && document.body.innerText.includes("Open source editor")');
    assert.equal(await run('!!document.querySelector(".monaco-editor")'), false);
    await click('Open source editor');
    await wait('document.querySelector(".monaco-editor")?.getBoundingClientRect().height > 100');
    await open('settings.JSON');
    await wait(distinctTokenColors('"name"', '"value"', '42', '{'));
    await wait(distinctTokenColors('true', '{'));
    await open('file.ts:inline');
    await wait('document.querySelector(".monaco-editor")?.getBoundingClientRect().height > 100');
    await wait(headerIsSingleRow);
    assert.equal(await run('getComputedStyle(document.querySelector(".file-action-label")).display'), 'none');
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
  assert.deepEqual(sourceReads, process.platform === 'win32' ? ['unsupported.ts', 'file.ts'] : ['unsupported.ts', 'file.ts', 'file.ts', 'settings.JSON', 'file.ts'])
  if (process.platform === 'win32') { assert.equal(saves, 0); return }
  assert.equal(saves, 2)
  assert.ok(firstSave?.startsWith('\ufeff'))
  assert.ok(firstSave?.includes('// edit'))
  assert.equal(firstSave?.match(/\r\n/g)?.length, 2)
  assert.equal(await readFile(file, 'utf8'), 'external\n')
})
