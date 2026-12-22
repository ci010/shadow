import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { appendFile, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { test } from 'node:test'
import { COPILOT_CHUNK } from '../execution/copilot-read.ts'
import { DEVICE_HOME_WORKDIR } from '../execution/device-home.ts'
import { LocalExecutor } from '../execution/local-executor.ts'
import { ManagedChildWorkdirs } from '../execution/managed-child-workdirs.ts'
import { ProcessManager } from '../execution/processes/manager.ts'
import { RemoteExecutor } from '../execution/remote-executor.ts'
import { ProjectExecutor } from '../projects/executor.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { COPILOT_IMPORT_OPERATION, createImportDeviceSource } from './devices.ts'

const signal = new AbortController().signal
const log = 'events.jsonl'
const yaml = 'workspace.yaml'
async function fixture(root: string, enabled = true, legacy = false) {
  const home = join(root, 'main')
  const child = join(root, 'child')
  for (const path of [home, child]) {
    const dir = join(path, '.copilot/session-state/a')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, log), path)
  }
  const dirs = new ManagedChildWorkdirs(join(root, 'storage'), 'child', [], child, enabled)
  await dirs.init()
  const local = new LocalExecutor(new ProcessManager(), 'child', dirs.operationHandlers, (request, signal) => dirs.assertCanExecute(request, signal))
  let online = true
  const remote = new RemoteExecutor({
    async dispatchJob(request, callbacks) {
      try {
        for await (const event of local.execute(structuredClone(request), signal)) {
          if (legacy && event.type === 'stdout') {
            callbacks.onEvent({ ...event, chunk: JSON.stringify({ keys: [], indexPresent: true }) })
          } else callbacks.onEvent(event)
        }
      } catch { callbacks.onDisconnect('Child rejected request') }
    },
    dispatchCancellation(_node, id) { void local.cancel(id) },
  })
  const executor = new ProjectExecutor('default', remote, request => {
    assert.equal(request.nodeId, 'child')
    assert.equal(request.operation, COPILOT_IMPORT_OPERATION)
    assert.equal(request.workdirId, DEVICE_HOME_WORKDIR)
  }, () => assert.fail('must not journal import jobs'))
  const source = createImportDeviceSource({ mainNodeId: () => 'main', home, executor, available: node => online && node === 'child' })
  return { home, child, source, local, executor, disconnect() { online = false } }
}

test('Main and scoped Child scan only direct Copilot files and stream exact bytes without retaining jobs', () => withTempWorkspace(async root => {
  const { home, child, source, local, executor } = await fixture(root)
  const bytes = randomBytes(COPILOT_CHUNK * 3 + 1)
  for (const [node, path] of [['main', home], ['child', child]] as const) {
    const dir = join(path, '.copilot/session-state')
    await mkdir(join(dir, 'ignored/nested'), { recursive: true })
    await writeFile(join(dir, 'ignored/nested', log), 'ignored')
    await writeFile(join(dir, 'a', log), bytes)
    await writeFile(join(dir, '../session-store.db'), '')
    assert.deepEqual(await source.scan(node, '', signal), { keys: [
      { key: 'a', log: true, workspace: false }, { key: 'ignored', log: false, workspace: false },
    ], indexPresent: true, indexWarning: true })
    assert.equal(await new Response(await source.read(node, '', 'a', yaml, signal)).text(), '')
    const stream = await source.read(node, '~/.copilot/session-state', 'a', log, signal)
    assert.deepEqual(Buffer.from(await new Response(stream).arrayBuffer()), bytes)
    await mkdir(join(path, 'data/key'), { recursive: true })
    await writeFile(join(path, 'data/key', yaml), 'cwd: fixture')
    assert.deepEqual((await source.scan(node, '~\\data', signal)).keys, [{ key: 'key', log: false, workspace: true }])
    assert.equal(await new Response(await source.read(node, 'data', 'key', yaml, signal)).text(), 'cwd: fixture')
  }
  assert.equal(executor.hasPendingJobs, false)
  assert.equal(local.copyJobRetention.payloadJobs, 0)
  assert.ok(local.copyJobRetention.recentJobIds > 4)
}))

