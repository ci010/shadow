// Sandboxed Chromium traffic generator. No preload, no authorization headers, no production profile.
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
app.setPath('userData', process.env.SHADOW_LAB_PROFILE)
const bases = JSON.parse(process.env.SHADOW_LAB_BASES)

// Serialized into the renderer. All measurements are wall clock, including busy event-loop delays.
async function measure(size, live) {
  const small = size === 2
  const up = small ? 2 : 32, parallel = small ? 2 : size / 2
  const MiB = 1024 * 1024
  const timeout = AbortSignal.timeout(45000)
  const ws = new WebSocket((live || location.origin).replace('http:', 'ws:') + '/echo')
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(Error('WebSocket failed')) })
  const latencies = []
  let next = 0
  const pending = new Map()
  ws.onmessage = event => {
    const sent = pending.get(event.data)
    if (sent !== undefined) { latencies.push({ id: Number(event.data), ms: performance.now() - sent }); pending.delete(event.data) }
  }
  const ping = () => {
    const id = String(next++)
    pending.set(id, performance.now())
    ws.send(id)
  }
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
  const timer = setInterval(ping, 10)
  const span = async work => {
    const start = next, at = performance.now()
    latencies.length = 0
    ping() // A short local transfer may finish before the next 10 ms tick.
    await work()
    const seconds = (performance.now() - at) / 1000
    const sent = next - start
    const until = performance.now() + 2000
    while (performance.now() < until && Array.from(pending.keys()).some(id => +id < start + sent)) await delay(10)
    const sorted = latencies.filter(p => p.id >= start && p.id < start + sent).map(p => p.ms).sort((a, b) => a - b)
    if (!sorted.length || sorted.length !== sent || ws.readyState !== WebSocket.OPEN) throw Error('WebSocket stalled')
    const q = p => Number(sorted[Math.floor((sorted.length - 1) * p)].toFixed(2))
    return { elapsed: +seconds.toFixed(3), sent, p50: q(.5), p95: q(.95), max: q(1) }
  }
  const read = async (n, pause = 0) => {
    const r = await fetch('/bytes/' + n, { cache: 'no-store', signal: timeout })
    if (!r.ok) throw Error('download ' + r.status)
    const reader = r.body.getReader()
    if (pause) await delay(pause)
    let bytes = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value[0] !== 0x53 || value.at(-1) !== 0x53) throw Error('Bad download')
      bytes += value.byteLength
    }
    if (bytes !== n * MiB) throw Error('Truncated download')
  }
  try {
    await read(2)
    const idle = await span(() => delay(650))
    const download = await span(() => read(size))
    const payload = new Uint8Array(up * MiB).fill(0x39)
    const upload = await span(async () => {
      const res = await fetch('/upload', { method: 'POST', body: payload, signal: timeout })
      if (Number(await res.text()) !== payload.length) throw Error('Upload truncated')
    })
    const concurrent = await span(() => Promise.all([read(parallel), read(parallel)]))
    const slow = await span(() => read(up, 1500))
    const rate = (n, time) => +(n / time.elapsed).toFixed(2)
    return { idle, download, upload, concurrent, slow, downMiBs: rate(size, download), upMiBs: rate(up, upload),
      parallelMiBs: rate(2 * parallel, concurrent), openPings: pending.size }
  } finally { clearInterval(timer); ws.close() }
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true,
    nodeIntegration: false, backgroundThrottling: false } })
  const size = process.env.SHADOW_LAB_SMALL === '1' ? 2 : 96
  for (const [mode, base, live] of bases) {
    assert.ok(['direct', 'bridge', 'split'].includes(mode))
    await win.loadURL(base + '/page')
    console.log('LAB_START ' + mode)
    const result = await win.webContents.executeJavaScript(`(${measure.toString()})(${size},${JSON.stringify(live || null)})
      .catch(e=>{throw new Error(${JSON.stringify(mode)} + ': ' + String(e))})`)
    console.log('LAB_RESULT ' + JSON.stringify({ mode, ...result }))
  }
  win.destroy()
  app.exit(0)
}).catch(error => { console.error(String(error)); app.exit(1) })
