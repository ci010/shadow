import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { EventEmitter, once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createConnection } from 'node:net'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { createHash } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import { Hono } from 'hono'
import WS from 'ws'
import { createServer } from 'vite'
import config, { desktopBackendRouting } from '../vite.config.ts'
import unoConfig from '../unocss.config.ts'
import { GatewayClientAddressRegistry, registerGatewayRoutes, serveGateway } from '../../src/gateway/server.ts'
import { upgradeGatewayWebSocket } from '../../src/gateway/websocket.ts'

// A second Vite server must never replace the live app's optimizer metadata.
async function isolatedCache(t: TestContext): Promise<string> {
  const directory = await mkdtemp(resolve('.shadow-test-vite-cache-'))
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }))
  return directory
}

assert.equal(config.server!.host, process.env.VITE_DEV_HOST ?? '127.0.0.1', 'Development defaults to loopback; LAN binding requires explicit opt-in')

test('mobile entry does not wait for external fonts; the desktop entry is unchanged', async t => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8')
  const root = await isolatedCache(t)
  const plugin = config.plugins!.find(p => (p as { name?: string })?.name === 'shadow-offline-mobile-entry')
  assert.ok(plugin)
  for (const mode of ['mobile', 'development']) {
    const vite = await createServer({
      root, mode, configFile: false, envFile: false, plugins: [plugin], logLevel: 'silent',
      optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, watch: null },
    })
    try {
      const entry = await vite.transformIndexHtml('/index.html', html)
      assert.equal(/fonts\.(googleapis|gstatic)\.com/.test(entry), mode !== 'mobile')
      assert.match(entry, /src="\/src\/main\.ts"/)
      assert.match(entry, /favicon\.png/)
    } finally { await vite.close() }
  }
})

test('Vite never serves a local PIN file through filesystem or raw module URLs', async t => {
  const root = await mkdtemp(resolve('.shadow-test-vite-pin-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, '.pin')
  await writeFile(file, 'synthetic-private-pin')
  const vite = await createServer({
    root, configFile: false, envFile: false, logLevel: 'silent',
    cacheDir: await isolatedCache(t),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { host: '127.0.0.1', port: 0, strictPort: false, watch: null, fs: config.server!.fs },
  })
  t.after(() => vite.close())
  const appEntry = fileURLToPath(new URL('../index.html', import.meta.url)).replaceAll('\\', '/')
  const workspaceFile = fileURLToPath(new URL('../../workspace/private.txt', import.meta.url)).replaceAll('\\', '/')
  assert.equal(vite.config.fsDenyGlob(appEntry), false, 'A parent directory named Workspace must not deny the app entry')
  assert.equal(vite.config.fsDenyGlob(workspaceFile), true, 'Repository-local workspace data remains denied')
  await vite.listen()
  const base = vite.resolvedUrls?.local[0]
  assert(base)
  for (const path of ['/.pin', '/.pin?raw', `/@fs/${file.replaceAll('\\', '/')}`, `/@fs/${file.replaceAll('\\', '/')}?raw`]) {
    const response = await fetch(new URL(path, base))
    assert.notEqual(response.status, 200)
    assert.doesNotMatch(await response.text(), /synthetic-private-pin/)
  }
})

test('Vite 8 transforms Vue and proxies inventory without intercepting the Nodes page', { timeout: 90_000 }, async (t) => {
  const backend = createHttpServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ path: request.url }))
  })

  backend.listen(0, '127.0.0.1')
  await once(backend, 'listening')
  t.after(() => { backend.closeAllConnections(); backend.close() })
  const address = backend.address()
  assert.ok(address && typeof address !== 'string')
  assert.ok(config.server?.proxy?.['/nodes/v1'])
  const target = `http://127.0.0.1:${address.port}`
  // Do not inherit the running desktop development process's IPC mode.
  const routing = desktopBackendRouting(false)
  const vite = await createServer({
    ...config,
    plugins: [...config.plugins!.filter(plugin => (plugin as { name?: string })?.name !== 'shadow-desktop-backend'), routing.plugin],
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    envFile: false,
    logLevel: 'silent',
    cacheDir: await isolatedCache(t),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: {
      ...config.server,
      host: '127.0.0.1',
      port: 0,
      strictPort: false,
      watch: null,
      proxy: Object.fromEntries(Object.entries(routing.proxy).map(([path, proxy]) => [
        path, { ...(typeof proxy === 'string' ? {} : proxy), target },
      ])),
    },
  })
  t.after(() => vite.close())
  await vite.listen()
  const base = vite.resolvedUrls?.local[0]
  assert.ok(base)
  // Cold UnoCSS/Vue transforms share this budget on slower native CI runners.
  const signal = AbortSignal.timeout(60_000)
  const icons = await fetch(new URL('/@id/__x00__/__uno.css', base), { signal })
  assert.equal(icons.status, 200)
  const iconCss = await icons.text()
  const expectedIcons = [...new Set(unoConfig.content.inline[0]().match(/\bi-(?:lucide|simple-icons)-[a-z0-9]+(?:-[a-z0-9]+)*/g))]
  assert.ok(expectedIcons.length > 30, 'Scan actual application icon references')
  for (const icon of expectedIcons) {
    assert.ok(iconCss.includes(`.${icon}{`) || iconCss.includes(`.${icon},`),
      `${icon} must be available before any Vue route is requested`)
  }
  assert.match(iconCss, /data:image\/svg\+xml/)
  for (const utility of ['flex-col', 'min-w-0', 'items-center', 'justify-between', 'px-4', 'py-3', 'max-w-none']) {
    assert.ok(iconCss.includes(`.${utility}{`) || iconCss.includes(`.${utility},`),
      `${utility} must be available before the system prompt component is requested`)
  }
  assert.doesNotMatch(iconCss, /https?:\/\/(?:api\.iconify|api\.simplesvg|api\.unisvg)/)
  assert.deepEqual(await (await fetch(new URL('/nodes/v1', base), { signal })).json(), { path: '/nodes/v1' })
  for (const path of [
    '/projects/default/api/sessions',
    '/projects/example/v1/query/logs',
    '/projects/example/api/channels?instance=one',
  ]) {
    assert.deepEqual(await (await fetch(new URL(path, base), { signal })).json(), { path })
  }
  for (const path of [
    '/projects',
    '/projects/default/chat/web%3Achat-example',
    '/projects/example/settings/bots',
    '/projects/example/logs',
  ]) {
    const projectPage = await fetch(new URL(path, base), { signal })
    assert.equal(projectPage.status, 200)
    assert.match(projectPage.headers.get('content-type') ?? '', /text\/html/)
    assert.match(await projectPage.text(), /src\/main\.ts/)
  }
  const page = await fetch(new URL('/nodes', base), { signal })
  assert.equal(page.status, 200)
  assert.match(await page.text(), /src\/main\.ts/)
  const component = await fetch(new URL('/src/components/ModelSelector.vue', base), { signal })
  assert.equal(component.status, 200)
  assert.match(await component.text(), /i-lucide-chevron-down/)
})