test('Child without device-home read opt-in denies even if Main reports availability', () => withTempWorkspace(async root => {
  const { source } = await fixture(root, false)
  await assert.rejects(source.scan('child', '', signal))
  await assert.rejects(source.read('child', '', 'a', log, signal))
  await assert.rejects(source.read('child', '', 'a', yaml, signal))
}))

test('no arbitrary file, absolute path, traversal or symlink on either device', () => withTempWorkspace(async root => {
  const { home, child, source } = await fixture(root)
  for (const [node, path] of [['main', home], ['child', child]] as const) {
    const dir = join(path, '.copilot/session-state')
    await symlink(dir, join(path, 'alias'), 'junction')
    await symlink(join(dir, 'a'), join(dir, 'linked'), 'junction')
    await symlink(join(dir, 'a'), join(dir, 'a', yaml), 'junction')
    for (const invalid of ['alias', '../child', '/absolute', 'C:\\data', '~/.copilot/../.copilot/session-state']) {
      await assert.rejects(source.scan(node, invalid, signal))
    }
    for (const key of ['linked', '../a', 'a/b', 'a\\b', '..']) await assert.rejects(source.read(node, '', key, log, signal))
    await assert.rejects(source.read(node, '', 'a', yaml, signal))
    await assert.rejects(source.read(node, '', 'a', 'other' as typeof log, signal))
  }
}))

test('abort, changed file and disconnect stop subsequent chunks without fallback', () => withTempWorkspace(async root => {
  const { source, child, disconnect } = await fixture(root)
  const path = join(child, '.copilot/session-state/a', log)
  await writeFile(path, randomBytes(COPILOT_CHUNK + 1))
  for (const action of ['abort', 'change', 'disconnect']) {
    const controller = new AbortController()
    const reader = (await source.read('child', '', 'a', log, controller.signal)).getReader()
    assert.equal((await reader.read()).value?.length, COPILOT_CHUNK)
    if (action === 'abort') controller.abort()
    if (action === 'change') await appendFile(path, 'changed')
    if (action === 'disconnect') disconnect()
    await assert.rejects(reader.read())
  }
  await assert.rejects(source.scan('child', '', signal))
}))

test('Child pagination skips unrelated folders and never follows a linked file', () => withTempWorkspace(async root => {
  const { child, source } = await fixture(root)
  const dir = join(child, '.copilot/session-state')
  await mkdir(join(dir, '0-unrelated'))
  for (let i = 0; i < 130; i++) {
    const key = join(dir, `session-${i}`)
    await mkdir(key)
    await writeFile(join(key, log), '')
  }
  if (process.platform !== 'win32') {
    await symlink(join(dir, 'a', log), join(dir, 'a', yaml))
    await assert.rejects(source.read('child', '', 'a', yaml, signal))
  }
  const { keys } = await source.scan('child', '', signal)
  assert.equal(keys.length, 131)
  assert.equal(new Set(keys.map(k => k.key)).size, 131)
  assert.ok(keys.every(k => k.log && !k.workspace))
}))

const schema = `CREATE TABLE sessions(id TEXT PRIMARY KEY,cwd TEXT);
  CREATE TABLE turns(id INTEGER PRIMARY KEY,session_id TEXT,turn_index INTEGER,user_message TEXT,assistant_response TEXT,timestamp TEXT)`

