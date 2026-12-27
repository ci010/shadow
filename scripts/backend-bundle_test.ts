import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { test } from 'node:test'
import { tmpdir } from 'node:os'
import { deflateSync } from 'node:zlib'

function png(): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const payload = Buffer.concat([Buffer.from(type), data])
    let crc = 0xffffffff
    for (const byte of payload) {
      crc ^= byte
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
    const result = Buffer.alloc(payload.length + 8)
    result.writeUInt32BE(data.length); payload.copy(result, 4)
    result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4)
    return result
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(1); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, 255, 255, 255, 255]))), chunk('IEND', Buffer.alloc(0))])
}
import { backendEntries, bundleBackend, compileBackend, stageBackend } from './backend-bundle.ts'
import { directoryFingerprint } from './release-manifest.ts'

// Relocate outside the repository: dependencies cannot resolve from development.
test('relocated Vite backend preserves CLI, assets, WASM and isolated script entry', { timeout: 120_000 }, async () => {
  const repository = fileURLToPath(new URL('..', import.meta.url))
  const root = await mkdtemp(join(await realpath(tmpdir()), 'shadow-bundle-relocated-'))
  try {
    const target = join(root, 'resources/backend')
    const prepared = join(root, 'prepared')
    await compileBackend(repository, join(prepared, 'dist'), [...backendEntries, 'events/input-processor-compiler', 'browser/chrome-adapter', 'mcp/client', 'bots/instruction-skills'])
    const fingerprint = await directoryFingerprint(join(prepared, 'dist'))
    await stageBackend(prepared, target)
    assert.equal(await directoryFingerprint(join(target, 'dist')), fingerprint)
    await rm(prepared, { recursive: true, force: true })
    assert.deepEqual((await readdir(join(target, 'dist/node_modules'))).sort(),
      ['@esbuild', '@img', '@jsquash', '@number0', 'chrome-devtools-mcp', 'detect-libc', 'esbuild', 'semver', 'sharp', 'typescript', 'wasm-feature-detect'])
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import sharp from 'sharp';
      import assert from 'node:assert/strict';
      const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();
      assert.equal((await sharp(png).metadata()).width, 2);
    `], { cwd: join(target, 'dist') })
    const irohPackages = (await readdir(join(target, 'dist/node_modules/@number0'))).sort()
    assert.equal(irohPackages.length, 2)
    assert.equal(irohPackages[0], 'iroh')
    assert.ok(irohPackages[1].startsWith(`iroh-${process.platform}-${process.arch}`))
    assert.match(await readFile(join(target, 'dist/THIRD-PARTY-NOTICES.txt'), 'utf8'), /hono@/)
    assert.ok((await readdir(join(target, 'dist/_chunks'))).length > 1, 'entries should share chunks')
    for (const entry of backendEntries) {
      const file = join(target, 'dist/src', entry + '.js')
      const code = await readFile(file, 'utf8')
      assert.doesNotMatch(code, /__shadow_module_(?:url|dir)__/)
      execFileSync(process.execPath, ['--check', file], { cwd: root, stdio: 'pipe' })
    }
    for (const asset of ['agent/context/AGENTS.tools.md', 'agent/context/sub-behavior.md', 'agent/context/behavior-fragments.md', 'sessions/handoff/HANDOFF.md',
      'agent/types/builtin/general/AGENT.md', 'agent/types/retired-general-legacy.md',
      'execution/processes/windows-guardian.ps1',
      'skills/builtin/computer-use/SKILL.md', 'microapps/sdk.js']) assert.ok(await readFile(join(target, 'dist/src', asset)))
    await assert.rejects(readFile(join(target, 'dist/src/execution/computer/windows-host.cs')), { code: 'ENOENT' })
    await assert.rejects(readFile(join(target, 'dist/src/execution/computer/testing/window.cs')), { code: 'ENOENT' })
    await assert.rejects(readFile(join(target, 'dist/src/execution/computer/testing/input.cs')), { code: 'ENOENT' })
    const skillProbe = `
      import assert from 'node:assert/strict';
      import { instructionSkills } from ${JSON.stringify(pathToFileURL(join(target, 'dist/src/bots/instruction-skills.js')).href)};
      for (const platform of ['qq', 'discord']) {
        const bundle = instructionSkills(platform);
        assert.match(bundle.hint, /Read when/);
        assert.ok(bundle.documents.get('v:skills/' + platform + '-api').includes('ctx.'));
        assert.match(bundle.documents.get('v:skills/bot-sdk/resources/github-app/github-app.ts.txt'), /ctx.crypto.sign/);
        assert.ok(!bundle.documents.has('v:skills/tool-operations'));
      }
    `
    execFileSync(process.execPath, ['--input-type=module', '-e', skillProbe], { cwd: root, stdio: 'pipe' })
    const entry = join(target, 'dist/src/index.js')
    execFileSync(process.execPath, ['--input-type=module', '-e',
      `const backend = await import(${JSON.stringify(pathToFileURL(entry).href)}); if(typeof backend.runRootProcessEntry !== 'function') throw Error('missing CLI');`],
    { cwd: root, encoding: 'utf8', stdio: 'pipe' })
    const electron: string = createRequire(new URL('../desktop/package.json', import.meta.url))('electron')
    // Exercise the exact relocated adapter resolver/transport under both Node and
    // Electron's Node mode. Port 1 is synthetic; tools/list never acquires CDP.
    const chromeProbe = `
      import assert from 'node:assert/strict';
      import { createRequire } from 'node:module';
      const require = createRequire(${JSON.stringify(join(target, 'dist/package.json'))});
      const iroh = require('@number0/iroh');
      assert.equal(iroh.__napiBindingTarget, 'native');
      assert.equal(iroh.SecretKey.generate().toBytes().length, 32);
      assert.ok(require.cache[require.resolve('@number0/' + ${JSON.stringify(irohPackages[1])})]);
      import { bundledChromeAdapter } from ${JSON.stringify(pathToFileURL(join(target, 'dist/src/browser/chrome-adapter.js')).href)};
      import { McpConnection } from ${JSON.stringify(pathToFileURL(join(target, 'dist/src/mcp/client.js')).href)};
      const launch = bundledChromeAdapter();
      assert.ok(launch.args[0].startsWith(${JSON.stringify(target)}));
      assert.equal(launch.command, process.execPath);
      const conn = new McpConnection({ name: 'chrome-devtools', transport: 'stdio', ...launch,
        args: [...launch.args, '--page-id-routing', '--browser-url=http://127.0.0.1:1', '--no-usage-statistics', '--no-performance-crux'] }, launch.cwd, ${JSON.stringify(root)});
      try {
        await conn.connect(AbortSignal.timeout(15000));
        const tools = await conn.listTools(AbortSignal.timeout(15000));
        assert.equal(tools.length, 30);
        assert.ok(tools.find(t => t.name === 'click').inputSchema.required.includes('pageId'));
      } finally { await conn.disconnect(); }
    `
    await writeFile(join(root, '.npmrc'), 'registry=https://registry.invalid/forbidden\n')
    await writeFile(join(root, '.env'), 'NODE_OPTIONS=--require=missing-business-preload.cjs\n')
    for (const executable of [process.execPath, electron]) {
      execFileSync(executable, ['--input-type=module', '-e', chromeProbe], {
        cwd: root, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, PATH: '', NODE_OPTIONS: '', ELECTRON_RUN_AS_NODE: '1' },
      })
    }
    const chromeManifest = join(target, 'dist/node_modules/chrome-devtools-mcp/package.json')
    const originalChromeManifest = await readFile(chromeManifest, 'utf8')
    const invalidChromeManifest = JSON.parse(originalChromeManifest)
    invalidChromeManifest.version = '0.0.0'
    await writeFile(chromeManifest, JSON.stringify(invalidChromeManifest))
    const rejectChrome = `
      import assert from 'node:assert/strict';
      import { bundledChromeAdapter } from ${JSON.stringify(pathToFileURL(join(target, 'dist/src/browser/chrome-adapter.js')).href)};
      assert.throws(() => bundledChromeAdapter(), /repair the application installation/);
    `
    execFileSync(process.execPath, ['--input-type=module', '-e', rejectChrome], { cwd: root })
    await rm(chromeManifest)
    execFileSync(process.execPath, ['--input-type=module', '-e', rejectChrome], { cwd: root })
    await writeFile(chromeManifest, originalChromeManifest)
    const processor = join(root, 'processor')
    await mkdir(processor)
    await writeFile(join(processor, 'valid.ts'),
      'export function run() { const ids: Array<string> = ["fixture"]; return { action: "ignore" as const, state: { ids } } }')
    await writeFile(join(processor, 'invalid.ts'), 'export function run() { return { action: "invalid" as const } }')
    const compilerUrl = pathToFileURL(join(target, 'dist/src/events/input-processor-compiler.js')).href
    const checkCompiler = `
      import assert from 'node:assert/strict';
      const { compileProcessor } = await import(${JSON.stringify(compilerUrl)});
      const valid = await compileProcessor(${JSON.stringify(processor)}, 'valid.ts');
      assert.equal(valid.ok, true, JSON.stringify(valid.diagnostics));
      assert.match(valid.code, /function run/);
      const invalid = await compileProcessor(${JSON.stringify(processor)}, 'invalid.ts');
      assert.equal(invalid.ok, false);
      assert.ok(invalid.diagnostics.length);
      assert.equal(invalid.code, '');
    `
    for (const executable of [process.execPath, electron]) {
      execFileSync(executable, ['--input-type=module', '-e', checkCompiler], {
        cwd: root, encoding: 'utf8', stdio: 'pipe',
        env: { ...process.env, NODE_OPTIONS: '', ELECTRON_RUN_AS_NODE: '1', ESBUILD_BINARY_PATH: '' },
      })
    }
    execFileSync(process.execPath, [join(target, 'dist/src/a2a/mcp-cli.js'), '--help'], { cwd: root, stdio: 'pipe' })
    execFileSync(process.execPath, ['--import', pathToFileURL(join(target, 'dist/src/execution/network/proxy-preload.js')).href,
      '-e', ''], { cwd: root, stdio: 'pipe', env: { ...process.env, SHADOW_APP_NETWORK_PROXY: '', NODE_OPTIONS: '' } })
    for (const asset of ['jpeg/codec/dec/mozjpeg_dec.wasm', 'webp/codec/dec/webp_dec.wasm']) {
      const bytes = await readFile(join(target, 'dist/node_modules/@jsquash', asset))
      assert.ok(WebAssembly.validate(bytes), `Missing or invalid bundled ${asset}`)
    }
    const worker = new Worker(pathToFileURL(join(target, 'dist/src/utils/image-codec-worker.js')), {
      execArgv: [], workerData: { bytes: Uint8Array.from(png()), width: 1, height: 1 },
    })
    try {
      const [image] = await once(worker, 'message', { signal: AbortSignal.timeout(10_000) })
      assert.ok(image instanceof Uint8Array && image.length > 0, 'WASM conversion must not silently fall back')
    } finally { await worker.terminate() }
    const child = fork(join(target, 'dist/src/script-runtime/worker.js'), [], {
      cwd: root, execArgv: ['--experimental-vm-modules', '--experimental-import-meta-resolve', '--no-warnings'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    try {
      const packet = once(child, 'message', { signal: AbortSignal.timeout(10_000) })
      child.send({ type: 'start', code: 'export function run() { return 42 }', args: '{}',
        policy: { kind: 'restricted', mode: 'test', imports: [] }, entry: 'run', filename: join(root, 'guest.ts'),
        toolNames: [], maxCalls: 0, envKeys: [] })
      const [message] = await packet
      assert.deepEqual(message, { type: 'result', json: '42' })
    } finally {
      if (child.connected) child.disconnect()
      if (child.exitCode === null) await once(child, 'exit')
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('backend bundling refuses to erase the source tree or checked output', async () => {
  const repository = fileURLToPath(new URL('..', import.meta.url))
  await assert.rejects(bundleBackend(repository, repository), /must be separate/)
  await assert.rejects(bundleBackend(repository, join(repository, 'dist')), /must be separate/)
})
