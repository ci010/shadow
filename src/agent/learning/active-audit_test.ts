import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { projectStoragePath } from '../../utils/data-paths.ts'
import { physicalSessionId } from '../../sessions/session-identity.ts'
import type { SessionState } from '../../sessions/session-store.ts'
import { SkillEditStore } from '../../skills/edit-store.ts'
import { SkillsManager } from '../../skills/loader.ts'
import { withTempWorkspace } from '../../testing/workspace.ts'
import type { ExecutionContext } from '../../tools/context.ts'
import { LogTool } from '../../tools/log.ts'
import { SessionTools, Tools } from '../../tools/registry.ts'
import { SkillEditing } from '../../tools/skill-edit.ts'
import { createMemoryHandler, createSkillsHandler } from '../../vfs/mounts.ts'
import { ActiveAudit, type ActiveChange, activeRevision } from './active-audit.ts'

function fixture(home: string, sessionId = 'web:writer') {
  const state: SessionState = { sessionId, segmentIndex: 0, projectId: 'p' }
  const ctx: ExecutionContext = { sessionId, physicalSessionId: physicalSessionId(state), projectId: 'p', cwd: home,
    channel: 'web', senderId: 'owner', messageId: 'turn', chatId: sessionId, inputSource: 'user', admin: true,
    tools: new SessionTools(new Tools(home), home), signal: new AbortController().signal }
  const changes: ActiveChange[] = []
  const onChange = (change: ActiveChange, context: ExecutionContext) => {
    if (context === ctx) changes.push(change)
    throw new Error('Observer unavailable')
  }
  return { state, ctx, changes, onChange }
}

test('wiki revisions follow successful exact edits; private bodies and credentials stay out', () => withTempWorkspace(async home => {
  const { ctx, changes, onChange } = fixture(home)
  let recalled: string | undefined
  const memory = createMemoryHandler(home, 'p', (_, __, body) => { recalled = body }, onChange)
  const path = 'decisions/format.md'
  const write = (content: string, match?: string) => memory.write(path, { content, match }, ctx)
  await write('original')
  await write('revised', 'original')
  await memory.read(path, ctx)
  assert.equal(recalled, 'revised')
  assert.equal(changes[0].previousRevision, 'missing')
  assert.equal(changes[1].previousRevision, activeRevision('original'))
  assert.equal(changes[1].revision, activeRevision('revised'))
  assert.match(changes[1].diff!, /-original\n/)
  await assert.rejects(async () => write('no', 'missing'))
  await assert.rejects(async () => memory.write(path, { content: 'no' }, { ...ctx, projectId: 'q' }))
  await write('token=example')
  await memory.write('identities/person.md', { content: 'private profile', profileBasis:'identity-fact' }, ctx)
  assert.equal(changes.length, 4)
  assert.doesNotMatch(JSON.stringify(changes), /private profile|example/)
}))

test('skill saves track package revisions and recalled prose, never package scripts or metadata', () => withTempWorkspace(async home => {
  const { ctx, onChange, changes } = fixture(home)
  const skills = new SkillsManager(home)
  const editing = new SkillEditing({ projectId: 'p', store: new SkillEditStore(home, skills), skills, canEdit: () => true, onChange })
  const name = 'learned'
  await editing.save({ name, files: { 'SKILL.md': '---\nname: learned\nlearnedAt: 2026-01-01\n---\nFirst', 'data.js': 'const hidden = 1' } }, ctx)
  await editing.save({ name, files: { 'data.js': 'const hidden = 2' } }, ctx)
  await assert.rejects(editing.save({ name, files: { 'SKILL.md': null } }, ctx))
  assert.equal(changes.length, 2)
  assert.equal(changes[0].bodyRevision, activeRevision('First'))
  assert.equal(changes[1].bodyRevision, changes[0].bodyRevision)
  assert.equal(changes[1].previousRevision, changes[0].revision)
  assert.notEqual(changes[0].revision, changes[1].revision)
  assert.match(changes[0].diff!, /First/)
  assert.equal(changes[1].diff, undefined)
  assert.doesNotMatch(JSON.stringify(changes), /hidden|learnedAt/)
  let recalled: string | undefined
  await createSkillsHandler(skills, undefined, undefined, undefined, {
    render: () => '', record: (_: string, __?: ExecutionContext, body?: string) => { recalled = body },
  }).read(name, ctx)
  assert.equal(recalled, 'First')
}))

