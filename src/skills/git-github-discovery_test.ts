import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { SkillsManager } from './loader.ts'
import { workspaceProvider } from '../agent/context/workspace.ts'
import type { SessionPromptContext } from '../agent/context/builder.ts'
import { renderToolSetInstructions } from '../tools/toolset.ts'
import { VirtualFs } from '../vfs/virtual-fs.ts'

test('Git/GitHub CLI skill is bundled and discoverable without installing CLIs', async () => {
  await withTempWorkspace(async workspace => {
    const skills = new SkillsManager(workspace)
    try {
      await skills.load()
      const skill = skills.getSkillBody('git-github')
      assert.ok(skill)
      for (const detail of ['**safegit**', 'child-only PATH alias', 'SHADOW_SAFEGIT_PATH',
        'Never automatically fall back to raw Git', 'Other Git commands use ordinary Git', 'safegit coverage alone does not require', 'Prefer **gh**', 'v:skills/download']) {
        assert.ok(skill.includes(detail), detail)
      }
      assert.doesNotMatch(skill, /v:tools\/safegit|invoke_tool/)
      assert.ok(skills.getSkill('git-github'))
      assert.doesNotMatch(skills.getMetadataSummary(), /<skill name="git-github">/)
    } finally { await skills.stopWatching() }
  })
})

test('Git fallback is human-scoped and consistent in skill and runtime roles', async () => {
  for (const file of ['./builtin/git-github/SKILL.md', './builtin/git-github/references/safegit.md']) {
    const text = await readFile(new URL(file, import.meta.url), 'utf8')
    for (const boundary of ['side effects', 'human authorization', 'specified repository and operation', 'higher-priority', 'force/reset/clean']) {
      assert(text.includes(boundary), `${file}: ${boundary}`)
    }
    assert.doesNotMatch(text, /never raw `git commit`|never request a raw Git bypass|do not fall back to raw Git|v:tools\/safegit/)
  }
  const ctx: SessionPromptContext = {
    channel: 'web', sessionId: 'web:test', chatId: 'test', behavior: {},
    agent: { name: 'general', description: '', prompt: '', source: 'builtin', defaultMode: 'session', soul: false },
  }
  const workspace = await workspaceProvider('.', new VirtualFs()).getPromptSection(ctx)
  const shell = renderToolSetInstructions({ ...ctx, promptVersion: 'v2', agent: { ...ctx.agent, toolsets: ['shell'] } })
  for (const prompt of [workspace, shell.find(section => section.id === 'shell')?.content]) {
    assert.ok(prompt)
    assert.match(prompt, /v:skills\/git-github/)
    assert.match(prompt, /stricttools\/safegit via exec[^.]*commits and pushes/)
    assert.match(prompt, /Other Git commands use ordinary Git/)
    assert.match(prompt, /safegit coverage alone does not require extra approval/)
    assert.match(prompt, /destructive-operation and publication permissions still apply/)
    assert.doesNotMatch(prompt, /Before Git mutations|Never automatically fall back to raw Git/)
  }
  const runtime = await readFile(new URL('../runtime/main/project-runtime.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(runtime, /SafegitTool|registerBuiltin\('safegit'/)
})
