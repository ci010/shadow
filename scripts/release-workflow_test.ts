import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { parse } from 'yaml'

const yaml = async (path: string) => parse(await readFile(new URL(path, import.meta.url), 'utf8'))

test('one release entry selects desktop/mobile/all, shares preparation and retains native gates', async () => {
  const workflow = await yaml('../.github/workflows/release-check.yml')
  const mobile = await yaml('../.github/workflows/mobile-release.yml')
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.target.options, ['desktop', 'mobile', 'all'])
  assert.equal(workflow.on.workflow_dispatch.inputs.target.default, 'all')
  assert.equal(workflow.on.push, undefined, 'Do not start a second automatic release when a PR push already validates')
  assert.deepEqual(Object.keys(mobile.on), ['workflow_call'], 'Mobile jobs have no competing entrypoint')
  assert.equal(workflow.concurrency['cancel-in-progress'], true)
  const prepare = workflow.jobs.prepare
  assert.equal(prepare.steps.filter((step: { run?: string }) => step.run?.includes('pnpm release:prepare')).length, 1)
  for (const id of ['windows-release', 'portable-release', 'mobile-release']) {
    assert.equal(workflow.jobs[id].needs, 'prepare')
  }
  assert.equal(workflow.jobs['windows-release'].if, "inputs.target != 'mobile'")
  assert.equal(workflow.jobs['portable-release'].if, "inputs.target != 'mobile'")
  assert.equal(workflow.jobs['mobile-release'].if, "inputs.target != 'desktop'")
  for (const id of ['windows-release', 'portable-release']) {
    const steps = workflow.jobs[id].steps
    assert(steps.some((step: { run?: string }) => step.run?.includes('pnpm test:release')))
    assert(steps.some((step: { run?: string }) => step.run?.includes('pnpm desktop:package')))
    assert(steps.some((step: { uses?: string }) => step.uses === './.github/actions/restore-prepared'))
    assert(!steps.some((step: { run?: string }) => step.run?.includes('pnpm typecheck')))
    const nativeBuild = steps.find((step: { uses?: string }) => step.uses === './.github/actions/build-aria2')
    const packageIndex = steps.findIndex((step: { run?: string }) => step.run?.includes('pnpm desktop:package'))
    assert(steps.indexOf(nativeBuild) >= 0 && steps.indexOf(nativeBuild) < packageIndex)
  }
  for (const id of ['android-validation', 'ios-validation', 'android-signed', 'ios-signed']) {
    const job = mobile.jobs[id]
    assert(job.steps.some((step: { uses?: string }) => step.uses === './.github/actions/restore-prepared'))
    assert(job.steps.some((step: { run?: string }) => step.run === 'pnpm mobile:sync'))
    assert(!job.steps.some((step: { run?: string }) => /pnpm (typecheck|mobile:build)/.test(step.run ?? '')))
    if (id.endsWith('-validation')) {
      assert(job.steps.some((step: { run?: string }) => step.run?.includes('pnpm test:mobile')))
    } else {
      assert.equal(job.environment, 'mobile-release')
      assert.match(job.if, /workflow_dispatch/)
      assert.equal(job.needs, id.replace('-signed', '-validation'))
    }
  }
})

test('caches separate native downloads by OS/arch and do not retain signing material or skip verification', async () => {
  const setup = await yaml('../.github/actions/setup-build/action.yml')
  const restore = await yaml('../.github/actions/restore-prepared/action.yml')
  const native = setup.runs.steps.find((step: { uses?: string }) => step.uses === 'actions/cache@v4')
  assert.match(native.with.key, /runner\.os/)
  assert.match(native.with.key, /runner\.arch/)
  assert.match(native.with.key, /pnpm-lock\.yaml/)
  assert.doesNotMatch(native.with.path, /node_modules|signing|DerivedData|dist/)
  const builder = setup.runs.steps.find((step: { with?: { path?: string } }) => step.with?.path?.endsWith('/electron-builder-cache'))
  assert.equal(builder.if, "inputs.packaging == 'true'")
  assert.notEqual(builder.with.key, native.with.key, 'Mobile must not save an incomplete desktop packaging cache')
  assert(restore.runs.steps.some((step: { run?: string }) => step.run?.includes('pnpm release:verify-prepared')))
  const extraction = restore.runs.steps.find((step: { run?: string }) => step.run?.includes('tar -xf'))
  assert.match(extraction.run, /tar -xf - < "\$RUNNER_TEMP\/prepared\/prepared-build\.tar"/,
    'Read the archive through stdin so tar never interprets a Windows drive letter as a remote host')
  const mobile = await yaml('../.github/workflows/mobile-release.yml')
  const signingGradle = mobile.jobs['android-signed'].steps.find((step: { uses?: string }) => step.uses === 'gradle/actions/setup-gradle@v4')
  assert.equal(signingGradle.with['cache-read-only'], true)
  const signingSwift = mobile.jobs['ios-signed'].steps.find((step: { uses?: string }) => step.uses === 'actions/cache/restore@v4')
  assert.equal(signingSwift.with.path, 'mobile/ios/SourcePackages')
})

