import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { Hono } from 'hono'
import { REALTIME_SOCKET_PATH, RealtimeHub, registerRealtimeRoute } from '../../src/realtime/hub.ts'
import { registerGatewayRoutes, serveGateway } from '../../src/gateway/server.ts'
import { DirectDeviceUi, DIRECT_DEVICE_UI_ROUTES, DEVICE_UI_SESSION, DEVICE_UI_SESSION_CHALLENGE, directDeviceUiPath } from '../../src/cluster/direct-device-ui.ts'
import { DeviceChallengeAuthority, devicePublicKeyFingerprint, encodeBase64Url } from '../../src/cluster/device-challenge.ts'
import { InMemoryPairingNodeRegistry } from '../../src/cluster/registry.ts'
import { DeviceCredentialProof } from '../../src/cluster/device-credentials.ts'
import { requestDeviceChallengeProtocol } from '../../src/cluster/device-challenge-client.ts'
import { GatewayClientAddressRegistry } from '../../src/gateway/server.ts'
import type { MainCluster } from '../../src/cluster/main-cluster.ts'
import { FrontendLog, registerFrontendLogRoutes } from '../../src/runtime/frontend-log.ts'

const root = fileURLToPath(new URL('../..', import.meta.url))
const desktopRequire = createRequire(new URL('../../desktop/package.json', import.meta.url))
const { build } = desktopRequire('esbuild') as typeof import('esbuild')

