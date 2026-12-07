import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ToolNoEffectError, ToolOutcomeUnknownError } from '../../tools/tool.ts'
import { LAYERFS_V2_PINS, isHexCommitId, isHexRevision } from './bootstrap-pins.ts'
import { LayerFSClient } from './client.ts'
import {
  LAYERFS_ERROR_CODES,
  LayerFSFileNotFoundError,
  LayerFSNoEffectError,
  LayerFSOutcomeUnknownError,
  getLayerFSErrorCode,
  mapLayerFSError,
} from './errors.ts'
import {
  NdjsonLineSplitter,
  decodeWireValue,
  encodeWireValue,
  parseWorkerLine,
  serializeWorkerLine,
} from './protocol.ts'
import { validateV2MutationReceipt, validateV2PublicationReceipt } from './publication-receipt.ts'
import { LocalNodeTransport, buildCleanWorkerEnv, buildWslSpawnSpec } from './transport.ts'
import { writeFakeLayerFSModule } from './v2-test-fixture.ts'

test('bootstrap-pins exposes valid 40-hex revision and helpers', () => {
  assert.equal(isHexRevision(LAYERFS_V2_PINS.revision), true)
  assert.equal(isHexRevision(LAYERFS_V2_PINS.releaseBaselineRevision), true)
  assert.equal(isHexRevision('not-a-sha'), false)
  assert.equal(isHexCommitId('aabbccdd'), true)
  assert.equal(isHexCommitId('abc'), false)
  assert.equal(LAYERFS_V2_PINS.homeLayoutVersion, 4)
  assert.equal(LAYERFS_V2_PINS.storeSchemaVersion, 3)
  assert.equal(LAYERFS_V2_PINS.defaultSandboxWorkspacesCapacity, 16)
})

test('protocol round-trips Uint8Array, bigint, nested objects, and chunked NDJSON lines', () => {
  const bytes = new Uint8Array([0, 1, 2, 254, 255])
  const payload = {
    id: 7,
    type: 'result' as const,
    data: { bytes, count: 9007199254740993n, nested: [{ ok: true }] },
  }
  const encoded = encodeWireValue(payload)
  const decoded = decodeWireValue(encoded) as typeof payload
  assert.ok(decoded.data.bytes instanceof Uint8Array)
  assert.deepEqual([...decoded.data.bytes], [0, 1, 2, 254, 255])
  assert.equal(decoded.data.count, 9007199254740993n)

  const line = serializeWorkerLine(payload)
  const splitter = new NdjsonLineSplitter()
  const part1 = splitter.push(line.slice(0, 12))
  assert.deepEqual(part1, [])
  const part2 = splitter.push(line.slice(12))
  assert.equal(part2.length, 1)
  const parsed = parseWorkerLine(part2[0]!)
  assert.equal(parsed.type, 'result')
  if (parsed.type === 'result') {
    const data = parsed.data as typeof payload.data
    assert.deepEqual([...data.bytes], [0, 1, 2, 254, 255])
    assert.equal(data.count, 9007199254740993n)
  }
})

test('buildCleanWorkerEnv strips inherited LAYERFS_* vars and buildWslSpawnSpec unsets them in WSL', () => {
  const env = buildCleanWorkerEnv(
    {
      modulePath: '/opt/layerfs/api/node/index.js',
      root: '/var/lib/shadow-layerfs-v2/abc',
      nativeAddon: '/opt/layerfs/layerfs.node',
      logsTag: 'proj-1',
    },
    {
      PATH: '/usr/bin',
      LAYERFS_HOME: '/legacy/v1/home',
      LAYERFS_STORE_PATH: '/legacy/v1/store.sqlite',
      LAYERFS_WORKER_ENDPOINT: 'http://127.0.0.1:9999',
    },
  )
  assert.equal(env.LAYERFS_HOME, undefined)
  assert.equal(env.LAYERFS_STORE_PATH, undefined)
  assert.equal(env.LAYERFS_WORKER_ENDPOINT, undefined)
  assert.equal(env.LAYERFS_ROOT, '/var/lib/shadow-layerfs-v2/abc')
  assert.equal(env.LAYERFS_NATIVE, '/opt/layerfs/layerfs.node')
  assert.equal(env.LAYERFS_LOGS_TAG, 'proj-1')
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1')

  const spec = buildWslSpawnSpec({
    distribution: 'Ubuntu-24.04',
    wslUser: 'root',
    linuxNode: '/usr/local/bin/node',
    modulePath: '/opt/layerfs/api/node/index.js',
    root: '/var/lib/shadow-layerfs-v2/abc',
    nativeAddon: '/opt/layerfs/layerfs.node',
  })
  assert.equal(spec.command, 'wsl.exe')
  assert.deepEqual(spec.args.slice(0, 6), ['-d', 'Ubuntu-24.04', '-u', 'root', '--', 'sh'])
  assert.equal(spec.args[6], '-c')
  assert.match(spec.args[7]!, /unset "\$k"/)
  assert.match(spec.args[7]!, /LAYERFS_ROOT='\/var\/lib\/shadow-layerfs-v2\/abc'/)
  assert.match(spec.args[7]!, /LAYERFS_NATIVE='\/opt\/layerfs\/layerfs\.node'/)
})