test('desktop Vite waits for IPC readiness and retargets every backend route without credentials', async (t) => {
  const backends = [1, 2].map((id) => createHttpServer((request, response) => {
    assert.equal(request.headers.authorization, undefined)
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ id, path: request.url }))
  }))
  const targets: string[] = []
  for (const [index, backend] of backends.entries()) {
    backend.on('upgrade', (request, socket) => {
      assert.equal(request.headers.authorization, undefined)
      socket.end(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Backend: ${index + 1}\r\n\r\n`)
    })
    backend.listen(0, '127.0.0.1')
    await once(backend, 'listening')
    t.after(() => { backend.closeAllConnections(); backend.close() })
    const address = backend.address()
    assert.ok(address && typeof address !== 'string')
    targets.push(`http://127.0.0.1:${address.port}`)
  }
  const messages = new EventEmitter()
  const routing = desktopBackendRouting(true, messages)
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false, envFile: false, logLevel: 'silent',
    cacheDir: await isolatedCache(t),
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [routing.plugin],
    server: { host: '127.0.0.1', port: 0, strictPort: false, watch: null, proxy: routing.proxy },
  })
  t.after(() => vite.close())
  await vite.listen()
  const base = vite.resolvedUrls?.local[0]
  assert.ok(base)
  const paths = ['/api/config', '/v1/query/logs', '/nodes/v1', '/local/v1/web-session',
    '/host/v1', '/pair/v1', '/debug/test', '/projects/default/api/sessions', '/projects/default/local/v1/test']
  const get = (path: string) => fetch(new URL(path, base), { signal: AbortSignal.timeout(5000) })
  const upgrade = async () => {
    const url = new URL(base)
    const socket = createConnection({ host: url.hostname, port: Number(url.port) })
    socket.setTimeout(5000, () => socket.destroy(new Error('Upgrade timed out')))
    try {
      const data = once(socket, 'data')
      socket.write('GET /api/socket HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: c3ludGhldGljLXRlc3Qta2V5\r\n\r\n')
      return String((await data)[0])
    } finally { socket.destroy() }
  }
  for (const path of paths) {
    const response = await get(path)
    assert.equal(response.status, 503)
    assert.equal(response.headers.get('retry-after'), '1')
    assert.match((await response.json()).error, /not ready/)
  }
  assert.match(await upgrade(), /503 Service Unavailable/)
  messages.emit('message', { type: 'shadow:runtime-ready', apiBase: targets[0], launchToken: 'never-forward' })
  assert.equal((await get(paths[0]!)).status, 503)
  for (let index = 0; index < targets.length; index++) {
    messages.emit('message', { type: 'shadow:runtime-ready', apiBase: targets[index] })
    for (const path of paths) assert.deepEqual(await (await get(path)).json(), { id: index + 1, path })
    assert.match(await upgrade(), new RegExp(`x-backend: ${index + 1}`, 'i'))
  }
  messages.emit('message', { type: 'shadow:runtime-stopped' })
  for (const path of paths) assert.equal((await get(path)).status, 503)
  assert.match(await upgrade(), /503 Service Unavailable/)
  await vite.close()
  assert.equal(messages.listenerCount('message'), 0)
  assert.equal(messages.listenerCount('disconnect'), 0)
})
