import assert from 'node:assert/strict'
import test from 'node:test'
import { SkillsManager } from './loader.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { createSkillsHandler } from '../vfs/mounts.ts'
import type { ExecutionContext } from '../tools/context.ts'

test('LayerFS 2.x skills expose @layerfs/node path, v4 bindings, and accurate 2.x tool contracts', async () => {
  await withTempWorkspace(async (home) => {
    const skills = new SkillsManager(home)
    try {
      await skills.load()
      const declarations: unknown[] = []
      const handlers = createSkillsHandler(skills, async (skill) => {
        declarations.push(skill.meta.tools ?? {})
        return []
      })
      const context = { signal: new AbortController().signal } as ExecutionContext
      const setup = String(await handlers.read('layerfs/setup.md', context))
      const script = String(await handlers.read('layerfs/sdk-init.mjs', context))
      const bodies: Record<string, string> = {}
      for (const name of ['layerfs', 'layerfs-worker', 'layerfs-manager', 'layerfs-setup']) {
        bodies[name] = String(await handlers.read(name, context))
      }

      assert.deepEqual(declarations, [{}, {}, {}, {}])
      for (const body of [setup, script, ...Object.values(bodies)]) {
        assert.doesNotMatch(body, /Resource not found|Skill not found|layerfs_fs_diff_files|runtime\.project\.start_init/)
      }

      assert.match(bodies.layerfs, /v:tools\/layerfs_resource_list/)
      assert.match(bodies.layerfs, /layerfs_commit_diff/)
      assert.match(bodies.layerfs, /layerfs_project_init/)
      assert.match(bodies.layerfs, /layerfs_branch_merge/)
      assert.match(bodies.layerfs, /layerfs_branch_publish/)
      assert.match(bodies.layerfs, /layerfs_project_export/)

      assert.match(bodies['layerfs-worker'], /ordinary `read`, `write`,\s+`search`, `exec`/)
      assert.match(bodies['layerfs-worker'], /replace_all: true/)
      assert.match(bodies['layerfs-worker'], /regex `file\.grep`/)
      assert.match(bodies['layerfs-worker'], /even on\s+nonzero exit/)
      assert.match(bodies['layerfs-worker'], /layerfs_fs_apply/)
      assert.match(bodies['layerfs-worker'], /workspace\.cancel/)

      assert.match(bodies['layerfs-manager'], /v:layerfs\/overview/)
      assert.match(bodies['layerfs-manager'], /source:"EXACT_RESOURCE_ID"/)
      assert.match(bodies['layerfs-manager'], /layerfs_v1_unsupported/)
      assert.match(bodies['layerfs-manager'], /layerfs_branch_merge/)
      assert.match(bodies['layerfs-manager'], /layerfs_branch_publish/)
      assert.match(bodies['layerfs-manager'], /Publish updates LayerFS `main` only/)

      for (const term of [
        'layerfs_project_init',
        'layerfs_runtime_context',
        'layerfs_resource_register',
        'allowRootWorker',
        'allowDownloads',
        'ELECTRON_RUN_AS_NODE',
        'linux_bundle.py',
        'macos-host',
        'layerfs-service-v2',
      ]) {
        assert.ok(setup.includes(term), `setup.md missing ${term}`)
      }

      assert.match(script, /client\.project\.init/)
      assert.doesNotMatch(script, /child_process|Dockerfile|git clone|LayerFSRuntime\.open/)
    } finally {
      await skills.stopWatching()
    }
  })
})