test('log only reports appended event IDs under actual caller context', () => withTempWorkspace(async home => {
  const { ctx, changes, onChange } = fixture(home)
  const tool = new LogTool(home, undefined, onChange)
  const args = { who: 'someone', what: 'sensitive text', session: 'web:forged' }
  await assert.rejects(tool.execute({ ...args, summary: '' }, ctx))
  await new LogTool(home, () => 'managed', onChange).execute(args, ctx)
  await tool.execute(args, ctx)
  assert.equal(changes.length, 1)
  const event = JSON.parse(await readFile(join(home, changes[0].path), 'utf8'))
  assert.equal(changes[0].eventId, event.id)
  assert.equal(changes[0].revision, event.id)
  assert.doesNotMatch(JSON.stringify(changes), /someone|sensitive|forged/)
}))

test('private audit checks scope and physical lineage, bounds history and erases per session across restarts', () => withTempWorkspace(async home => {
  const a = fixture(home), b = fixture(home, 'web:b')
  let store = new ActiveAudit(home, 'p')
  try {
    const change = { path: 'memory/topics/item.md', revision: activeRevision('item'), previousRevision: 'missing', diff: '+item' }
    const allow = (id: string) => id === a.ctx.sessionId ? a.state : b.state
    store.record(change, { ...a.ctx, projectId: 'q' }, a.state)
    store.record(change, { ...a.ctx, inputSource: 'event' }, a.state)
    store.record(change, a.ctx, b.state)
    store.record(change, a.ctx, { ...a.state, segmentIndex: 1 })
    store.record({ ...change, path: 'memory/../outside.md' }, a.ctx, a.state)
    store.record({ ...change, path: 'skills/a/run.ts' }, a.ctx, a.state)
    assert.deepEqual(store.audit(allow), [])
    for (let i = 0; i < 1024; i++) store.record(change, a.ctx, a.state)
    store.record({ ...change, path: 'memory/identities/person.md' }, b.ctx, b.state)
    const rows = store.audit(allow)
    assert.equal(rows.length, 1024)
    assert.equal(store.evicted, 1)
    assert.equal(rows[0].diff, undefined)
    assert.equal(store.storageFailures, 0)
    store.close()
    assert.throws(() => new ActiveAudit(home, 'q'), /Foreign/)
    store = new ActiveAudit(home, 'p')
    assert.deepEqual(store.audit(() => undefined), [])
    assert.deepEqual(store.audit(id => ({ ...allow(id), folderId: 'moved' })), [])
    assert.deepEqual(store.audit(allow), rows)
    store.forget(a.ctx.sessionId)
    store.close()
    store = new ActiveAudit(home, 'p')
    assert.deepEqual(store.audit(allow), [rows[0]])
    assert.equal(store.storageFailures, 0)
  } finally { store.close() }
}))

test('failed audit insert is counted and cannot turn a committed write into a retry', () => withTempWorkspace(async home => {
  const { ctx, state } = fixture(home)
  const store = new ActiveAudit(home, 'p')
  const db = new DatabaseSync(projectStoragePath(home, '.learning', 'active-v1.sqlite'))
  try {
    db.exec(`CREATE TRIGGER fail BEFORE INSERT ON changes BEGIN SELECT RAISE(ABORT, 'unavailable'); END`)
    const memory = createMemoryHandler(home, 'p', undefined, (change, context) => store.record(change, context, state))
    assert.match(await memory.write('topics/sample.md', { content: 'saved' }, ctx), /^OK write/)
    assert.equal(await memory.read('topics/sample.md', ctx), 'saved')
    assert.deepEqual(store.audit(() => state), [])
    assert.equal(store.storageFailures, 1)
  } finally { db.close(); store.close() }
}))
