import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { appendFile, mkdir, symlink, writeFile } from 'node:fs/promises'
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
async function fixture(root: string, enabled = true) {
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
        for await (const event of local.execute(structuredClone(request), signal)) callbacks.onEvent(event)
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
    ], indexPresent: true })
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
