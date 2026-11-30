import assert from 'node:assert/strict'
import { chmod, link, mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { Hono } from 'hono'
import { EDIT_TEXT_LIMIT } from '../execution/filesystem/edit-text-contract.ts'
import { folderFixture } from '../folders/test-fixtures.ts'
import { safeTextEditingSupported } from '../execution/filesystem/edit-text.ts'
import { serveEditableText } from './edit-text.ts'

async function setup(t: Parameters<typeof folderFixture>[0]) {
  const { folders: base } = await folderFixture(t)
  const app = new Hono()
  app.on(['GET', 'PUT'], '/source', c => serveEditableText(c, async () => base))
  const read = (path = 'file.txt') => app.request(`/source?path=${encodeURIComponent(path)}`)
  const save = (data: unknown, path = 'file.txt') => app.request(`/source?path=${encodeURIComponent(path)}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  })
  return { base, app, read, save }
}

test('source endpoints read and save a complete UTF-8 snapshot, including BOM and CRLF', { skip: !safeTextEditingSupported }, async t => {
  const { base, read, save } = await setup(t)
  const file = join(base, 'file.txt')
  const content = `\ufeff${'日本語\r\n'.repeat(12000)}` // larger than the normal preview
  await writeFile(file, content)
  if (process.platform !== 'win32') await chmod(file, 0o751)
  const response = await read()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const snapshot = await response.json()
  assert.equal(snapshot.content, content)
  assert.match(snapshot.version, /^[a-f0-9]{64}$/)
  const edit = { content: `${content}updated\r\n`, version: snapshot.version }
  const result = await save(edit)
  assert.equal(result.status, 200)
  assert.equal(await readFile(file, 'utf8'), edit.content)
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o751)
  assert.notEqual((await result.json()).version, snapshot.version)
  assert.equal((await save(edit)).status, 409)
  assert.deepEqual(await readdir(base), ['file.txt'])
})

test('source endpoints reject conflicts, partial/unsafe snapshots, and invalid save bodies', { skip: !safeTextEditingSupported }, async t => {
  const { base, app, read, save } = await setup(t)
  const file = join(base, 'file.txt')
  await writeFile(file, 'original')
  const { version } = await (await read()).json()
  assert.equal((await save({ content: 'replacement' })).status, 400)
  assert.equal((await save({ version })).status, 400)
  assert.equal((await app.request('/source?path=file.txt', { method: 'PUT', body: JSON.stringify({ content: 'no', version }) })).status, 415)
  assert.equal((await save({ content: '\ud800', version })).status, 415)
  assert.equal((await save({ content: 'x'.repeat(EDIT_TEXT_LIMIT + 1), version })).status, 413)
  assert.equal((await save({ content: 'x', version, extra: 'x'.repeat(EDIT_TEXT_LIMIT * 7) })).status, 413)
  assert.equal(await readFile(file, 'utf8'), 'original')
  await writeFile(file, 'external')
  assert.equal((await save({ content: 'my edit', version })).status, 409)
  assert.equal(await readFile(file, 'utf8'), 'external')
  for (const bytes of [Buffer.from([0xff]), Buffer.from([0]), Buffer.from('mixed\r\nend\n')]) {
    await writeFile(file, bytes)
    assert.equal((await read()).status, 415)
  }
  await writeFile(file, Buffer.alloc(EDIT_TEXT_LIMIT + 1, 0x61))
  assert.equal((await read()).status, 413)
  assert.equal((await save({ content: 'my edit', version }, 'missing')).status, 404)
})

test('source endpoints never follow path escapes, aliases, or linked files', { skip: !safeTextEditingSupported }, async t => {
  const { base, read, save } = await setup(t)
  await writeFile(join(base, 'file.txt'), 'regular file')
  const { version } = await (await read()).json()
  const edit = { content: 'must not write', version }
  for (const path of ['../file.txt', '/file.txt', './file.txt', 'dir\\file.txt', 'file.txt:stream', '']) {
    assert.equal((await read(path)).status, 400)
    assert.equal((await save(edit, path)).status, 400)
  }
  await mkdir(join(base, 'directory'))
  assert.equal((await read('directory')).status, 415)
  await link(join(base, 'file.txt'), join(base, 'hard.txt'))
  assert.equal((await save(edit)).status, 415)
  if (process.platform !== 'win32') {
    await symlink('file.txt', join(base, 'alias.txt'))
    await symlink('directory', join(base, 'alias'))
    assert.equal((await read('alias.txt')).status, 415)
    assert.equal((await read('alias/file.txt')).status, 400)
  }
  assert.equal(await readFile(join(base, 'file.txt'), 'utf8'), 'regular file')
})

test('concurrent saves cannot both replace a shared version', { skip: !safeTextEditingSupported }, async t => {
  const { base, read, save } = await setup(t)
  const file = join(base, 'file.txt')
  await writeFile(file, 'original')
  const { version } = await (await read()).json()
  const results = await Promise.all(['one', 'two'].map(content => save({ content, version })))
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409])
  assert.equal(await readFile(file, 'utf8'), results[0].ok ? 'one' : 'two')
  assert.deepEqual(await readdir(base), ['file.txt'])
})

test('an aborted save leaves source and directory unchanged', { skip: !safeTextEditingSupported }, async t => {
  const { base, app, read } = await setup(t)
  const file = join(base, 'file.txt')
  await writeFile(file, 'original')
  const { version } = await (await read()).json()
  const response = await app.request('/source?path=file.txt', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'cancelled edit', version }), signal: AbortSignal.abort(),
  })
  assert.equal(response.status, 409)
  assert.equal(await readFile(file, 'utf8'), 'original')
  assert.deepEqual(await readdir(base), ['file.txt'])
})
