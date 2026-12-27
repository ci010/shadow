import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SkillsManager } from './loader.ts'
import { withTempWorkspace } from '../testing/workspace.ts'

test('the audio.cpp integration is discoverable on demand with setup instructions', async () => {
  await withTempWorkspace(async workspace => {
    const skills = new SkillsManager(workspace)
    try {
      await skills.load()
      const skill = skills.getSkill('audio-cpp')
      assert.ok(skill)
      assert.match(skill.meta.description, /ASR\/TTS/)
      assert.doesNotMatch(skills.getMetadataSummary(), /<skill name="audio-cpp">/)
      const body = skills.getSkillBody('audio-cpp')
      assert.ok(body)
      assert.doesNotMatch(body, /\b(?:audio_cpp|diffusion_cpp|invoke_tool)\b/)
      for (const detail of ['v:cpp-installations/audio-cpp', '--text-out', '--source modelscope', 'AUDIOCPP_CLI_PATH', 'observedSha256']) {
        assert.ok(body.includes(detail), `Missing setup guidance: ${detail}`)
      }
    } finally {
      await skills.stopWatching()
    }
  })
})

test('composer setup is discoverable without source docs', async () => {
  await withTempWorkspace(async workspace => {
    const skills = new SkillsManager(workspace)
    try {
      await skills.load()
      const body = skills.getSkillBody('audio-input')
      assert.ok(body)
      for (const detail of ['continuous dictation', 'Mouse 4/5', 'configure-remote', '/v1/audio/transcriptions', 'backend/dist/src/index.js', 'rollback']) assert.ok(body.includes(detail), detail)
      assert.doesNotMatch(body, /docs\/audio-setup/)
    } finally { await skills.stopWatching() }
  })
})
