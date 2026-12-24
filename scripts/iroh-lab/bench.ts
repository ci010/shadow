// Disposable two-host LAN experiment. No Shadow runtime credentials, workspaces, proxies or public relays.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { createConnection, isIPv4 } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { Endpoint, EndpointAddr, EndpointId, RelayMode, type Connection } from '@number0/iroh'
import { WebSocketServer } from 'ws'
import { baseline, listenChild, serveFixture } from './bridge.ts'

const MiB = 1024 ** 2
const block = Buffer.alloc(64 * 1024, 0x53)
const version = baseline ? '1' : '2'
const alpn = Buffer.from('shadow/iroh-lab/' + version)
const liveAlpn = Buffer.from('shadow/iroh-lab/echo/' + version)
const compact = process.argv.includes('--small')
const root = join(import.meta.dirname, '../..')
const bind = async (http: Server, host = '127.0.0.1', port = 0) => {
  http.listen(port, host)
  await once(http, 'listening')
  const addr = http.address()
  assert.ok(addr && typeof addr === 'object')
  return addr.port
}

async function endpoint(host: string) {
  assert.ok(isIPv4(host) && /^(127\.0\.0\.1$|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host))
  const builder = Endpoint.builder()
  builder.applyMinimal()
  builder.relayMode(RelayMode.disabled())
  builder.alpns([alpn, liveAlpn])
  builder.bindAddr(host + ':0')
  // iroh otherwise creates a wildcard IPv6 socket even with an explicit v4 address.
  builder.bindAddr('[::1]:0')
  const ep = await builder.bind()
  assert.ok(ep.boundSockets().every(a => a.startsWith(host + ':') || a.startsWith('[::1]:')))
  return ep
}

function meters() {
  const loop = monitorEventLoopDelay({ resolution: 10 })
  loop.enable()
  const cpu = process.cpuUsage(), start = performance.now()
  const rss = process.memoryUsage.rss()
  let high = rss
  const sampler = setInterval(() => { high = Math.max(high, process.memoryUsage.rss()) }, 25)
  return () => {
    clearInterval(sampler)
    loop.disable()
    const { system, user } = process.cpuUsage(cpu)
    return { cpuPct: Math.round((system + user) / (performance.now() - start) / 10),
      rssStartMiB: Math.round(rss / MiB), rssPeakMiB: Math.round(high / MiB),
      rssEndMiB: Math.round(process.memoryUsage.rss() / MiB), loopP99ms: +(loop.percentile(99) / 1e6).toFixed(1) }
  }
}

async function serve(host: string, peer: string, port: number) {
  assert.ok(isIPv4(peer))
  const ep = await endpoint(host)
  const ws = new WebSocketServer({ noServer: true, maxPayload: 256, perMessageDeflate: false })
  let expected = '', fixture: ReturnType<typeof serveFixture> | undefined
  let live: ReturnType<typeof serveFixture> | undefined
  let sent = 0
  const period = meters()
  const service = (external: boolean) => {
    const http = createServer(async (req, res) => {
      if (req.socket.remoteAddress !== (external ? peer : '127.0.0.1')) { res.destroy(); return }
      res.setHeader('Cache-Control', 'no-store')
      const path = req.url ?? ''
      if (external && /^\/hello\/[a-f0-9]{64}$/.test(path) && !expected) {
        expected = path.slice(7)
        return res.end(JSON.stringify({ id: ep.id().toString(), addr: ep.boundSockets().find(a => a.startsWith(host + ':')) }))
      }
      if (path === '/page') {
        res.setHeader('Content-Type', 'text/html')
        return res.end('<!doctype html><title>Isolated Shadow transport benchmark</title>')
      }
      if (path === '/metrics') return res.end(JSON.stringify({ sent, stats: fixture?.stats() }))
      try {
        if (req.method === 'POST' && path === '/upload') {
          let size = 0
          for await (const buf of req) {
            size += buf.length
            if (size > 32 * MiB || buf[0] !== 0x39 || buf.at(-1) !== 0x39) return res.destroy()
          }
          return res.end(String(size))
        }
        if (/^\/bytes\/(2|32|48|96|256)$/.test(path)) {
          const bytes = Number(path.slice(7)) * MiB
          res.setHeader('Content-Length', bytes)
          const abort = new AbortController()
          res.once('close', () => abort.abort())
          for (let count = 0; count < bytes && !res.destroyed; count += block.length) {
            sent += block.length
            if (!res.write(block)) await once(res, 'drain', { signal: abort.signal })
          }
          return res.end()
        }
      } catch { res.destroy(); return }
      res.writeHead(404); res.end()
    })
    http.on('upgrade', (req, socket, head) => {
      if (req.url !== '/echo' || req.socket.remoteAddress !== (external ? peer : '127.0.0.1')) return socket.destroy()
      ws.handleUpgrade(req, socket, head, client => {
        client.on('error', () => client.terminate())
        client.on('message', data => client.send(data, { binary: false }))
      })
    })
    return http
  }
  const local = service(false), direct = service(true)
  const target = await bind(local)
  await bind(direct, host, port)
  const shutdown = async () => {
    fixture?.close()
    live?.close()
    for (const client of ws.clients) client.terminate()
    ws.close()
    for (const server of [local, direct]) { server.closeAllConnections(); server.close() }
    console.log('LAB_HOST', JSON.stringify({ ...period(), stats: fixture?.stats() }))
    await ep.close()
  }
  console.log(`LAB_READY ${host}:${port} (synthetic traffic only)`)
  const expiry = setTimeout(() => { void shutdown() }, 180_000)
  try {
    while (!ep.isClosed()) {
      const next = await ep.acceptNext()
      if (!next) break
      const conn = await (await next.accept()).connect()
      if (conn.remoteId().toString() !== expected) { conn.close(1n, new Uint8Array()); continue }
      conn.setReceiveWindow(BigInt(4 * MiB))
      if (Buffer.from(conn.alpn()).equals(liveAlpn)) {
        if (live) { conn.close(1n, new Uint8Array()); continue }
        live = serveFixture(conn, target)
        continue
      }
      fixture = serveFixture(conn, target)
      await conn.closed()
      break
    }
  } finally { clearTimeout(expiry); if (!ep.isClosed()) await shutdown() }
}

