import assert from 'node:assert/strict'
import { test } from 'node:test'
import { taskFixture } from '../testing/task-coordinator.ts'

function assertReviewPrompt(prompt: string) {
  assert.match(prompt, /Acceptance criteria:\nCorrect files\n/)
  assert.match(prompt, /address each original criterion separately: mark it passed, failed, or not verified, and give the actual evidence or describe the gap/)
  assert.match(prompt, /Distinguish independently verified evidence from the worker's claims/)
  assert.match(prompt, /Do not return pass if any required criterion failed or was not verified/)
  assert.match(prompt, /Do not add acceptance criteria/)
  assert.match(prompt, /Submission revision 1; artifact: submission-ref\nSubmission/)
}

// Isolate review construction from provider/executor IO. The reviewer must use
// the worker's opaque binding, not a local path or the creator's current folder.
for (const mode of ['parent', 'agent'] as const) test(`${mode} reviewer receives evidence rules; agent inherits worker remote binding`, async () => {
  const { owner, worker, tasks, states, deliveries, events, fact } = taskFixture(mode)
  const workdir = { version: 2 as const, nodeId: 'child-node', workdirId: 'opaque', displayPathSnapshot: 'Z:\\do-not-resolve-on-main' }
  Object.assign(worker, { workspaceRoot: owner, workdir, folderId: 'registered-folder' })
  worker.task = { ...worker.task!, revision: 1, status: 'in_review',
    submissions: [{ artifactRef: 'submission-ref', runId: 'run', revision: 1 }] }
  await tasks.reportCompletion(fact())
  if (mode === 'parent') {
    assert.equal(events.length, 1)
    assert.equal(events[0]!.type, 'subagent-review-requested')
    assert.equal(events[0]!.targetSessionId, owner)
    assertReviewPrompt(events[0]!.content!)
    assert.equal(deliveries.length, 0)
    return
  }
  assert.deepEqual(events, [])
  assert.equal(deliveries.length, 1)
  const { id, input } = deliveries[0]!
  assertReviewPrompt(input.content)
  const built = states[id]!
  assert.equal(built.parent?.id, owner)
  assert.deepEqual(built.workdir, workdir)
  assert.equal(built.folderId, worker.folderId)
  assert.equal(built.workspaceRoot, worker.workspaceRoot)
  assert.equal(built.agentType, 'verify')
  assert.equal(built.parentSessionId, owner)
  assert.equal(id, worker.task?.workflow?.reviewerSessionId)
  assert.match(id, /^virtual:review-/)
})
