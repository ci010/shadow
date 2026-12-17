import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import vue from '@vitejs/plugin-vue'
import { createServer } from 'vite'
import UnoCSS from 'unocss/vite'
import { withTempWorkspace } from '../../../src/testing/workspace.ts'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const desktopRequire = createRequire(new URL('../../../desktop/package.json', import.meta.url))

test('open view sheets fill each row and align independent close targets at narrow widths', {
  timeout: 60_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'Electron requires a display server.' : false,
}, async () => {
  await withTempWorkspace(async directory => {
    const server = await createServer({
      optimizeDeps: { noDiscovery: true, include: [] }, configFile: false, root: resolve(root, 'app'), logLevel: 'error',
      plugins: [vue(), UnoCSS({ configFile: resolve(root, 'app', 'unocss.config.ts') }), {
        name: 'view-sheet-fixture',
        resolveId: id => id === '/view-entry.ts' ? '\0view-entry' : id === '/view-fixture.vue' ? resolve(root, 'app/view-fixture.vue').replaceAll('\\', '/') : undefined,
        async load(id) {
          if (id === '\0view-entry') return `import 'uno.css';import '/src/styles.css';import {createApp} from 'vue';import Fixture from '/view-fixture.vue';createApp(Fixture).mount('#app');`
          if (id !== resolve(root, 'app/view-fixture.vue').replaceAll('\\', '/')) return
          // Render the actual two production sheet templates and their scoped
          // styles, without starting unrelated file/knowledge/network services.
          const components = await Promise.all(['files/FileWorkbench.vue', 'MobileEditorChrome.vue'].map(async path => {
            const source = await readFile(resolve(root, 'app/src/components', path), 'utf8')
            const begin = source.indexOf('<MobileSheet ')
            const template = source.slice(begin, source.indexOf('</MobileSheet>', begin) + '</MobileSheet>'.length)
            const style = source.match(/<style scoped>([\s\S]*?)<\/style>/)?.[1] ?? ''
            return { template, style }
          }))
          const setup = `
            import {reactive,toRefs} from 'vue';
            import MobileSheet from '/src/components/MobileSheet.vue';
            import HoverInfo from '/src/components/HoverInfo.vue';
            import DiagnosisDialog from '/src/components/DiagnosisDialog.vue';
            import {ref} from 'vue';
            const diagnosisOpen = ref(false), diagnosisTrigger = ref();
            const t = value => value;
            const long = 'VeryLongUnbrokenFileName'.repeat(12);
            const entry = {id:'draft',label:'New conversation',closable:true};
            const state = window.fixture = reactive({mode:0, viewsOpen:true, activated:[],closed:[],
              mobileLayout:true,mobileTitleButton:undefined,
              otherEditors:[entry], entries:[entry,{id:'chat',label:'Current conversation',closable:true},{id:'long',label:long,closable:true},{id:'knowledge',label:'Knowledge',closable:false}],current:{id:'chat'},
              tabs:{selected:'',knowledge:true,knowledgeEntries:['long-entry'],projectTabs:['settings'],files:[{path:long,entry:{name:long}}]},
              primaryIcon:'i-lucide-messages-square',primaryLabel:'Current conversation',conversationTitle:'',knowledgeEnabled:true});
            const groups = {activate:id=>state.activated.push(id),close:id=>state.closed.push(id)};
            const chooseMobileView = id => {state.activated.push(id);state.viewsOpen=false};
            const chooseMobileKnowledge = () => chooseMobileView('knowledge');
            const closeFile = id => state.closed.push(id);
            const knowledgeLabel = () => long;
            const knowledgeEntryTabKey = id => id;
            const projectTabKey = id => id;
            const projectTabLabel = () => 'Project settings';
            const projectTabIcon = () => 'i-lucide-settings';
            const fileTabKey = file => file.path;
            const fileIcon = () => 'i-lucide-file';
            const KNOWLEDGE_TAB_KEY='knowledge';
          `
          return `<script setup>${setup}const {${['mode','viewsOpen','mobileLayout','mobileTitleButton','otherEditors','entries','current','tabs','primaryIcon','primaryLabel','conversationTitle','knowledgeEnabled'].join(',')}}=toRefs(state);</script>
            <template><div>${components.map((c,i) => `<template v-if="mode===${i}">${c.template}</template>`).join('')}
              <button id="diagnosis-trigger" ref="diagnosisTrigger" @click="diagnosisOpen=true">Diagnosis</button>
              <DiagnosisDialog v-if="diagnosisOpen" :return-focus="diagnosisTrigger" @close="diagnosisOpen=false"><button id="trace-control">Trace</button></DiagnosisDialog>
            </div></template>
            <style scoped>${components.map(c=>c.style).join('\n')}</style>`
        },
        configureServer(server) {
          server.middlewares.use((request, response, next) => {
            if (request.url !== '/__views') return next()
            response.setHeader('Content-Type', 'text/html')
            response.end('<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><main id="app" style="padding:16px"></main><script type="module" src="/view-entry.ts"></script></body></html>')
          })
        },
      }],
      server: { host: '127.0.0.1', port: 0 },
    })
    let child: ReturnType<typeof spawn> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await server.listen()
      const url = server.resolvedUrls?.local[0]
      assert.ok(url)
      await mkdir(join(directory, 'profile'))
      await writeFile(join(directory, 'main.cjs'), `
        const assert = require('node:assert/strict');
        const {join} = require('node:path');
                const {setTimeout:delay} = require('node:timers/promises');
        const {app,BrowserWindow} = require('electron');
        app.setPath('userData',join(process.cwd(),'profile'));
        app.on('window-all-closed',()=>{});
        async function main() {
          await app.whenReady();
          const window = new BrowserWindow({show:false,width:1200,height:1000,
            webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false,backgroundThrottling:false}});
          const execute = code => window.webContents.executeJavaScript(code);
          const wait = async code => {
            const deadline=Date.now()+10000;
            while(Date.now()<deadline) {if(await execute(code)) return;await delay(40);}
            throw new Error('Timed out: '+code+'\\n'+await execute('document.body.innerText'));
          };
          const click = label => execute('Array.from(document.querySelectorAll("button")).find(b=>b.textContent.trim()==='+JSON.stringify(label)+').click()');
          try {
            await window.loadURL(new URL('__views',process.env.VIEW_SHEET_SMOKE_URL).href);
            await wait('!!document.querySelector(".mobile-view-row")');
            for(const mode of [0,1]) for(const dir of ['ltr','rtl']) for(const width of [320,390,700]) {
              window.setContentSize(width,1000);
              await execute('window.fixture.mode='+mode+';window.fixture.viewsOpen=true;document.documentElement.dir='+JSON.stringify(dir));
              await delay(250);
              const geometry = await execute(\`(() => {
                const content=document.querySelector('.mobile-sheet-content'), box=content.getBoundingClientRect(), css=getComputedStyle(content);
                const left=box.left+parseFloat(css.paddingLeft), right=box.right-parseFloat(css.paddingRight);
                return Array.from(content.querySelectorAll('.mobile-view-row')).map(row=>{
                  const r=row.getBoundingClientRect(),main=row.querySelector('button'),m=main.getBoundingClientRect(),close=row.querySelector('.mobile-view-close'),c=close?.getBoundingClientRect();
                  return {left:r.left,right:r.right,expectedLeft:left,expectedRight:right,mainLeft:m.left,mainRight:m.right,height:m.height,scroll:main.scrollWidth,client:main.clientWidth,
                    close:c?{left:c.left,right:c.right,width:c.width,height:c.height}:null,
                    selected:main.getAttribute('aria-current')==='page', background:getComputedStyle(row).backgroundColor,
                    nested:!!row.querySelector('button button')};
                });
              })()\`);
              assert.equal(geometry.length,mode===0?6:4);
              for(const row of geometry) {
                assert.ok(Math.abs(row.left-row.expectedLeft)<1,JSON.stringify(row));
                assert.ok(Math.abs(row.right-row.expectedRight)<1,JSON.stringify(row));
                assert.ok(row.height>=44);assert.equal(row.nested,false);
                assert.ok(row.scroll<=row.client+1,JSON.stringify(row));
                if(row.selected) assert.notEqual(row.background,'rgba(0, 0, 0, 0)');
                if(row.close) {
                  assert.equal(row.close.width,44);assert.ok(row.close.height>=44);
                  assert.ok(Math.abs(dir==='ltr'?row.mainRight-row.close.left:row.mainLeft-row.close.right)<1,JSON.stringify(row));
                  assert.ok(Math.abs(dir==='ltr'?row.close.right-row.right:row.close.left-row.left)<1,JSON.stringify(row));
                } else {
                  assert.ok(Math.abs(row.mainLeft-row.left)<1 && Math.abs(row.mainRight-row.right)<1,JSON.stringify(row));
                }
              }
              assert.equal(await execute('document.documentElement.scrollWidth<=innerWidth'),true);
            }
            for(const mode of [0,1]) {
              await execute('window.fixture.mode='+mode+';window.fixture.viewsOpen=true;window.fixture.closed=[];window.fixture.activated=[]');
              await delay(100);
              await execute('document.querySelector(".mobile-view-close").focus()');
              assert.equal(await execute('document.activeElement.getAttribute("aria-label").length>0'),true);
              await execute('document.activeElement.click()');
              assert.deepEqual(await execute('Array.from(window.fixture.closed)'),['draft']);
              assert.deepEqual(await execute('Array.from(window.fixture.activated)'),[]);
              assert.equal(await execute('window.fixture.viewsOpen'),true);
              await execute('document.querySelector(".mobile-view-row button").focus();document.querySelector(".mobile-view-row button").click()');
              assert.deepEqual(await execute('Array.from(window.fixture.activated)'),['draft']);
              assert.equal(await execute('window.fixture.viewsOpen'),false);
            }
            for (const width of [390, 1200]) {
              window.setContentSize(width, 720);
              await wait('matchMedia("(max-width: 700px)").matches==='+String(width<=700));
              await execute('document.querySelector("#diagnosis-trigger").focus();document.querySelector("#diagnosis-trigger").click()');
              await wait('document.querySelector(".diagnosis-dialog")?.matches(":modal")');
              assert.equal(await execute('document.activeElement?.classList.contains("diagnosis-close")'),true);
              await execute('document.querySelector("#diagnosis-trigger").focus()');
              assert.equal(await execute('document.activeElement?.classList.contains("diagnosis-close")'),true,'native dialog blocks background focus');
              await execute('document.querySelector(".diagnosis-dialog .hover-info-anchor").dispatchEvent(new PointerEvent("pointerenter",{pointerType:"mouse"}))');
              await wait('!!document.querySelector(".diagnosis-dialog .shared-hover-info")');
              assert.equal(await execute('(()=>{const r=document.querySelector(".diagnosis-dialog").getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight})()'),true);
              await execute('document.querySelector(".diagnosis-dialog").dispatchEvent(new Event("cancel",{cancelable:true}))');
              await wait('!document.querySelector(".diagnosis-dialog")');
              assert.equal(await execute('document.activeElement?.id'), 'diagnosis-trigger');
            }
            console.log('VIEW_SHEET_SMOKE_OK');
          } finally {window.destroy();}
        }
        main().then(()=>app.exit(0),error=>{console.error(error);app.exit(1)});
      `)
      const env: NodeJS.ProcessEnv = { VIEW_SHEET_SMOKE_URL: url }
      for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'Path', 'ComSpec', 'PATHEXT', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR']) {
        if (process.env[key] !== undefined) env[key] = process.env[key]
      }
      for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'TEMP', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) env[key] = directory
      child = spawn(desktopRequire('electron') as string, [join(directory, 'main.cjs')], {
        cwd: directory, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      })
      let output = ''
      child.stdout!.setEncoding('utf8').on('data', chunk => { output += chunk })
      child.stderr!.setEncoding('utf8').on('data', chunk => { output += chunk })
      timer = setTimeout(() => child?.kill(), 45_000)
      const [code] = await once(child, 'close')
      assert.equal(code, 0, output)
      assert.match(output, /VIEW_SHEET_SMOKE_OK/)
    } finally {
      if (timer) clearTimeout(timer)
      if (child && child.exitCode === null) {
        const closed = once(child, 'close')
        child.kill()
        await closed
      }
      await server.close()
      await rm(join(directory, 'profile'), { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
    }
  })
})

