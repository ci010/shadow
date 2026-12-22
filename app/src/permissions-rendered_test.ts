import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { createServer } from 'vite'
import { withTempWorkspace } from '../../src/testing/workspace.ts'

const desktopRequire = createRequire(new URL('../../desktop/package.json', import.meta.url))
const fixture = `
  import { createApp, h } from 'vue'
  import Prompt from '/src/components/PermissionPrompt.vue'
  import Settings from '/src/components/PermissionSettings.vue'
  import '/src/styles.css'
  const apiBase = location.origin
  const resource = { deviceId: 'child', capability: 'desktop.control', label: '<b>Desktop</b>', resourceId: 'resource' }
  const state = {
    pending: ['one', 'two'].map(id => ({ ...resource, id, requestedBy: 'origin', expiresAt: new Date(Date.now()+60000).toISOString() })),
    entries: [{ ...resource, key: 'k', decision: 'ask' }], activity: []
  }
  const copies = ['active', 'idle'].map(id => ({ id, label: id, projectId: 'origin', createdAt: new Date().toISOString(), active: id === 'active' }))
  window.actions = []
  window.fetch = async (url, init) => {
    if (init.body) {
      const body = JSON.parse(init.body)
      actions.push(body)
      if (body.action === 'resolve') state.pending.shift()
      if (body.action === 'set') state.entries[0].decision = body.decision
    }
    if (window.corrupt && !init.body && url.pathname.endsWith('/permissions')) return new Response(null, { status: 500 })
    return Response.json(url.pathname.endsWith('/copies') ? { copies: init.body ? copies.slice(0,1) : copies } : state)
  }
  createApp({render: () => [h(Prompt,{apiBase}),h(Settings,{apiBase})]}).mount('#app')
`

test('permission dialogs focus dismissal, advance the queue, confirm reset and protect active copies at mobile width', {
  timeout: 60_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY,
}, async () => withTempWorkspace(async directory => {
  const server = await createServer({
    configFile: false, envDir: false, root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'error',
    cacheDir: join(directory, 'cache'), server: { host: '127.0.0.1', port: 0 },
    optimizeDeps: { noDiscovery: true, include: ['vue', 'vue-i18n'] },
    plugins: [vue(), {
      name: 'permissions-fixture',
      resolveId: id => id === '/fixture.ts' ? '\0fixture' : undefined,
      load: id => id === '\0fixture' ? fixture : undefined,
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url !== '/') return next()
          res.setHeader('Content-Type', 'text/html')
          res.end('<!doctype html><div id="app"></div><script type="module" src="/fixture.ts"></script>')
        })
      },
    }],
  })
  try {
    await server.listen()
    const url = server.resolvedUrls?.local[0]
    assert.ok(url)
    const file = join(directory, 'main.cjs')
    await writeFile(file, `
      const {app, BrowserWindow} = require('electron')
      const assert = require('node:assert/strict')
      const delay = require('node:timers/promises').setTimeout
      app.setPath('userData', process.cwd())
      app.whenReady().then(async () => {
        const win = new BrowserWindow({show:false,width:340,height:740,webPreferences:{backgroundThrottling:false,sandbox:true}})
        const run = code => win.webContents.executeJavaScript(code)
        await win.loadURL(${JSON.stringify(url)})
        for (let i=0;i<200 && !await run('!!document.querySelector("dialog[open]")');i++) await delay(50)
        assert.equal(await run('document.activeElement.textContent.trim()'), 'Dismiss')
        assert.equal(await run('document.querySelector("dialog[open] b")'), null)
        assert.equal(await run('document.querySelector("dialog[open]").scrollWidth <= document.querySelector("dialog[open]").clientWidth'), true)
        await run('document.querySelector(".choices .primary").click()')
        await run('document.activeElement.click()')
        assert.deepEqual(await run('actions'), [{action:'resolve',id:'one',decision:'once'},{action:'resolve',id:'two',decision:'dismiss'}])
        await run('document.querySelector(".row .ui-select-trigger").click()')
        await run('document.querySelectorAll("[role=option]")[1].click()')
        assert.deepEqual(await run('actions.at(-1)'),{action:'set',key:'k',decision:'allow'})
        assert.equal(await run('document.querySelector(".row .destructive").disabled'),true)
        await run('document.querySelector(".row .destructive:enabled").click()')
        assert.equal(await run('actions.length'),3)
        await run('document.querySelector("dialog[open] .destructive").click()')
        assert.deepEqual(await run('actions.at(-1)'),{id:'idle'})
        await run('window.corrupt = true; document.querySelector(".permissions header button").click()')
        assert.equal(await run('!!document.querySelector(".permissions [role=alert]")'), true)
        await run('document.querySelector(".reset").click()')
        assert.equal(await run('actions.length'),4)
        await run('document.querySelector("dialog[open] .destructive").click()')
        assert.deepEqual(await run('actions.at(-1)'),{action:'reset'})
        console.log('PERMISSIONS_OK'); app.exit(0)
      }).catch(error => {console.error(error);app.exit(1)})
    `)
    const env = { ...process.env, HOME: directory, USERPROFILE: directory, APPDATA: directory, LOCALAPPDATA: directory }
    delete (env as NodeJS.ProcessEnv).ELECTRON_RUN_AS_NODE
    const child = spawn(desktopRequire('electron'), [file], { cwd: directory, env, timeout: 45_000 })
    let log = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk })
    const [status] = await once(child, 'close')
    assert.equal(status, 0, log)
    assert.match(log, /PERMISSIONS_OK/)
  } finally { await server.close() }
}))