test('production-built Electron Child renderer sends logs directly to the authenticated paired endpoint', {
  timeout: 60_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'Electron requires a display server.' : false,
}, async t => {
  const directory = resolve(root, '.test-artifacts', `frontend-log-${randomUUID()}`)
  await mkdir(directory, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }))
  const renderer = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html')
    res.end('<!doctype html><title>Frontend log CORS regression</title>')
  }).listen(0, '127.0.0.1')
  await once(renderer, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => renderer.close(error => error ? reject(error) : resolve())))
  const address = renderer.address()
  assert.ok(address && typeof address !== 'string')
  const rendererOrigin = `http://127.0.0.1:${address.port}`
  const log = new FrontendLog('development')
  const otherLog = new FrontendLog('development')
  const gateway = new Hono()
  const responses: Array<{ method: string; origin: string | undefined; allowOrigin: string | null; allowCredentials: string | null; cookie: string | undefined; status: number }> = []
  gateway.use('*', async (c, next) => {
    await next()
    responses.push({ method: c.req.method, origin: c.req.header('Origin'), allowOrigin: c.res.headers.get('Access-Control-Allow-Origin'),
      allowCredentials: c.res.headers.get('Access-Control-Allow-Credentials'), cookie: c.req.header('Cookie'), status: c.res.status })
  })
  // The trusted renderer presents a device grant directly to Main, not an owner credential.
  const keys = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey))
  const fingerprint = await devicePublicKeyFingerprint(publicKey)
  const registry = new InMemoryPairingNodeRegistry()
  const now = new Date()
  registry.createOffer('offer', now, new Date(now.getTime() + 60_000))
  registry.presentOffer({ offerId: 'offer', pendingId: 'pending', deviceId: 'device', nodeId: 'windows-child',
    deviceIdentityFingerprint: fingerprint, displayName: 'Synthetic Windows Child' }, now)
  const identity = registry.approve({ pendingId: 'pending', expectedDeviceIdentityFingerprint: fingerprint, credentialId: 'credential' }, now)
  const authority = new DeviceChallengeAuthority(registry)
  await authority.registerCredential(identity, encodeBase64Url(publicKey))
  const addresses = new GatewayClientAddressRegistry()
  const bridge = new DirectDeviceUi({ registry, authority, observeInventory: () => () => {} } as unknown as MainCluster, () => true)
  t.after(() => bridge.close())
  const hub = new RealtimeHub()
  t.after(() => hub.close())
  registerGatewayRoutes(gateway, [bridge.plugin(), app => {
    registerRealtimeRoute(app, hub, { authorize: bridge.authorize, authorizeTopic: () => true, ownerSignal: bridge.ownerSignal })
    app.get('/api/projects', c => c.json({ error: 'synthetic' }, 503))
    const project = new Hono()
    registerFrontendLogRoutes(project, log, request => bridge.authorize(request))
    app.route('/projects/fixture', project)
    const other = new Hono()
    registerFrontendLogRoutes(other, otherLog, request => bridge.authorize(request))
    app.route('/projects/other', other)
  }], { launchCredential: 'main-only', clientAddresses: addresses, authorizeClient: bridge.authorize,
    localLiveSocketPath: REALTIME_SOCKET_PATH,
    launchCredentialExemptions: [...DIRECT_DEVICE_UI_ROUTES, { method: 'GET', path: REALTIME_SOCKET_PATH }],
    delegatedViewer: { authorize: bridge.authorize,
      ownerSignal: bridge.ownerSignal, hasCredential: request => bridge.hasCredential(request), allowsCrossOrigin: directDeviceUiPath } })
  const server = serveGateway(gateway, { host: '127.0.0.1', port: 0 })
  await server.ready
  t.after(() => server.shutdown())
  const apiBase = `http://127.0.0.1:${server.addr.port}`
  const proof = await requestDeviceChallengeProtocol(apiBase, { deviceId: identity.deviceId, nodeId: identity.nodeId, credentialId: identity.credentialId },
    new DeviceCredentialProof(async bytes => new Uint8Array(await crypto.subtle.sign('Ed25519', keys.privateKey, new Uint8Array(bytes)))), fetch,
    AbortSignal.timeout(5000), DEVICE_UI_SESSION_CHALLENGE)
  const session = await fetch(apiBase + DEVICE_UI_SESSION, { method: 'POST', headers: { 'X-Shadow-Device-Proof': proof } })
  assert.equal(session.status, 200)
  const { token } = await session.json() as { token: string }
  const endpoint = `${apiBase}/projects/fixture/api/runtime/frontend-logs`
  assert.notEqual(apiBase, rendererOrigin)
  assert.equal((await fetch(endpoint)).status, 401, 'The real gateway still requires authentication')
  const forbidden = await fetch(endpoint, { headers: { Origin: 'https://untrusted.example', Authorization: `ShadowDevice ${token}` } })
  assert.equal(forbidden.status, 403)
  assert.equal(forbidden.headers.get('Access-Control-Allow-Origin'), null)
  const bundle = await build({ stdin: {
    contents: `import { startFrontendLog } from './app/src/frontend-log.ts';
      import { createLiveClient } from './app/src/live-client.ts';
      window.runCollector = async () => {
        // This is the original failing mode: a real browser must reject a 200
        // response without Allow-Credentials when credentials is include.
        let blocked = false;
        try { await fetch(${JSON.stringify(endpoint)}, {credentials:'include'}); } catch { blocked = true; }
        if (!blocked) throw Error('credentialed CORS unexpectedly allowed');
        const stop = startFrontendLog(${JSON.stringify(`${apiBase}/projects/fixture`)}, new AbortController().signal, import.meta.env.DEV);
        await new Promise(resolve => setTimeout(resolve, 300));
        console.warn('synthetic frontend transport regression');
        console.error('Failed to load agent types', new Error('HTTP 503'));
        window.dispatchEvent(new ErrorEvent('error', {error: new Error('synthetic window error')}));
        await fetch(${JSON.stringify(`${apiBase}/api/projects`)});
        let socket;
        const live = createLiveClient(${JSON.stringify(apiBase)}, {
          socket: (url, protocols) => socket = new WebSocket(url, protocols),
        });
        const subscription = live.subscribe({kind:'projects'}, {event() {}, reset() {}});
        await subscription.ready();
        await new Promise(resolve => {
          socket.addEventListener('close', resolve, {once:true});
          socket.close(4001, 'private-close-reason');
        });
        subscription.close(); live.dispose();
        await new Promise(resolve => setTimeout(resolve, 2200)); stop();
      };`, resolveDir: root, loader: 'ts',
  }, bundle: true, write: false, platform: 'browser', format: 'iife', define: { 'import.meta.env.DEV': 'false' }, logLevel: 'silent' })
  const source = resolve(directory, 'main.ts')
  await writeFile(source, `import { app, BrowserWindow, session } from 'electron';
    import { installRuntimeRequestAuthorization } from ${JSON.stringify(resolve(root, 'desktop/src/runtime-authorization.ts'))};
    app.setPath('userData', ${JSON.stringify(resolve(directory, 'profile'))});
    app.on('window-all-closed', () => {});
    app.whenReady().then(async () => {
      const win = new BrowserWindow({show:false, webPreferences:{contextIsolation:true, nodeIntegration:false}});
      const update = installRuntimeRequestAuthorization(session.defaultSession, details => details.webContentsId === win.webContents.id);
      update({apiBase:${JSON.stringify(apiBase)}, launchToken:'',deviceGrant:async()=>${JSON.stringify(token)}});
      try {
        await session.defaultSession.cookies.set({url:${JSON.stringify(apiBase)},name:'synthetic_cookie',value:'must-not-cross-ports'});
        await win.loadURL(${JSON.stringify(rendererOrigin)});
        await win.webContents.executeJavaScript(${JSON.stringify(bundle.outputFiles[0]!.text)});
        await win.webContents.executeJavaScript('window.runCollector()');
        console.log('FRONTEND_LOG_CORS_OK'); app.exit(0);
      } catch(error) { console.error(error); app.exit(1); }
    });`)
  await build({ entryPoints: [source], outfile: resolve(directory, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'silent' })
  const env: NodeJS.ProcessEnv = {}
  for (const name of ['SystemRoot', 'WINDIR', 'PATH', 'Path', 'ComSpec', 'PATHEXT', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR']) {
    if (process.env[name] !== undefined) env[name] = process.env[name]
  }
  for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'TEMP', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) env[name] = directory
  const child = spawn(desktopRequire('electron') as string, [resolve(directory, 'main.cjs')], { cwd: directory, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk })
  const timeout = setTimeout(() => child.kill(), 40_000)
  t.after(() => { clearTimeout(timeout); if (child.exitCode === null) child.kill() })
  const [code] = await once(child, 'close')
  assert.equal(code, 0, output)
  assert.match(output, /FRONTEND_LOG_CORS_OK/)
  assert.match(log.read(), /synthetic frontend transport regression/)
  assert.match(log.read(), /"renderer":"built"/)
  assert.equal((await fetch(endpoint, { headers: { Authorization: 'Bearer legacy-child-control-token' } })).status, 401, 'Child legacy control credentials never authorize Main')
  assert.match(log.read(), /Failed to load agent types/)
  assert.match(log.read(), /synthetic window error/)
  assert.match(otherLog.read(), /No retained frontend events/)
  assert.match(log.read(), /HTTP 503/)
  assert.match(log.read(), /API projects: HTTP 503/)
  const interruptions = log.read().split('\n').filter(line => line.includes('Live transport'))
  assert.equal(interruptions.length, 1)
  assert.match(interruptions[0]!, /transport.*ws.*stage.*stream.*code.*closed.*closeCode.*4001/)
  assert.doesNotMatch(log.read(), /private-close-reason|ticket\.|\/api\/live\/ws|ShadowDevice/)
  assert.ok(!log.read().includes(token))
  const cors = responses.filter(response => response.origin === rendererOrigin)
  assert.ok(cors.some(response => response.method === 'OPTIONS' && response.status === 204), 'Real JSON POST preflight')
  assert.ok(cors.some(response => response.method === 'GET' && response.status === 200))
  assert.ok(cors.some(response => response.method === 'POST' && response.status === 200))
  for (const response of cors) {
    assert.equal(response.allowOrigin, rendererOrigin)
    assert.equal(response.allowCredentials, null, 'No gateway cross-origin cookie permission was added')
    if (response.method === 'POST') assert.equal(response.cookie, undefined, 'Collector must not send cross-origin cookies')
  }
})
