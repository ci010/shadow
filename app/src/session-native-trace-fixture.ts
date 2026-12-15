import assert from 'node:assert/strict'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Bundled for the desktop test process, not imported by the web application.
const { app, BrowserWindow } = require('electron')
app.setPath('userData', join(process.cwd(), 'profile'))

async function main() {
  await app.whenReady()
  const window = new BrowserWindow({ show: false, width: 390, height: 844 })
  const run = (code: string) => window.webContents.executeJavaScript(code)
  await window.loadURL(`${process.env.TRACE_SMOKE_URL}/__trace`)
  const deadline = Date.now() + 10000
  while (!await run(`!!document.querySelector('.native-index')`) && Date.now() < deadline) await delay(50)
  assert.match(await run(`document.querySelector('.native-index summary').textContent`), /Recorded starts: 1/)
  assert.equal(await run(`document.querySelector('.trace-metrics > div:last-child strong').textContent.trim()`), '1')
  await run(`{
    const search = document.querySelector('.trace-search input');
    search.value = 'video_1 frames=3';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  }`)
  assert.equal(await run(`document.querySelector('.native-index').open`), true)
  assert.match(await run(`document.querySelector('.native-index button').textContent`), /video_read ×1.*video_metadata ×0/)
  await run(`document.querySelector('.native-index button').click()`)
  const trace = await run(`document.querySelector('.span-inspector .native-trace').innerText`)
  assert.match(trace, /Request attempt.*Valid provider response.*Native tool started.*video_1.*Native tool ended.*frames=3/s)
  assert.equal(await run(`document.querySelector('.native-trace ol').scrollWidth <= document.querySelector('.native-trace ol').clientWidth`), true)
  console.log('TRACE_RENDERED_SMOKE_OK')
}

main().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