test('mapLayerFSError classifies all 13 LayerFS 2.x codes accurately', () => {
  assert.equal(LAYERFS_ERROR_CODES.length, 13)

  const definiteCodes = [
    'InvalidInput',
    'Unsupported',
    'Exists',
    'Conflict',
    'Dirty',
    'InUse',
    'Busy',
    'Capacity',
    'Unavailable',
    'Unresolved',
  ] as const

  for (const code of definiteCodes) {
    const mapped = mapLayerFSError(
      { code, message: `${code} occurred`, fix: `Fix ${code}`, fields: { extra: 1 } },
      { mutating: true },
    )
    assert.ok(mapped instanceof LayerFSNoEffectError, `${code} must map to LayerFSNoEffectError`)
    assert.ok(mapped instanceof ToolNoEffectError)
    assert.equal(getLayerFSErrorCode(mapped), code)
    assert.equal(mapped.fix, `Fix ${code}`)
    assert.deepEqual(mapped.fields, { extra: 1 })
    assert.match(mapped.message, new RegExp(`Fix ${code}`))
  }

  // NotFound on fileRead -> LayerFSFileNotFoundError
  const nfRead = mapLayerFSError(
    { code: 'NotFound', message: 'missing' },
    { mutating: false, fileRead: true, filePath: 'a/b.txt' },
  )
  assert.ok(nfRead instanceof LayerFSFileNotFoundError)
  assert.ok(nfRead instanceof ToolNoEffectError)
  assert.match(nfRead.message, /a\/b\.txt/)

  // NotFound on non-fileRead -> LayerFSNoEffectError
  const nfOther = mapLayerFSError({ code: 'NotFound', message: 'missing branch' }, { mutating: false })
  assert.ok(nfOther instanceof LayerFSNoEffectError)
  assert.ok(!(nfOther instanceof LayerFSFileNotFoundError))

  // Unknown -> always ToolOutcomeUnknownError
  const unkRead = mapLayerFSError({ code: 'Unknown', message: 'uncertain' }, { mutating: false })
  assert.ok(unkRead instanceof LayerFSOutcomeUnknownError)
  assert.ok(unkRead instanceof ToolOutcomeUnknownError)

  // attempted: true escalates even a definite code to ToolOutcomeUnknownError
  const attemptedBusy = mapLayerFSError(
    { code: 'Busy', message: 'interrupted', attempted: true },
    { mutating: true },
  )
  assert.ok(attemptedBusy instanceof LayerFSOutcomeUnknownError)
  assert.ok(attemptedBusy instanceof ToolOutcomeUnknownError)

  // Failed -> NoEffect for read, OutcomeUnknown for mutating
  const failedRead = mapLayerFSError({ code: 'Failed', message: 'io err' }, { mutating: false })
  assert.ok(failedRead instanceof LayerFSNoEffectError)
  const failedWrite = mapLayerFSError({ code: 'Failed', message: 'io err' }, { mutating: true })
  assert.ok(failedWrite instanceof LayerFSOutcomeUnknownError)
})

