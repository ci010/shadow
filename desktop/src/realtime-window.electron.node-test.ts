import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { realtimeState } from './realtime-contract.js'

const listening = { locale: 'zh-CN', phase: 'listening', level: 0.92, text: '整理今天的会议记录', tasks: 2 }
test('realtime accepts only bounded display data', () => {
  for (const bad of [{ phase: 'tool' }, { locale: 'fr' }, { text: {} }, { level: NaN }, { tasks: 0.1 }]) {
    assert.equal(realtimeState({ ...listening, ...bad }), undefined)
  }
  assert.deepEqual(realtimeState({ ...listening, level: 2, tasks: -1, text: 'a'.repeat(120), extra: 'ignored' }),
    { ...listening, level: 1, tasks: 0, text: 'a'.repeat(96) })
})

test('isolated Electron realtime bar is gesture-bound, script-free and owned by one document', {
  timeout: 45_000, skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY,
}, async t => {
  const root = resolve(import.meta.dirname, '../../.tmp')
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(join(root, 'realtime-'))
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }))
  await writeFile(join(directory, 'index.html'), '<!doctype html><title>Realtime test</title>')
  await writeFile(join(directory, 'other.html'), '<!doctype html><title>Other</title>')
  const preload = join(directory, 'preload.cjs')
  const main = join(directory, 'fixture.cjs')
  const options = { bundle: true, platform: 'node', format: 'cjs' } as const
  await build({ ...options, external: ['electron'], entryPoints: [join(import.meta.dirname, 'preload.ts')], outfile: preload })
  await build({ ...options, external: ['electron'], outfile: main, stdin: { resolveDir: import.meta.dirname, contents: `
    import assert from 'node:assert/strict'
    import { once } from 'node:events'
    import { join } from 'node:path'
    import { writeFile } from 'node:fs/promises'
    import { setTimeout as delay } from 'node:timers/promises'
    import { app, BrowserWindow } from 'electron'
    import { installRealtimeWindow } from './realtime-window.ts'
    import { resolveRendererTarget } from './renderer-target.ts'
    app.whenReady().then(async () => {
      const target = resolveRendererTarget({ rendererDistPath: __dirname })
      const preload = join(__dirname, 'preload.cjs')
      const owner = new BrowserWindow({ width: 320, height: 120, webPreferences: { preload, sandbox: true } })
      installRealtimeWindow(owner, target, preload)
      const run = (code, user = false) => owner.webContents.executeJavaScript(code, user)
      await owner.loadFile(target.filePath)
      const api = 'window.shadowDesktop.realtime'
      const show = api + '.show(' + JSON.stringify(${JSON.stringify(listening)}) + ')'
      const bar = () => BrowserWindow.getAllWindows().find(w => w !== owner)
      await assert.rejects(run(show), /gesture/)
      await run('window.actions = []; window.unsubscribe = '+api+'.onAction(action => actions.push(action)); void 0')
      await run(show, true)
      const w = bar()
      assert(w && w.isAlwaysOnTop() && w.isVisible())
      const wc = w.webContents
      assert.notEqual(wc.session, owner.webContents.session)
      assert.equal(wc.session.isPersistent(), false)
      assert.equal(await wc.executeJavaScript('typeof shadowDesktop + typeof require + typeof shadowDownloads'), 'undefinedundefinedundefined')
      assert.equal(await wc.executeJavaScript('typeof navigator.mediaDevices'), 'undefined')
      const capture = async phase => {
        await delay(150)
        assert.equal(await wc.executeJavaScript('document.body.dataset.phase'), phase)
        assert(await wc.executeJavaScript('document.body.scrollWidth <= innerWidth'))
        const image = await wc.capturePage()
        assert(!image.isEmpty())
        if (process.env.SHADOW_REALTIME_SCREENSHOTS) await writeFile(join(process.env.SHADOW_REALTIME_SCREENSHOTS,phase+'.png'), image.toPNG(), { flag: 'wx' })
      }
      await capture('listening')
      const update = state => run(api+'.update('+JSON.stringify(state)+')')
      const acting = { locale:'en', phase:'acting', text:'Summarize notes', level:0.45, tasks:1 }
      await update(acting)
      await capture('acting')
      await update({ ...acting, text:'<img src=x>' })
      await delay(70)
      assert.equal(await wc.executeJavaScript('document.querySelector("#detail").textContent'), '<img src=x>')
      const click = async id => {
        w.focus()
        const pos = await wc.executeJavaScript('(()=>{const r=document.getElementById("'+id+'").getBoundingClientRect();return {x:Math.round(r.x+8),y:Math.round(r.y+8)}})()')
        for (const type of ['mouseDown','mouseUp']) wc.sendInputEvent({ type, ...pos, button:'left', clickCount:1 })
        await delay(100)
      }
      await click('stop')
      await click('open')
      assert(owner.isVisible())
      await click('hide')
      assert.deepEqual(await run('actions'), ['stop','open','hide'])
      assert(!bar())
      await update(acting)
      assert(!bar())
      await run('unsubscribe()')
      await run(show, true)
      await run(api+'.hide()')
      await delay(60)
      assert(!bar())
      await run(show, true)
      await owner.loadFile(join(__dirname, 'other.html'))
      assert(!bar())
      await assert.rejects(run(show, true), /trusted/)
      await owner.loadFile(target.filePath)
      await run(show, true)
      bar().webContents.emit('render-process-gone')
      assert(!bar())
      await run(show, true)
      owner.once('close', event => event.preventDefault())
      owner.close()
      await delay(60)
      assert(!bar() && !owner.isDestroyed())
      await run(show, true)
      owner.webContents.emit('render-process-gone')
      assert(!bar())
      await assert.rejects(run(show, true), /trusted/)
      await owner.loadFile(target.filePath)
      await run(show, true)
      const closed = once(bar(), 'closed')
      owner.destroy()
      await closed
      app.exit(0)
    }).catch(error => { console.error(error); app.exit(1) })
  ` } })
  const electron = createRequire(import.meta.url)('electron') as string
  await promisify(execFile)(electron, ['--user-data-dir=' + join(directory, 'profile'), main], { timeout: 35_000 })
})
