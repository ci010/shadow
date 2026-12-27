import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Hono } from 'hono'
import { Bus } from '../bus/bus.ts'
import { WebChannel } from '../channels/web.ts'
import { GltfCaptureBridge } from '../gateway/gltf-capture.ts'
import { createGltfCaptureOwner } from '../gateway/gltf-capture-auth.ts'
import { GatewayClientAddressRegistry, registerGatewayRoutes } from '../gateway/server.ts'
import { GLTF_CAPTURE_HEADER, GLTF_CAPTURE_PATH } from '../gltf-capture-contract.ts'
import { DeviceChallengeAuthority, devicePublicKeyFingerprint, encodeBase64Url } from './device-challenge.ts'
import { requestDeviceChallengeProtocol } from './device-challenge-client.ts'
import { DeviceCredentialProof } from './device-credentials.ts'
import { DirectDeviceUi, DEVICE_UI_SESSION, DEVICE_UI_SESSION_CHALLENGE, DIRECT_DEVICE_UI_ROUTES, directDeviceUiPath, directDeviceCapturePath } from './direct-device-ui.ts'
import { join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { serveEditableText } from '../gateway/edit-text.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { CredentialStore } from '../credentials/store.ts'
import { CredentialRequests } from '../credentials/requests.ts'
import { credentialsPlugin } from '../credentials/routes.ts'
import { BotSensitiveCache } from '../bots/sensitive.ts'
import { createProjectSecretsClient } from '../../app/src/project-secrets.ts'
import type { MainCluster } from './main-cluster.ts'
import { InMemoryPairingNodeRegistry } from './registry.ts'

test('device UI grants allow Main API and Nodes routes while rejecting malformed and local-only paths', () => {
  for (const prefix of ['', '/projects/capture']) {
    for (const [path, method] of [
      [`${prefix}/api/credential-requests`, 'GET'],
      [`${prefix}/api/credential-requests/request-id`, 'POST'],
      [`${prefix}/api/credential-requests/request-id`, 'DELETE'],
      [`${prefix}/api/app/model-defaults`, 'PATCH'],
      [`${prefix}/api/providers`, 'POST'],
      [`${prefix}/api/config/web-search`, 'PUT'],
      ['/nodes/v1', 'GET'],
      ['/nodes/v1/network', 'PUT'],
      ['/nodes/v1/mobile/settings', 'PUT'],
      ['/pair/v1/offers', 'POST'],
      ['/pair/v2/offers', 'POST'],
    ]) {
      assert.equal(directDeviceUiPath(path!, method!), true, `${method} ${path}`)
    }
    for (const [path, method] of [
      [`${prefix}/api/credential-requests/%2e%2e`, 'POST'],
      [`${prefix}/api/credential-requests/a%2fb`, 'DELETE'],
      ['/local/v1/readiness', 'GET'],
      ['/local/v1/shutdown', 'POST'],
      ['//evil/api/config', 'GET'],
    ]) {
      assert.equal(directDeviceUiPath(path!, method!), false, `${method} ${path}`)
    }
  }
})

const scope = { projectId: 'capture', sessionId: 'web:main', assetId: 'asset', version: 'v1' }
const image = { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAIAAAUAAen63NgAAAAASUVORK5CYII=',
  camera: { position: [1, 2, 3], target: [0, 0, 0] }, objectIds: ['mesh'] }

test('direct paired workspace grants bind only a single device to its Viewer across Project routing', async t => {
  const endpoint = 'http://main.test:3124'
  const registry = new InMemoryPairingNodeRegistry(), authority = new DeviceChallengeAuthority(registry)
  const main = new Hono(), project = new Hono()
  const clientAddresses = new GatewayClientAddressRegistry()
  const ui = new DirectDeviceUi({ registry, authority, observeInventory: () => () => {} } as unknown as MainCluster, () => true)
  t.after(() => ui.close())
  registerGatewayRoutes(main, [ui.plugin()], { launchCredential: 'main-token', clientAddresses, authorizeClient: ui.authorize,
    launchCredentialExemptions: DIRECT_DEVICE_UI_ROUTES, delegatedViewer: { authorize: ui.authorize, ownerSignal: ui.ownerSignal,
      hasCredential: request => ui.hasCredential(request), allowsCrossOrigin: directDeviceUiPath, allowsCaptureBinding: directDeviceCapturePath } })
  const bridge = new GltfCaptureBridge(scope.projectId, createGltfCaptureOwner({ clientAddresses, launchCredential: 'main-token', deviceViewer: ui.captureSignal, delegated: ui.authorize,
  }), id => id === scope.sessionId)
  t.after(() => bridge.close())
  bridge.mount(project)
  const web = new WebChannel(new Bus(), { authorize: request => ui.authorize(request) })
  web.setReceiver(async message => {
    await bridge.admitWebInput(message)
    return { status: 'accepted', sessionId: `web:${message.chatId}`, inputId: message.messageId }
  })
  await web.start(project)
  t.after(() => web.stop())
  project.post('/api/echo-header', c => c.json({ binding: c.req.header(GLTF_CAPTURE_HEADER) ?? null, principal: !!ui.captureSignal(c.req.raw) }))
  main.all('/projects/capture/*', c => {
    const url = new URL(c.req.url)
    url.pathname = url.pathname.slice('/projects/capture'.length)
    const inner = new Request(url, c.req.raw)
    clientAddresses.inherit(c.req.raw, inner)
    return project.fetch(inner)
  })
  const networkFetch: typeof fetch = async (input, init) => main.fetch(new Request(input, init))
  async function child(n: number) {
    const keys = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey))
    const fingerprint = await devicePublicKeyFingerprint(raw)
    const now = new Date()
    registry.createOffer(`offer-${n}`, now, new Date(now.getTime() + 60_000))
    const presentation = { deviceId: `device-${n}`, nodeId: `node-${n}`, credentialId: `credential-${n}`,
      deviceIdentityFingerprint: fingerprint, devicePublicKey: encodeBase64Url(raw), displayName: 'Same display name' }
    registry.presentOffer({ ...presentation, offerId: `offer-${n}`, pendingId: `pending-${n}` }, now)
    const approved = registry.approve({ pendingId: `pending-${n}`, expectedDeviceIdentityFingerprint: fingerprint, credentialId: `credential-${n}` }, now)
    const identity = { deviceId: approved.deviceId, nodeId: approved.nodeId, credentialId: approved.credentialId }
    await authority.registerCredential(identity, encodeBase64Url(raw))
    const signer = new DeviceCredentialProof(async data => new Uint8Array(await crypto.subtle.sign('Ed25519', keys.privateKey, new Uint8Array(data))))
    const issue = async () => {
      const proof = await requestDeviceChallengeProtocol(endpoint, identity, signer, networkFetch,
        AbortSignal.timeout(5000), DEVICE_UI_SESSION_CHALLENGE)
      const result = await main.request(endpoint + DEVICE_UI_SESSION, { method: 'POST', headers: { 'X-Shadow-Device-Proof': proof } })
      assert.equal(result.status, 200)
      return (await result.json()).token
    }
    let token = await issue()
    const post = (path: string, data?: unknown, binding?: string) => main.request(endpoint + `/projects/capture${path}`, {
      method: 'POST', headers: { authorization: `ShadowDevice ${token}`, 'Content-Type': 'application/json', ...(binding ? { [GLTF_CAPTURE_HEADER]: binding } : {}) },
      body: data === undefined ? undefined : JSON.stringify(data),
    })
    const reapprove = async () => {
      const fresh = new Date()
      const offerId = `retry-offer-${n}`, pendingId = `retry-pending-${n}`
      registry.createOffer(offerId, fresh, new Date(fresh.getTime() + 60_000))
      registry.presentOffer({ ...presentation, offerId, pendingId }, fresh)
      registry.approve({ pendingId, expectedDeviceIdentityFingerprint: fingerprint, credentialId: identity.credentialId }, fresh)
      await authority.registerCredential(identity)
      token = await issue()
    }
    return { identity, post, reapprove, token: () => token }
  }
  const a = await child(1), b = await child(2)
  await withTempWorkspace(async workspace => {
    const store = new CredentialStore(join(workspace, 'credentials'))
    const requests = new CredentialRequests({ projectId: scope.projectId, credentials: store })
    const cache = new BotSensitiveCache()
    credentialsPlugin(store, ui.authorize, requests, cache)(project)
    try {
      if (process.platform !== 'win32') {
        const sourcePath = '/api/folders/source-fixture/files/source'
        const sourceUrl = `${endpoint}/projects/capture${sourcePath}?path=note.txt`
        await writeFile(join(workspace, 'note.txt'), 'original\n')
        project.on(['GET', 'PUT'], sourcePath, c => serveEditableText(c, async () => workspace))
        const sourceRequest = (authorization?: string, edit?: { content: string; version: string }) => main.request(sourceUrl, {
          ...(edit ? { method: 'PUT', body: JSON.stringify(edit) } : {}),
          headers: { ...(authorization ? { authorization } : {}), 'content-type': 'application/json' },
        })
        const asMain = 'Bearer main-token'
        const asChild = `ShadowDevice ${a.token()}`
        const original = await sourceRequest(asMain)
        assert.equal(original.status, 200)
        const snapshot = await original.json()
        assert.deepEqual(await (await sourceRequest(asChild)).json(), snapshot)
        const edit = { content: 'updated\n', version: snapshot.version }
        assert.equal((await sourceRequest()).status, 401)
        assert.equal((await sourceRequest(undefined, edit)).status, 401)
        assert.equal((await sourceRequest(asChild, edit)).status, 200)
        assert.equal(await readFile(join(workspace, 'note.txt'), 'utf8'), edit.content)
        assert.equal((await sourceRequest(asMain, edit)).status, 409)
      }
      const pending = requests.request({ name: 'child-key', purpose: 'Approved private entry' }, new AbortController().signal, scope.sessionId)
      const id = requests.pending()!.id
      // a.post traverses the actual gateway and the stripped Project dispatch.
      assert.equal((await a.post(`/api/credential-requests/${id}`, { value: 'synthetic-child-secret' })).status, 200)
      assert.equal((await pending).status, 'saved')
      assert.equal(store.resolve('child-key'), 'synthetic-child-secret')
      const stale = await b.post(`/api/credential-requests/${id}`, { value: 'replacement' })
      assert.equal(stale.status, 409)
      assert.doesNotMatch(await stale.text(), /synthetic-child-secret|replacement/)
      const cancelled = requests.request({ name: 'cancel-key', purpose: 'Cancel entry' }, new AbortController().signal, scope.sessionId)
      const cancelId = requests.pending()!.id
      // Expose only the fixture's device credential, not an owner principal.
      const call = (path: string, method = 'GET') => main.request(endpoint + path, { method, headers: { authorization: `ShadowDevice ${a.token()}` } })
      const metadata = await call('/projects/capture/api/credential-requests')
      assert.equal(metadata.status, 200)
      assert.equal(metadata.headers.get('cache-control'), 'no-store')
      const text = await metadata.text()
      assert.match(text, new RegExp(cancelId))
      assert.doesNotMatch(text, /synthetic-child-secret/)
      assert.equal((await call(`/projects/capture/api/credential-requests/${cancelId}`, 'DELETE')).status, 200)
      assert.equal((await cancelled).status, 'cancelled')
      // Exercise the real frontend client through both authorization checks and
      // Project prefix stripping, not a mock that accepts every route.
      await cache.call('fixture', 'set', { key: 'token', value: 'CACHE_CANARY', ttlMs: 10000 }, new AbortController().signal)
      const client = createProjectSecretsClient(endpoint + '/projects/capture', async (input, init) => {
        const response = await main.request(String(input), { ...init, headers: { authorization: `ShadowDevice ${a.token()}` } })
        assert.equal(response.status, 200)
        assert.equal(response.headers.get('cache-control'), 'no-store')
        assert.doesNotMatch(await response.clone().text(), /synthetic-child-secret|CACHE_CANARY/)
        return response
      })
      const signal = new AbortController().signal
      const listed = await client.list(signal)
      assert.deepEqual(listed.names, ['child-key'])
      assert.equal(listed.entries.length, 1)
      for (const resource of ['keys', 'cache']) {
        assert.equal((await main.request(endpoint + `/projects/capture/api/project-secrets/${resource}`)).status, 401)
      }
      await client.remove('secret', 'child-key', signal)
      await client.remove('cache', listed.entries[0]!.id, signal)
      assert.deepEqual(await client.list(signal), { names: [], entries: [] })
      assert.equal((await main.request(endpoint + '/projects/capture/api/credential-requests')).status, 401)
    } finally { requests.stop(); cache.close() }
  })
  const forged = await main.request('/projects/capture' + GLTF_CAPTURE_PATH + '/register', {
    method: 'POST', headers: { authorization: 'Bearer main-token', 'Content-Type': 'application/json' }, body: JSON.stringify(scope),
  })
  assert.equal(forged.status, 403)
  const register = await a.post(`${GLTF_CAPTURE_PATH}/register`, scope)
  assert.equal(register.status, 200)
  const { binding } = await register.json() as { binding: string }
  const chat = { chatId: 'main', content: 'Inspect the bound canvas' }
  const [{ requestId: aTurn }, { requestId: bTurn }] = await Promise.all([
    (await a.post('/api/chat/send', chat, binding)).json(), (await b.post('/api/chat/send', chat, binding)).json(),
  ])
  assert(bridge.available(scope.sessionId, aTurn))
  assert(!bridge.available(scope.sessionId, bTurn))
  assert.equal((await b.post(`${GLTF_CAPTURE_PATH}/poll`, undefined, binding)).status, 409)
  const pending = bridge.capture(scope, aTurn, { mode: 'current' }, AbortSignal.timeout(3000))
  const job = await (await a.post(`${GLTF_CAPTURE_PATH}/poll`, undefined, binding)).json()
  assert.equal((await b.post(`${GLTF_CAPTURE_PATH}/result`, { id: job.id, result: image }, binding)).status, 409)
  assert.equal((await a.post(`${GLTF_CAPTURE_PATH}/result`, { id: job.id, result: image }, binding)).status, 204)
  assert.deepEqual(await pending, { ...image, version: 'v1' })
  assert.deepEqual(await (await a.post('/api/echo-header', undefined, binding)).json(), { binding: null, principal: false })
  const revokedJob = bridge.capture(scope, aTurn, { mode: 'top' }, AbortSignal.timeout(3000))
  const rejected = assert.rejects(revokedJob, /cancelled/)
  await a.post(`${GLTF_CAPTURE_PATH}/poll`, undefined, binding)
  registry.revoke(a.identity, 'unpaired', new Date())
  await rejected
  assert(!bridge.available(scope.sessionId, aTurn))
  assert.notEqual((await a.post(`${GLTF_CAPTURE_PATH}/register`, scope)).status, 200)
  await a.reapprove()
  assert.equal((await a.post(`${GLTF_CAPTURE_PATH}/poll`, undefined, binding)).status, 409)
  assert.equal((await a.post(`${GLTF_CAPTURE_PATH}/register`, scope)).status, 200)
})