test('validateV2PublicationReceipt and validateV2MutationReceipt enforce 2.x detail:true schemas', () => {
  const validMerge = {
    outcome: 'merged',
    commit: 'aabbccdd',
    branch: 'main',
    parent: '1122',
    second_parent: '3344',
    merge_base: '0011',
    root: 'eeff',
    units_count: 2,
  }
  assert.equal(validateV2PublicationReceipt('merge', validMerge, { branch: 'main' }).commit, 'aabbccdd')
  assert.equal(
    validateV2PublicationReceipt('merge', { ...validMerge, outcome: 'fast_forward', second_parent: null }, { branch: 'main' }).outcome,
    'fast_forward',
  )
  assert.throws(() => validateV2PublicationReceipt('merge', { ...validMerge, branch: 'other' }, { branch: 'main' }))
  assert.throws(() => validateV2PublicationReceipt('merge', { ...validMerge, outcome: 'ok' }, { branch: 'main' }))
  assert.throws(() => validateV2PublicationReceipt('merge', { ...validMerge, units_count: -1 }, { branch: 'main' }))
  assert.throws(() => validateV2PublicationReceipt('merge', {}, { branch: 'main' }))

  const validPublish = {
    outcome: 'published',
    commit: '55667788',
    branch: 'release',
    source_commit: 'aabbccdd',
    base: '1122',
    root: 'eeff',
  }
  assert.equal(
    validateV2PublicationReceipt('publish', validPublish, { branch: 'release', sourceCommit: 'aabbccdd' }).commit,
    '55667788',
  )
  assert.throws(() =>
    validateV2PublicationReceipt('publish', validPublish, { branch: 'release', sourceCommit: '9999' }),
  )
  assert.throws(() => validateV2PublicationReceipt('publish', { ...validPublish, branch: 'wrong' }, { branch: 'release' }))

  const validMut = { outcome: 'written', commit: 'abcd', branch: 'feat', root: 'efef' }
  assert.equal(validateV2MutationReceipt(validMut, { branch: 'feat' }).commit, 'abcd')
  assert.throws(() => validateV2MutationReceipt(validMut, { branch: 'other' }))
  assert.throws(() => validateV2MutationReceipt({ ok: true }))
})

