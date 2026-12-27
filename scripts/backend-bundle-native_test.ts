import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire, findPackageJSON } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { stageBackend } from './backend-bundle.ts'
import { desktopTarget } from './desktop-target.ts'
import { isolatedEnvironment } from './packaged-verification.ts'
import { directoryFingerprint } from './release-manifest.ts'
import { nativeProbeArgs } from './verify-desktop-native.ts'

async function preparedFixture() {
  const root = await mkdtemp(join(tmpdir(), 'shadow-native-stage-'))
  const dist = join(root, 'dist')
  const target = join(root, 'resources/backend')
  const modules = join(dist, 'node_modules')
  await mkdir(join(dist, 'src'), { recursive: true })
  await writeFile(join(dist, 'src/index.js'), '// prepared')
  for (const name of ['@number0/iroh-linux-x64-gnu', '@esbuild/linux-x64', 'esbuild/bin', '@img/sharp-linux-x64', '@img/sharp-libvips-linux-x64']) {
    await mkdir(join(modules, name), { recursive: true })
    await writeFile(join(modules, name, 'esbuild'), 'linux')
  }
  return { root, target, dist, modules, staged: join(target, 'dist/node_modules') }
}

for (const [platform, arch, suffix] of [['win32', 'x64', '-msvc'], ['darwin', 'arm64', '']] as const) {
  test(`stage Ubuntu prepared backend for ${platform}/${arch} without changing receipt inputs`, async t => {
    const { root, target, dist, modules, staged } = await preparedFixture()
    t.after(() => rm(root, { recursive: true, force: true }))
    const desktop = desktopTarget(platform, arch)
    const binding = `iroh-${platform}-${arch}${suffix}`
    for (const [name, native] of [['@number0/iroh', `@number0/${binding}`], ['esbuild', `@esbuild/${platform}-${arch}`]]) {
      const loader = JSON.stringify({ name, version: '1', optionalDependencies: { [native]: '1' } })
      for (const base of [modules, join(root, 'node_modules')]) {
        await mkdir(join(base, name), { recursive: true })
        await writeFile(join(base, name, 'package.json'), loader)
      }
      const pkg = join(root, 'node_modules', native)
      await mkdir(pkg, { recursive: true })
      await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: native, version: '1' }))
    }
    const natives = [`sharp-${platform}-${arch}`]
    if (platform === 'darwin') natives.push(`sharp-libvips-${platform}-${arch}`)
    const optionalDependencies: Record<string, string> = {}
    for (const name of natives) {
      const pkg = join(root, 'node_modules/@img', name)
      await mkdir(pkg, { recursive: true })
      const version = name.includes('libvips') ? '2' : '1'
      optionalDependencies[`@img/${name}`] = version
      await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: `@img/${name}`, version }))
    }
    for (const base of [modules, join(root, 'node_modules')]) {
      await mkdir(join(base, 'sharp'), { recursive: true })
      await writeFile(join(base, 'sharp/package.json'), JSON.stringify({ name: 'sharp', version: '1', optionalDependencies }))
    }
    const before = await directoryFingerprint(dist)
    await stageBackend(root, target, desktop)
    assert.deepEqual((await readdir(join(staged, '@number0'))).sort(), ['iroh', binding])
    assert.deepEqual(await readdir(join(staged, '@esbuild')), [`${platform}-${arch}`])
    assert.deepEqual((await readdir(join(staged, '@img'))).sort(), natives)
    assert.deepEqual(await readdir(join(staged, 'esbuild')), ['package.json'])
    assert.equal(await readFile(join(target, 'dist/src/index.js'), 'utf8'), '// prepared')
    await writeFile(join(root, 'node_modules/@number0', binding, 'package.json'), JSON.stringify({ name: `@number0/${binding}`, version: '2' }))
    await assert.rejects(stageBackend(root, target, desktop), /Incompatible desktop binding/)
    assert.equal(await directoryFingerprint(dist), before)
  })
}

test('isolated native probe imports staged Iroh and runs target esbuild', async t => {
  const { root, target, modules } = await preparedFixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const require = createRequire(import.meta.url)
  const installed = join(import.meta.dirname, '../node_modules')
  await symlink(installed, join(root, 'node_modules'), 'junction')
  for (const name of ['@number0/iroh', 'esbuild']) {
    await cp(dirname(require.resolve(`${name}/package.json`)), join(modules, name), { recursive: true })
  }
  const sharp = require.resolve('sharp')
  for (const name of ['sharp', '@img/colour', 'detect-libc', 'semver']) {
    await cp(dirname(findPackageJSON(name, sharp)!), join(modules, name), { recursive: true, dereference: true })
  }
  await stageBackend(root, target, desktopTarget())
  await rm(join(root, 'node_modules'))
  const version = require('../package.json').dependencies['@number0/iroh']
  const electron: string = createRequire(new URL('../desktop/package.json', import.meta.url))('electron')
  for (const executable of [process.execPath, electron]) {
    const output = execFileSync(executable, nativeProbeArgs(version), {
      cwd: join(target, 'dist'), env: isolatedEnvironment(root, '', 0), timeout: 15_000, encoding: 'utf8',
    })
    assert.match(output, /^SHADOW_NATIVE_OK\r?$/m)
  }
})
