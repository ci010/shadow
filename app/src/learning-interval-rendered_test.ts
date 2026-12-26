import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { setAutomationInterval } from './automations.ts'

test('interval client validates whole minutes and sends only the selected interval', async () => {
  const calls: unknown[] = []
  const request = async (url: unknown, init?: RequestInit) => { calls.push([String(url), JSON.parse(String(init?.body))]); return Response.json({ automation: { id: 'learning:encapsulator' } }) }
  for (const value of [0, NaN, 1.5, 35792]) await assert.rejects(setAutomationInterval('https://example.test/', 'learning:encapsulator', value, new AbortController().signal, request as typeof fetch))
  assert.equal(calls.length, 0)
  await setAutomationInterval('https://example.test/projects/a/', 'learning:encapsulator', 2, new AbortController().signal, request as typeof fetch)
  assert.deepEqual(calls, [['https://example.test/projects/a/api/automations/learning%3Aencapsulator', { intervalMs: 120000 }]])
})

test('Learning settings navigation is removed and old URLs redirect to its automation', () => {
  const settings = readFileSync(new URL('./components/ProjectSettings.vue', import.meta.url), 'utf8')
  assert.doesNotMatch(settings, /id: 'learning'|saveLearning|LearningRuntimeStatus|learningEnabled/)
  const router = readFileSync(new URL('./router.ts', import.meta.url), 'utf8')
  assert.match(router, /settings\/learning', redirect:.*workflow: 'schedule:learning:encapsulator'/)
  for (const file of ['AutomationDetail.vue', 'ChatTab.vue']) {
    assert.doesNotMatch(readFileSync(new URL(`./components/${file}`, import.meta.url), 'utf8'), /AutomationConversationProjection/)
  }
})


test('context reflection is toggle-only; retired diary cannot be edited and legacy intervals remain readable', async () => {
  const { fetchAutomations, canToggleAutomation, setAutomationModel, setAutomationEnabled } = await import('./automations.ts')
  const { mergeProjectSettings } = await import('./project-settings.ts')
  const base = 'https://fixture.test/projects/a/', signal = new AbortController().signal
  const reflection = { id: 'learning:reflector', name: 'In-context reflection', session: 'fresh', source: 'learning', schedule: 'Context-driven', enabled: true, editable: true }
  const dreaming = { ...reflection, id: 'learning:encapsulator', name: 'Dreaming', schedule: 'every 2m', intervalMs: 120000 }
  const diary = { ...dreaming, id: 'default:reflection-diary-v1', source: 'cron' }
  const jobs = await fetchAutomations(base, signal, async () => Response.json({ automations: [reflection, dreaming, diary] }))
  assert.deepEqual(jobs, [reflection, dreaming])
  assert.ok(canToggleAutomation(jobs[0]!))
  assert.ok(!canToggleAutomation({ ...jobs[0]!, intervalMs: 60000 }))
  assert.ok(!canToggleAutomation({ ...jobs[0]!, workflow: { id: 'schedule:learning:reflector', pending: 0, blocked: 0 } }))
  const unexpected = async () => assert.fail('unexpected request')
  for (const id of [reflection.id, diary.id]) {
    await assert.rejects(setAutomationInterval(base, id, 2, signal, unexpected), /invalid workflow data/)
    await assert.rejects(setAutomationModel(base, id, null, signal, unexpected), /invalid workflow data/)
  }
  await assert.rejects(setAutomationEnabled(base, diary.id, true, signal, unexpected), /invalid workflow data/)
  const config = { agent: { model: 'fixture', temperature: .5, workspace: '/fixture' }, learning: { reflectIntervalMs: 60000 } }
  assert.throws(() => mergeProjectSettings(config, 'learning', { reflectIntervalMs: 120000 }))
  assert.equal(mergeProjectSettings(config, 'learning', { encapsulateIntervalMs: 120000 }).learning?.reflectIntervalMs, 60000)
})