test('LocalNodeTransport + LayerFSClient run end-to-end against fake @layerfs/node with env isolation, errors, progress, cancel, spill reads, and clean close', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shadow-lfs-v2-stage1-'))
  const closeMarker = join(dir, 'closed.txt')
  try {
    const modulePath = await writeFakeLayerFSModule(dir)
    const transport = new LocalNodeTransport({
      modulePath,
      root: join(dir, 'root'),
      nativeAddon: join(dir, 'layerfs.node'),
      logsTag: 'stage1-test',
      baseEnv: {
        ...process.env,
        LAYERFS_LEAKED_VAR: 'must-not-appear',
        FAKE_CLOSE_MARKER: closeMarker,
      },
    })
    const client = new LayerFSClient(transport)
    await client.start()
    assert.equal(client.connected, true)
    assert.ok(typeof client.workerPid === 'number' && client.workerPid > 0)

    // Env isolation verified inside worker
    const home = await client.home.init()
    assert.equal(home.layout, 4)
    const workerEnv = home.env as Record<string, string | undefined>
    assert.equal(workerEnv.LAYERFS_LEAKED_VAR, undefined)
    assert.equal(workerEnv.LAYERFS_LOGS_TAG, 'stage1-test')

    // File read / binary detection / NotFound mapping
    const textRead = await client.file.read('default/demo', 'main', 'README.md')
    assert.equal(textRead.binary, false)
    if (!textRead.binary) assert.match(textRead.text, /hello world/)

    const binRead = await client.file.read('default/demo', 'main', 'binary.png')
    assert.equal(binRead.binary, true)
    assert.equal(binRead.size, 1024)

    await assert.rejects(
      client.file.read('default/demo', 'main', 'does-not-exist.txt'),
      (err: unknown) => err instanceof LayerFSFileNotFoundError && getLayerFSErrorCode(err) === 'NotFound',
    )

    // Write with Uint8Array round-trip + detail:true mutation receipt
    const writeReceipt = await client.file.write(
      'default/demo',
      'feat',
      'notes.txt',
      new TextEncoder().encode('written via bytes'),
    )
    validateV2MutationReceipt(writeReceipt, { branch: 'feat' })
    const reread = await client.file.read('default/demo', 'feat', 'notes.txt')
    assert.equal(reread.binary, false)
    if (!reread.binary) assert.equal(reread.text, 'written via bytes')

    // All 13 error codes over live RPC
    for (const code of LAYERFS_ERROR_CODES) {
      await assert.rejects(
        client.file.read('default/demo', 'main', `err:${code}`),
        (err: unknown) => {
          if (code === 'Unknown') {
            return err instanceof LayerFSOutcomeUnknownError && getLayerFSErrorCode(err) === 'Unknown'
          }
          if (code === 'NotFound') {
            return err instanceof LayerFSFileNotFoundError && getLayerFSErrorCode(err) === 'NotFound'
          }
          return err instanceof LayerFSNoEffectError && getLayerFSErrorCode(err) === code
        },
      )
    }

    // Mutating Failed & attempted:true Busy -> ToolOutcomeUnknownError
    await assert.rejects(
      client.file.write('default/demo', 'feat', 'err:Failed', 'x'),
      (err: unknown) => err instanceof LayerFSOutcomeUnknownError && getLayerFSErrorCode(err) === 'Failed',
    )
    await assert.rejects(
      client.file.write('default/demo', 'feat', 'err-attempted-busy', 'x'),
      (err: unknown) => err instanceof LayerFSOutcomeUnknownError && getLayerFSErrorCode(err) === 'Busy',
    )

    // Merge conflict preserves structured fields + fix
    await assert.rejects(
      client.branch.merge('default/demo', 'conflict-branch', 'feat'),
      (err: unknown) =>
        err instanceof LayerFSNoEffectError &&
        err.layerfsCode === 'Conflict' &&
        Array.isArray(err.fields?.conflicts) &&
        err.fields.conflicts[0] === '/src/app.ts',
    )

    // Valid merge & publish receipts (including units_count: null)
    const mergeReceipt = await client.branch.merge('default/demo', 'main', 'feat')
    validateV2PublicationReceipt('merge', mergeReceipt, { branch: 'main' })
    const publishReceipt = await client.branch.publish('default/demo', 'feat')
    validateV2PublicationReceipt('publish', publishReceipt, { branch: 'feat', sourceCommit: 'aabbccdd' })

    // workspace.exec + on_progress + concurrent workspace.cancel
    let observedExecId: string | undefined
    const execPromise = client.workspace.exec('ws-1', 'sleep-until-cancel', {
      on_progress: (progress) => {
        if (progress.phase === 'start' && progress.exec) {
          observedExecId = progress.exec
          void client.workspace.cancel('ws-1', { exec: progress.exec })
        }
      },
    })
    const cancelResult = await execPromise
    assert.equal(observedExecId, 'exec-test-001')
    assert.equal(cancelResult.cancelled, true)
    assert.equal(cancelResult.exit_code, 137)

    // Spill file readable via sandbox.files before unmount, deleted after unmount
    const spillExec = await client.workspace.exec('ws-1', 'spill-output')
    assert.equal(spillExec.stdout, 'inline-head')
    assert.equal(spillExec.stdout_file, '/tmp/stdout-spill.log')
    const chunk = await client.sandbox.files('sb-1', spillExec.stdout_file!, { byte_offset: 4, byte_length: 6 })
    assert.equal(chunk.text, '456789')
    assert.ok(chunk.bytes instanceof Uint8Array)
    await client.workspace.unmount('ws-1')
    await assert.rejects(
      client.sandbox.files('sb-1', spillExec.stdout_file!),
      (err: unknown) => err instanceof LayerFSNoEffectError && getLayerFSErrorCode(err) === 'NotFound',
    )

    // Clean shutdown runs layerfs.close()
    await client.close()
    assert.equal(client.connected, false)
    assert.equal(await readFile(closeMarker, 'utf8'), 'closed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('mid-call worker crash maps mutating call to ToolOutcomeUnknownError and read-only call to ToolNoEffectError', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shadow-lfs-v2-crash-'))
  try {
    const modulePath = await writeFakeLayerFSModule(dir)

    // 1. Mutating crash -> ToolOutcomeUnknownError
    const writeTransport = new LocalNodeTransport({ modulePath, root: join(dir, 'root1') })
    const writeClient = new LayerFSClient(writeTransport)
    await writeClient.start()
    await assert.rejects(
      writeClient.file.write('default/demo', 'feat', 'crash-now', 'boom'),
      (err: unknown) => err instanceof LayerFSOutcomeUnknownError && err instanceof ToolOutcomeUnknownError,
    )
    assert.equal(writeClient.connected, false)

    // 2. Read-only crash -> ToolNoEffectError
    const readTransport = new LocalNodeTransport({ modulePath, root: join(dir, 'root2') })
    const readClient = new LayerFSClient(readTransport)
    await readClient.start()
    await assert.rejects(
      readClient.file.read('default/demo', 'main', 'crash-now'),
      (err: unknown) => err instanceof LayerFSNoEffectError && err instanceof ToolNoEffectError,
    )
    assert.equal(readClient.connected, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
