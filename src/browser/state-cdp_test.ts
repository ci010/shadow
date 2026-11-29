import test from 'node:test'
import assert from 'node:assert/strict'
import { WebSocketServer } from 'ws'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withTempWorkspace } from '../testing/workspace.ts'
import { exportCookies, importCookies, portableCookies, sourceCdpEndpoint } from './state-cdp.ts'
import { copyUserProfile } from './profile-copy.ts'
import { mkdir, open, readdir } from 'node:fs/promises'

test('source CDP uses only approved loopback/user-enabled endpoint; cookie payload stays in host connection', async () => withTempWorkspace(async home => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>(resolve => server.once('listening', resolve))
  const port = (server.address() as { port: number }).port
  const calls: any[] = []
  server.on('connection', socket => socket.on('message', data => {
    const request = JSON.parse(String(data)); calls.push(request)
    socket.send(JSON.stringify({ id: request.id, result: request.method === 'Storage.getCookies' ? { cookies: [{ name: 'fixture', value: 'synthetic-cookie', domain: '.example.test', path: '/', expires: -1, session: true, size: 12, httpOnly: true }] } : {} }))
  }))
  try {
    const signal = AbortSignal.timeout(10000)
    await writeFile(join(home, 'DevToolsActivePort'), `${port}\n/devtools/browser/synthetic`)
    const endpoint = await sourceCdpEndpoint(home, undefined, signal)
    const cookies = await exportCookies(endpoint, signal)
    assert.equal(cookies[0].value, 'synthetic-cookie')
    assert.equal('expires' in cookies[0], false)
    assert.equal('session' in cookies[0], false)
    assert.equal(await importCookies(endpoint, cookies, signal), 1)
    assert.deepEqual(calls.map(call => call.method), ['Storage.getCookies', 'Storage.setCookies'])
    assert.equal(calls[1].params.cookies[0].httpOnly, true)
    await assert.rejects(sourceCdpEndpoint(home, 'ws://192.168.1.2:9222/devtools/browser/source', signal), /loopback/)
    await assert.rejects(sourceCdpEndpoint(home, 'http://user:pass@127.0.0.1:9222', signal), /loopback/)
    await writeFile(join(home, 'DevToolsActivePort'), '99999\n/devtools/browser/synthetic')
    await assert.rejects(sourceCdpEndpoint(home, undefined, signal), /unavailable/)
    assert.throws(() => portableCookies([{ value: 'do-not-include-in-error' }]), error => error instanceof Error && !error.message.includes('do-not-include-in-error'))
  } finally { for (const client of server.clients) client.terminate(); await new Promise<void>(resolve => server.close(() => resolve())) }
}))

test('browser artifact preparation bounds bytes/entries and removes incomplete private output', async () => withTempWorkspace(async home => {
  const source = join(home, 'source'); await mkdir(join(source, 'Default'), { recursive: true })
  await writeFile(join(source, 'Default', 'Cookies'), 'synthetic cookie bytes')
  for (const limits of [{ maxBytes: 2 }, { maxEntries: 1 }]) {
    const destination = join(home, 'copy')
    await assert.rejects(copyUserProfile({ userDataDir: source, profileDirectory: 'Default' }, destination, undefined, { open, ...limits }), /ARTIFACT_(BYTE|ENTRY)_LIMIT/)
    assert.deepEqual(await readdir(home), ['source'])
    assert.equal(await import('node:fs/promises').then(fs => fs.readFile(join(source, 'Default', 'Cookies'), 'utf8')), 'synthetic cookie bytes')
  }
}))
