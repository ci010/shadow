import assert from 'node:assert/strict'
import test from 'node:test'
import { createDesktopUpdates, findDesktopUpdate } from './desktop-updates.js'

function release(version: string, suffix = 'win-x64.exe') {
  return { tag_name: `v${version}`, draft: false, prerelease: false,
    assets: [{ name: `Shadow-${version}-${suffix}`, state: 'uploaded', browser_download_url: 'file:///bad' }] }
}

const page = 'https://github.com/ci010/shadow/releases'
test('only offer the highest matching uploaded stable desktop version', () => {
  const data = [release('1.9.0'), release('1.10.0'), release('2.0.0', 'mac-arm64.zip'),
    { ...release('3.0.0'), draft: true }, { ...release('4.0.0'), prerelease: true },
    release('5.0.0-beta'), release('6.0.0/../../bad'), release('1.8.0'), { ...release('7.0.0'), assets: [] }]
  assert.equal(findDesktopUpdate(data, '1.8.0', 'win32', 'x64')?.version, '1.10.0')
  assert.equal(findDesktopUpdate(data, '1.10.0', 'win32', 'x64'), undefined)
  assert.equal(findDesktopUpdate(data, '1.0.0', 'darwin', 'x64'), undefined)
  assert.equal(findDesktopUpdate(data, '1.0.0', 'darwin', 'arm64')?.version, '2.0.0')
  assert.equal(findDesktopUpdate([release('2.0.0', 'linux-x64.tar.gz')], '1.0.0', 'linux', 'x64')?.version, '2.0.0')
})

function fixture(choice: number, status = 200, visible = true) {
  const prompts: string[] = [], opened: string[] = []
  const updates = createDesktopUpdates({
    current: '1.0.0', platform: 'win32', arch: 'x64', visible: () => visible,
    fetch: async () => Response.json([release('1.1.0')], { status }),
    prompt: async options => { prompts.push(options.message); return choice },
    open: async url => { opened.push(url) },
  })
  return { updates, prompts, opened }
}

test('single prompt; user choice alone opens a fixed GitHub destination', async () => {
  for (const choice of [0, 1, 2]) {
    const { updates, prompts, opened } = fixture(choice)
    await Promise.all([updates.check(), updates.check(true)])
    assert.equal(prompts.length, 1)
    assert.deepEqual(opened, choice === 0 ? [`${page}/download/v1.1.0/Shadow-1.1.0-win-x64.exe`]
      : choice === 1 ? [`${page}/tag/v1.1.0`] : [])
  }
})

test('automatic checks stay quiet on rate limit, hidden window and shutdown', async () => {
  const failed = fixture(0, 403), hidden = fixture(0, 200, false), stopped = fixture(0)
  const pending = stopped.updates.check()
  stopped.updates.dispose()
  await Promise.all([pending, failed.updates.check(), hidden.updates.check()])
  assert.deepEqual([...stopped.prompts, ...failed.prompts, ...hidden.prompts], [])
  await failed.updates.check(true)
  assert.deepEqual(failed.prompts, ['无法检查更新'])
})