test('index-only and empty logs recover ordered text on both devices without touching db or WAL sidecars', () => withTempWorkspace(async root => {
  const { source, home, child } = await fixture(root)
  const content = '问😀'.repeat(80_000)
  for (const [node, path] of [['main', home], ['child', child]] as const) {
    const dir = join(path, '.copilot')
    await mkdir(join(dir, 'session-state/b'))
    await writeFile(join(dir, 'session-state/b', log), '')
    await writeFile(join(dir, 'session-state/b/index.turns'), 'not a real source')
    const db = new DatabaseSync(join(dir, 'session-store.db'))
    try {
      if (node === 'child') db.exec('PRAGMA journal_mode=WAL')
      db.exec(schema)
      db.exec(`INSERT INTO sessions VALUES ('a',null),('c','/work'),('d',null);
        INSERT INTO turns VALUES (3,'a',0,'duplicate',null,null),(4,'b',0,null,'only',null),
          (1,'c',1,null,'last','t1'),(7,'c',0,'  ','second','t0'),(8,'d',0,'  ',null,null)`)
      db.prepare('INSERT INTO turns VALUES (6,?,0,?,null,?)').run('c', content, 't0')
      async function snapshot() {
        const names = (await readdir(dir)).filter(n => n.startsWith('session-store.db')).sort()
        return Promise.all(names.map(async name => [name, await readFile(join(dir, name))]))
      }
      const before = await snapshot()
      assert.deepEqual(await source.scan(node, '', signal), { keys: [
        { key: 'a', log: true, workspace: false },
        { key: 'b', log: false, workspace: false, partial: true, turns: 1 },
        { key: 'c', log: false, workspace: false, partial: true, turns: 3 },
        { key: 'd', log: false, workspace: false },
      ], indexPresent: true })
      const text = await new Response(await source.read(node, '', 'c', 'index.turns', signal)).text()
      assert.deepEqual(text.trim().split('\n').map(line => JSON.parse(line)), [
        { type: 'session.start', data: { sessionId: 'c', context: { cwd: '/work' }, indexTurns: 3 } },
        { type: 'user.message', timestamp: 't0', data: { turn_index: 0, content } },
        { type: 'assistant.message', timestamp: 't0', data: { turn_index: 0, content: 'second' } },
        { type: 'assistant.message', timestamp: 't1', data: { turn_index: 1, content: 'last' } },
      ])
      assert.match(await new Response(await source.read(node, '', 'b', 'index.turns', signal)).text(), /"only"/)
      await assert.rejects(source.read(node, '', 'd', 'index.turns', signal))
      await assert.rejects(source.read(node, '', 'a', 'index.turns', signal))
      assert.deepEqual(await snapshot(), before)
    } finally { db.close() }
  }
}))

test('bad schema, linked index and unrelated custom roots cannot expose data or suppress JSONL', () => withTempWorkspace(async root => {
  const { source, home } = await fixture(root)
  const db = new DatabaseSync(join(home, '.copilot/session-store.db'))
  db.exec(`CREATE TABLE other(id,cwd); CREATE VIEW sessions AS SELECT * FROM other; CREATE TABLE turns(id)`)
  db.close()
  const scan = await source.scan('main', '', signal)
  assert.equal(scan.indexWarning, true)
  assert.equal(scan.keys[0].log, true)
  await mkdir(join(home, 'archive/other'), { recursive: true })
  const good = new DatabaseSync(join(home, 'archive/session-store.db'))
  good.exec(schema + `; INSERT INTO turns VALUES (1,'c',0,'only',null,null)`)
  good.close()
  assert.equal((await source.scan('main', 'archive/session-state', signal)).keys[0].partial, true)
  assert.equal((await source.scan('main', 'archive/other', signal)).indexPresent, false)
  await assert.rejects(source.read('main', 'archive/other', 'c', 'index.turns', signal))
  if (process.platform !== 'win32') {
    await symlink(join(home, 'archive/session-store.db'), join(home, 'archive/session-store.db-wal'))
    await assert.rejects(source.read('main', 'archive/session-state', 'c', 'index.turns', signal))
  }
}))

test('legacy Child presence-only scans explicitly warn that index recovery is unavailable', () => withTempWorkspace(async root => {
  const { source } = await fixture(root, true, true)
  assert.deepEqual(await source.scan('child', '', signal), { keys: [], indexPresent: true, indexWarning: true })
}))

test('one oversized index turn does not hide other recoverable conversations', () => withTempWorkspace(async root => {
  const { source, home } = await fixture(root)
  const db = new DatabaseSync(join(home, '.copilot/session-store.db'))
  try {
    db.exec(schema + `; INSERT INTO turns VALUES (1,'large',0,cast(zeroblob(33554433) AS text),null,null),
      (2,'small',0,'keep',null,null)`)
  } finally { db.close() }
  const scan = await source.scan('main', '', signal)
  assert.deepEqual(scan.keys.filter(row => row.partial).map(row => row.key), ['large', 'small'])
  await assert.rejects(source.read('main', '', 'large', 'index.turns', signal))
  assert.match(await new Response(await source.read('main', '', 'small', 'index.turns', signal)).text(), /"keep"/)
}))
