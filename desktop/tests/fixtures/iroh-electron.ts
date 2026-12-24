import { join } from 'node:path'
import { app, BrowserWindow, session } from 'electron'
import { installRuntimeRequestAuthorization } from '../../src/runtime-authorization.ts'

// Serialized into the sandbox. The credential stays entirely in the host.
async function renderer(endpoint: string, folder: string, size: number) {
  const projects = await fetch(endpoint + '/api/projects')
  if (!projects.ok || !(await projects.json()).projects.some((p: { id: string }) => p.id === 'default')) {
    throw Error(`project fetch: ${projects.status}`)
  }
  const live = endpoint + '/api/live/ws'
  const ticket = await fetch(live, { method: 'POST' })
  if (!ticket.ok) throw Error(`live ticket: ${ticket.status}`)
  const { protocol, proof } = await ticket.json()
  const ws = new WebSocket(live.replace('http:', 'ws:'), [protocol, proof])
  const closed = new Promise<void>(resolve => { ws.onclose = () => resolve() })
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => ws.send(JSON.stringify({ type: 'subscribe', id: 1, subscriptions: [{ topic: { kind: 'projects' } }] }))
    ws.onmessage = e => JSON.parse(e.data).type === 'subscribed' ? resolve() : reject(Error('subscription rejected'))
    ws.onerror = () => reject(Error('live upgrade failed'))
  })
  await new Promise<void>((resolve, reject) => {
    const frame = document.createElement('iframe')
    window.addEventListener('message', e => {
      if (e.source !== frame.contentWindow || ![401, 403, 404, 'blocked'].includes(e.data)) reject(Error('iframe ticket isolation failed'))
      else resolve()
    }, { once: true })
    frame.srcdoc = `<script>fetch(${JSON.stringify(live)},{method:'POST'}).then(r=>parent.postMessage(r.status,'*'),()=>parent.postMessage('blocked','*'))</script>`
    document.body.append(frame)
  })
  const url = `${endpoint}/projects/default/api/folders/${folder}/raw?path=media.mp4`
  const start = 12345, end = size - 987
  const response = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } })
  if (response.status !== 206 || response.headers.get('Content-Range') !== `bytes ${start}-${end}/${size}`) {
    throw Error(`bad range: ${response.status} ${response.headers.get('Content-Range')}`)
  }
  const reader = response.body!.getReader()
  let offset = start
  while (true) {
    const { done, value } = await reader.read().catch(error => {
      throw Error(`Range read failed at byte ${offset} of ${end + 1}: ${error.message}`)
    })
    if (done) break
    for (const byte of value) if (byte !== offset++ % 251) throw Error(`bad byte ${offset - 1}`)
  }
  if (offset !== end + 1 || ws.readyState !== WebSocket.OPEN) throw Error('truncated response or premature disconnect')
  Object.assign(window, { labClosed: closed })
}

app.setPath('userData', join(process.cwd(), 'profile'))
app.on('window-all-closed', () => {})
async function run() {
  const { readFile, unlink } = await import('node:fs/promises')
  const path = join(process.cwd(), 'fixture-grant.json')
  const input = await readFile(path, 'utf8')
  await unlink(path)
  const { token, endpoint, folder, size } = JSON.parse(input)
  await app.whenReady()
  const target = session.defaultSession
  target.webRequest.onBeforeRequest((details, callback) => {
    const url = new URL(details.url)
    callback({ cancel: url.protocol !== 'file:' && url.origin.replace('ws:', 'http:') !== endpoint })
  })
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  try {
    const update = installRuntimeRequestAuthorization(target, details => details.webContentsId === win.webContents.id)
    update({ apiBase: endpoint, launchToken: '', deviceGrant: async () => token })
    await win.loadFile(join(process.cwd(), 'ui', 'index.html'))
    await win.webContents.executeJavaScript(`(${renderer})(...${JSON.stringify([endpoint, folder, size])})`)
    console.log('PAIRED_STREAM_OK')
    await win.webContents.executeJavaScript('window.labClosed')
    console.log('PAIRED_DISCONNECTED')
  } finally { win.destroy() }
}
const timeout = setTimeout(() => { console.error('Electron transport timeout'); app.exit(1) }, 35_000)
run().then(() => { clearTimeout(timeout); app.exit(0) }, error => { console.error(error); app.exit(1) })