async function runElectron(direct: string, bridge: string, stats: () => object, realtime?: string) {
  const electron = createRequire(join(root, 'desktop/package.json'))('electron') as string
  const tmp = join(root, '.tmp')
  await mkdir(tmp, { recursive: true })
  const profile = await mkdtemp(join(tmp, 'iroh-lab-'))
  const ab = [['direct', direct], ['bridge', bridge]]
  // Rotate the order for small-link runs to avoid always measuring one path last.
  const rounds = realtime ? [...ab, ['split', bridge, realtime], ab[1], ['split', bridge, realtime], ab[0],
    ['split', bridge, realtime], ...ab] : [...ab, ...ab.toReversed(), ...ab]
  const env = { ...process.env, SHADOW_LAB_PROFILE: profile,
    SHADOW_LAB_SMALL: compact ? '1' : '0', SHADOW_LAB_BASES: JSON.stringify(rounds) }
  Reflect.deleteProperty(env, 'ELECTRON_RUN_AS_NODE')
  const child = spawn(electron, [join(import.meta.dirname, 'renderer.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let sample: ReturnType<typeof meters> | undefined, runs = 0
  child.stderr.pipe(process.stderr)
  const lines = createInterface({ input: child.stdout })
  lines.on('line', text => {
    if (text.startsWith('LAB_START ')) sample = meters()
    if (text.startsWith('LAB_RESULT ')) {
      const result = JSON.parse(text.slice(11))
      console.log(JSON.stringify({ ...result, backend: sample?.(), ...(result.mode === 'bridge' ? { stats: stats() } : {}) }))
      sample = undefined
      runs++
    }
  })
  const timeout = setTimeout(() => child.kill(), 138_000)
  try {
    const [code] = await once(child, 'close')
    assert.equal(code, 0); assert.equal(runs, rounds.length)
  } finally {
    clearTimeout(timeout); sample?.(); lines.close()
    await rm(profile, { force: true, recursive: true, maxRetries: 10, retryDelay: 200 })
  }
}

// Stop reading below Chromium, so even browser-side response prefetch cannot hide an unbounded queue.
async function stalled(direct: string, port: number, stats: Awaited<ReturnType<typeof listenChild>>) {
  const metrics = async () => (await fetch(direct + '/metrics', { signal: AbortSignal.timeout(3000) })).json()
  const initial = await metrics()
  const socket = createConnection({ host: '127.0.0.1', port })
  socket.on('error', () => {})
  socket.write(`GET /bytes/256 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`)
  const produced = []
  try {
    for (let i = 0; i < 6; i++) {
      await delay(750)
      const current = await metrics()
      produced.push((current.sent - initial.sent) / MiB)
    }
    console.log('LAB_BLOCKED', JSON.stringify({ producedMiB: produced, child: stats.stats(), host: (await metrics()).stats }))
    assert.ok(produced[0] > 0 && produced.at(-1)! < 256 && produced.at(-1)! - produced[3] < 1)
  } finally { socket.destroy() }
  await delay(500)
  const hostStats = (await metrics()).stats
  console.log('LAB_CLEANUP', JSON.stringify({ child: stats.stats(), host: hostStats }))
  assert.equal(stats.stats().active, 0)
  assert.equal(hostStats.active, 0)
}

async function run(host: string, peer: string, port: number) {
  assert.ok(isIPv4(peer))
  const ep = await endpoint(host)
  const direct = `http://${peer}:${port}`
  let conn: Connection | undefined
  const timeout = setTimeout(() => { void ep.close() }, 160_000)
  try {
    const response = await fetch(`${direct}/hello/${ep.id()}`, { redirect: 'error', signal: AbortSignal.timeout(5000) })
    const { id, addr } = await response.json()
    assert.ok(typeof addr === 'string' && addr.startsWith(peer + ':') && /^\d+$/.test(addr.split(':')[1]))
    const target = new EndpointAddr(EndpointId.fromString(id), undefined, [addr])
    const live = compact ? await listenChild(await ep.connect(target, liveAlpn)) : undefined
    conn = await ep.connect(target, alpn)
    conn.setReceiveWindow(BigInt(4 * MiB))
    const child = await listenChild(conn)
    try {
      await runElectron(direct, `http://127.0.0.1:${child.port}`, child.stats, live && `http://127.0.0.1:${live.port}`)
      if (live) console.log('LAB_LIVE', JSON.stringify(live.stats()))
      await stalled(direct, child.port, child)
      console.log('LAB_PATH', JSON.stringify({ direct: conn.paths().some(p => p.isSelected && p.isIp), stats: conn.stats() }))
    } finally { live?.close(); child.close() }
  } finally { clearTimeout(timeout); conn?.close(0n, new Uint8Array()); await ep.close() }
}

const [role, own, peer, raw] = process.argv.slice(2)
assert.ok(['serve', 'run'].includes(role) && Number(raw) >= 1024 && Number(raw) <= 65535,
  'bench.ts serve|run <local-private-ip> <peer-private-ip> <tcp-port>')
await (role === 'serve' ? serve : run)(own, peer, Number(raw))