test('SessionDiagnosis transitions, ToolSets tab, and removal of Stats tab work in rendered Electron browser', {
  timeout: 60_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'Electron requires a display server.' : false,
}, async () => {
  await withTempWorkspace(async directory => {
    const server = await createServer({
      optimizeDeps: { noDiscovery: true, include: ['vue'], entries: [] }, configFile: false, root: resolve(root, 'app'), logLevel: 'error',
      cacheDir: join(directory, 'vite-cache'),
      plugins: [vue(), UnoCSS({ configFile: resolve(root, 'app', 'unocss.config.ts') }), {
        name: 'diagnosis-toolsets-fixture',
        resolveId: id => id === '/diag-entry.ts' ? '\0diag-entry' : id === '/diag-fixture.vue' ? resolve(root, 'app/diag-fixture.vue').replaceAll('\\', '/') : undefined,
        load(id) {
          if (id === '\0diag-entry') return `import 'uno.css';import '/src/styles.css';import {createApp} from 'vue';import Fixture from '/diag-fixture.vue';createApp(Fixture).mount('#app');`
          if (id !== resolve(root, 'app/diag-fixture.vue').replaceAll('\\', '/')) return
          return `<script setup>
            import { ref } from 'vue';
            import DiagnosisDialog from '/src/components/DiagnosisDialog.vue';
            import SessionDiagnosis from '/src/components/SessionDiagnosis.vue';
            const open = ref(false);
            const trigger = ref();
            const section = ref('trace');
            const working = ref(false);
            window.toggleWorking = () => { working.value = !working.value };
            const apiBase = location.origin;
          </script>
          <template>
            <button id="open-diag" ref="trigger" @click="open = true">Open diagnosis</button>
            <DiagnosisDialog v-if="open" :return-focus="trigger" @close="open = false">
              <SessionDiagnosis v-model:section="section" :api-base="apiBase" session-id="web:diag-fixture"
                :physical-id="null" :active="true" :can-read-trace="false" :working="working" compaction-summary="" />
            </DiagnosisDialog>
          </template>`
        },
        configureServer(server) {
          server.middlewares.use((request, response, next) => {
            if (request.url === '/__diag') {
              response.setHeader('Content-Type', 'text/html')
              response.end('<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><main id="app" style="padding:16px"></main><script type="module" src="/diag-entry.ts"></script></body></html>')
              return
            }
            if (request.url?.startsWith('/api/sessions/web%3Adiag-fixture/context')) {
              response.setHeader('Content-Type', 'application/json')
              response.end(JSON.stringify({
                key: 'web:diag-fixture',
                source: 'active-history',
                systemPrompt: '# Information\n\n## Runtime\n\n' + 'Runtime details.\n\n'.repeat(100) + '---\n\n# Behavior\n\n## Files\nUse read/write.',
                tools: [{ name: 'read', description: 'Read files' }, { name: 'exec', description: 'Run shell' }],
                toolsets: [
                  {
                    id: 'files',
                    kind: 'builtin',
                    description: 'Workspace selection, file reading, searching and exact text editing',
                    tools: ['workspace_use', 'read', 'search', 'write'],
                    dynamicTools: [],
                    vfsPrefixes: ['v:project', 'v:devices'],
                    informationSections: ['toolset-info:files'],
                    informationSummary: 'Device Inventory (owner Web), Attachments',
                    informationContent: '## Attachments\n- Uploaded files: uploads/',
                    behaviorInstruction: '## Files\n\nUse read/write carefully.',
                  },
                  {
                    id: 'project',
                    kind: 'builtin',
                    description: 'Project conventions and coordination',
                    tools: ['message', 'work'],
                    dynamicTools: ['work_create', 'sql'],
                    vfsPrefixes: ['v:works', 'v:sessions'],
                    informationSections: [],
                    informationSummary: 'Work context freshness',
                    behaviorInstruction: '## Project & Coordination\n\nManage conventions in v:project/conventions.md.',
                  },
                ],
              }))
              return
            }
            next()
          })
        },
      }],
      server: { host: '127.0.0.1', port: 0 },
    })
    let child: ReturnType<typeof spawn> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await server.listen()
      const url = server.resolvedUrls?.local[0]
      assert.ok(url)
      await mkdir(join(directory, 'profile'))
      await writeFile(join(directory, 'main.cjs'), `
        const assert = require('node:assert/strict');
        const { join } = require('node:path');
        const { setTimeout: delay } = require('node:timers/promises');
        const { app, BrowserWindow } = require('electron');
        app.setPath('userData', join(process.cwd(), 'profile'));
        app.on('window-all-closed', () => {});
        async function main() {
          await app.whenReady();
          const window = new BrowserWindow({ show: false, width: 1200, height: 860,
            webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false } });
          const execute = code => window.webContents.executeJavaScript(code);
          const wait = async code => {
            const deadline = Date.now() + 10000;
            while (Date.now() < deadline) { if (await execute(code)) return; await delay(30); }
            throw new Error('Timed out: ' + code + '\\n' + await execute('document.body.innerText'));
          };
          window.webContents.on('console-message', (_e, _lvl, msg) => console.log('[page]', msg));
          try {
            await window.loadURL(new URL('__diag', process.env.DIAG_SMOKE_URL).href);
            await wait('!!document.querySelector("#open-diag")');
            await execute('document.querySelector("#open-diag").focus(); document.querySelector("#open-diag").click()');
            await wait('document.querySelector(".diagnosis-dialog")?.classList.contains("is-open")');
            // Verify CSS transition is configured on the dialog.
            const transitionProp = await execute('getComputedStyle(document.querySelector(".diagnosis-dialog")).transitionProperty');
            assert.match(transitionProp, /opacity/);
            assert.match(transitionProp, /transform/);
            // Verify tabs: Trace, System prompt, ToolSets, Tools — no Statistics tab.
            const tabIds = await execute('[...document.querySelectorAll("[role=tab]")].map(b => b.id)');
            assert.deepEqual(tabIds, ['diagnosis-trace-tab', 'diagnosis-prompt-tab', 'diagnosis-toolsets-tab', 'diagnosis-tools-tab']);
            // Switch to ToolSets tab and verify table rows & detail expansion.
            await execute('document.querySelector("#diagnosis-toolsets-tab").click()');
            await wait('document.querySelectorAll(".toolsets-table tbody tr").length === 2');
            const firstRowText = await execute('document.querySelector(".toolsets-table tbody tr").innerText');
            assert.match(firstRowText, /files/);
            assert.match(firstRowText, /v:project\\//);
            assert.match(firstRowText, /Device Inventory/);
            await execute('document.querySelector(".toolsets-table tbody tr").click()');
            await wait('!!document.querySelector(".toolset-detail")');
            const detailText = await execute('document.querySelector(".toolset-detail").innerText');
            assert.match(detailText, /Use read\\/write carefully/);
            assert.match(detailText, /Uploaded files/);
            for (const [width, height] of [[1200, 860], [390, 560]]) {
              window.setContentSize(width, height);
              await wait('innerWidth === ' + width);
              await execute('document.querySelector("#diagnosis-prompt-tab").click()');
              await wait('document.querySelector("#diagnosis-prompt").innerText.includes("Runtime details")');
              const layout = await execute('(() => { ' +
                'const panel = document.querySelector("#diagnosis-prompt"), nav = document.querySelector(".diagnosis-navigation");' +
                'panel.scrollTop = 0; const top = nav.getBoundingClientRect().bottom;' +
                'const clear = panel.querySelector(".context-note").getBoundingClientRect().top >= top;' +
                'panel.scrollTop = panel.scrollHeight;' +
                'return {clear, fixed: nav.getBoundingClientRect().bottom === top, scrolled: panel.scrollTop > 0,' +
                'end: panel.lastElementChild.getBoundingClientRect().bottom <= panel.getBoundingClientRect().bottom + 1}; })()');
              assert.deepEqual(layout, {clear: true, fixed: true, scrolled: true, end: true});
              const duringRefresh = await execute('(async () => { const panel = document.querySelector("#diagnosis-prompt");' +
                'panel.scrollTop = 300; window.toggleWorking(); await Promise.resolve();' +
                'return [panel.getAttribute("aria-busy"), panel.scrollTop]; })()');
              assert.deepEqual(duringRefresh, ['true', 300]);
              await wait('document.querySelector("#diagnosis-prompt").getAttribute("aria-busy") === "false"');
              assert.equal(await execute('document.querySelector("#diagnosis-prompt").scrollTop'), 300);
              await execute('document.querySelector("#diagnosis-tools-tab").click()');
            }
            // Close via button — transitions through is-closing before unmounting and restores focus.
            await execute('document.querySelector(".diagnosis-close").click()');
            await wait('!document.querySelector(".diagnosis-dialog")');
            assert.equal(await execute('document.activeElement?.id'), 'open-diag');
            console.log('DIAGNOSIS_TOOLSETS_SMOKE_OK');
          } finally { window.destroy(); }
        }
        main().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
      `)
      const env: NodeJS.ProcessEnv = { DIAG_SMOKE_URL: url }
      for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'Path', 'ComSpec', 'PATHEXT', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR']) {
        if (process.env[key] !== undefined) env[key] = process.env[key]
      }
      for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'TEMP', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) env[key] = directory
      child = spawn(desktopRequire('electron') as string, [join(directory, 'main.cjs')], {
        cwd: directory, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      })
      let output = ''
      child.stdout!.setEncoding('utf8').on('data', chunk => { output += chunk })
      child.stderr!.setEncoding('utf8').on('data', chunk => { output += chunk })
      timer = setTimeout(() => child?.kill(), 45_000)
      const [code] = await once(child, 'close')
      assert.equal(code, 0, output)
      assert.match(output, /DIAGNOSIS_TOOLSETS_SMOKE_OK/)
    } finally {
      if (timer) clearTimeout(timer)
      if (child && child.exitCode === null) {
        const closed = once(child, 'close')
        child.kill()
        await closed
      }
      await server.close()
      await rm(join(directory, 'profile'), { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
    }
  })
})
