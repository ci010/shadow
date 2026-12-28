import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron'
import { createDownloadsApi, DOWNLOAD_CHANNEL, MAX_CHUNK } from './downloads-contract.js'
import { installDownloads } from './downloads.js'

async function setup(t: TestContext) {
  const directory = await mkdtemp(join(process.cwd(), '.download-test-'))
  const url = 'http://127.0.0.1:1234/'
  const contents = Object.assign(new EventEmitter(), { mainFrame: { url }, isDestroyed: () => false })
  const window = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false })
  const handlers = new Map<string, Parameters<IpcMain['handle']>[1]>()
  const shown: string[] = []
  const dispose = installDownloads({
    handle: (key, handler) => { handlers.set(key, handler) },
    removeHandler: key => { handlers.delete(key) },
  }, window as unknown as BrowserWindow, { kind: 'url', url, origin: new URL(url).origin }, directory, path => shown.push(path))
  t.after(async () => {
    await dispose()
    await rm(directory, { recursive: true, force: true })
  })
  const event = { sender: contents, senderFrame: contents.mainFrame } as unknown as IpcMainInvokeEvent
  const api = createDownloadsApi({ invoke: async (channel, ...args) => handlers.get(channel)!(event, ...args) })
  return { directory, api, shown, contents, window, event, handlers, dispose, invoke: handlers.get(DOWNLOAD_CHANNEL)! }
}

test('stream binary views, preserve collisions and only explicitly reveal completed files', async t => {
  const { directory, api, shown } = await setup(t)
  assert(Object.isFrozen(api))
  const id = await api.begin('../dir\\CON.bin')
  assert(!id.includes(directory))
  await assert.rejects(api.reveal(id))
  const bytes = new Uint8Array(MAX_CHUNK + 4).fill(255).subarray(1, -1)
  bytes[0] = 0
  await api.append(id, bytes)
  await api.append(id, Uint8Array.of(42))
  await writeFile(join(directory, '_CON.bin'), 'original')
  await api.finish(id)
  assert.deepEqual(shown, [])
  await api.reveal(id)
  const path = join(directory, '_CON (1).bin')
  assert.deepEqual(shown, [path])
  assert.deepEqual(await readFile(path), Buffer.concat([bytes, Buffer.of(42)]))
  assert.equal(await readFile(join(directory, '_CON.bin'), 'utf8'), 'original')
  await assert.rejects(api.reveal(path))
  await assert.rejects(api.finish(id))
  assert.equal((await readdir(directory)).length, 2)
})

test('cancel, invalid chunk, and renderer loss remove partials', async t => {
  const { directory, api, invoke, event, contents, window, handlers, dispose } = await setup(t)
  const id = await api.begin('foo')
  await api.cancel(id)
  await api.cancel(id)
  for (const invalid of ['abc', new Uint8Array(MAX_CHUNK + 1)]) {
    await assert.rejects(invoke(event, 'append', await api.begin('bar'), invalid))
  }
  assert.deepEqual(await readdir(directory), [])
  await api.begin('unfinished')
  contents.emit('render-process-gone')
  window.emit('closed')
  await dispose()
  assert.equal(handlers.size, 0)
  assert.deepEqual(await readdir(directory), [])
})

test('restrict downloads to trusted main document and revoke ids on navigation', async t => {
  const { directory, api, contents, event, invoke } = await setup(t)
  await assert.rejects(invoke({ ...event, senderFrame: null }, 'begin', 'x'), /trusted/)
  await assert.rejects(invoke({ ...event, sender: {} } as IpcMainInvokeEvent, 'begin', 'x'), /trusted/)
  const entry = contents.mainFrame.url
  const id = await api.begin('file')
  contents.mainFrame.url += 'projects'
  contents.emit('did-navigate-in-page', {}, contents.mainFrame.url, true)
  await api.finish(id)
  const unfinished = await api.begin('another')
  contents.emit('did-start-navigation', {}, entry + 'other', false, true)
  contents.mainFrame.url = entry + 'other'
  contents.emit('did-navigate', {}, contents.mainFrame.url)
  await assert.rejects(api.begin('foo'), /trusted/)
  contents.mainFrame.url = entry
  contents.emit('did-navigate', {}, entry)
  await assert.rejects(api.finish(unfinished))
  await assert.rejects(api.reveal(id))
  assert.deepEqual(await readdir(directory), ['file'])
})