test('desktop release gates explicitly prepare the pinned official CLI without addon builds', async () => {
  const workflow = await yaml('../.github/workflows/release-check.yml')
  const step = workflow.jobs['windows-release'].steps.find((step: { name?: string }) => step.name === 'Prepare pinned official desktop CLI')
  assert.match(step.run, /node scripts\/download-agent-desktop\.ts win32 x64/)
  assert.match(step.run, /if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/)
  const source = await readFile(new URL('../.github/workflows/release-check.yml', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /fetch\.mjs|build\.mjs|msvc-dev-cmd/)
})

test('daily builds reuse native release gates and skip only previously successful commits', async () => {
  const daily = await yaml('../.github/workflows/daily-build.yml')
  const release = await yaml('../.github/workflows/release-check.yml')
  assert.equal(daily.on.schedule[0].cron, '17 19 * * *')
  assert.equal(daily.permissions.actions, 'read')
  assert.equal(daily.permissions.contents, 'read')
  assert.equal(daily.concurrency['cancel-in-progress'], false)
  assert.match(daily.jobs.changes.if, /github.event.repository.default_branch/)
  assert.equal(daily.jobs.desktop.uses, './.github/workflows/release-check.yml')
  assert.equal(daily.jobs.desktop.if, "needs.changes.outputs.build == 'true'")
  assert.deepEqual(daily.jobs.desktop.with, { target: 'desktop', skip_linux: true, skip_tests: true })
  assert.equal(release.on.workflow_call.inputs.skip_tests.default, false)
  assert.equal(release.on.workflow_dispatch.inputs.skip_tests, undefined)
  for (const id of ['windows-release', 'portable-release']) {
    for (const step of release.jobs[id].steps) {
      if (/pnpm test:|--test\b/.test(step.run ?? '')) {
        assert.match(step.if, /!inputs\.skip_tests/, step.name)
      } else {
        assert.doesNotMatch(step.if ?? '', /skip_tests/, step.name)
      }
    }
  }
  assert.equal(release.on.workflow_call.inputs.skip_linux.default, false)
  const matrix = release.jobs['portable-release'].strategy.matrix.include
  const lists = [...matrix.matchAll(/'(\[.*?\])'/g)].map(match => JSON.parse(match[1]))
  assert.deepEqual(lists[0].map((entry: { arch: string }) => entry.arch), ['arm64', 'x64'])
  assert(lists[0].every((entry: { platform: string }) => entry.platform === 'darwin'))
  assert.equal(lists[1].length, 3, 'Existing release checks retain Linux')
  const script = daily.jobs.changes.steps[0].with.script
  const execute = new (Object.getPrototypeOf(async () => {}).constructor)('github', 'context', 'core', script)
  for (const [runs, expected] of [
    [[], 'true'],
    [[{ head_sha: 'old' }], 'true'],
    [[{ head_sha: 'current' }], 'false'],
  ] as const) {
    let output: string | undefined
    const summary = { addHeading() { return this }, addRaw() { return this }, async write() {} }
    await execute({ rest: { actions: { async listWorkflowRuns(args: Record<string, unknown>) {
      assert.equal(args.status, 'success', 'Failed builds must be retried')
      assert.equal(args.workflow_id, 'daily-build.yml')
      assert.equal(args.branch, 'session')
      return { data: { workflow_runs: runs } }
    } } } }, { repo: { owner: 'example', repo: 'shadow' }, sha: 'current', payload: { repository: { default_branch: 'session' } } }, {
      setOutput(key: string, value: string) { assert.equal(key, 'build'); output = value }, summary,
    })
    assert.equal(output, expected)
  }
})

test('aria2 uses pinned release downloads without build dependencies', async () => {
  const action = await yaml('../.github/actions/build-aria2/action.yml')
  assert.equal(action.runs.steps.length, 1)
  assert.match(action.runs.steps[0].run, /scripts\/download-aria2.ts/)
  assert.doesNotMatch(JSON.stringify(action), /checkout|brew|apt-get|msys2|actions\/cache/)
})
