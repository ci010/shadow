import assert from 'node:assert/strict'
import { test } from 'node:test'
import { withTempWorkspace } from '../testing/workspace.ts'
import { SkillsManager } from './loader.ts'
import { getBuiltinSkills } from './builtins.ts'
import { instructionSkills } from '../bots/instruction-skills.ts'

test('ordinary catalog and closed Service discovery share builtin Skill descriptions and resources', async () => {
  const builtins = await getBuiltinSkills()
  await withTempWorkspace(async workspace => {
    const skills = new SkillsManager(workspace)
    try {
      await skills.load()
      for (const name of ['bot-sdk', 'discord-api', 'qq-api']) {
        const skill = builtins.get(name)!
        assert(skill)
        assert.match(skill.meta.description, /^Read when/)
        assert.equal(skill.meta.tools, undefined)
        assert.equal(skill.meta.toolsError, undefined)
        assert.equal(skills.availableSkills().find(item => item.meta.name === name)?.meta.description, skill.meta.description)
        assert.ok(skills.getSkillBody(name))
      }
      for (const platform of ['qq', 'discord']) {
        const bundle = instructionSkills(platform)
        for (const name of ['bot-sdk', `${platform}-api`]) {
          assert(bundle.hint.includes(builtins.get(name)!.meta.description))
          assert(bundle.hint.includes(`v:skills/${name}`))
          assert(bundle.documents.get(`v:skills/${name}`)?.includes(builtins.get(name)!.body))
        }
        assert.equal(bundle.documents.has(`v:skills/${platform === 'qq' ? 'discord' : 'qq'}-api`), false)
        const resource = 'resources/github-app/github-app.ts.txt'
        assert.equal(bundle.documents.get(`v:skills/bot-sdk/${resource}`), await skills.getSkillResource('bot-sdk', resource))
        assert.match(bundle.documents.get(`v:skills/bot-sdk/${resource}`)!, /ctx.crypto.sign/)
      }
    } finally { await skills.stopWatching() }
  })
})
