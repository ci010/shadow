import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, readFileSync } from 'node:fs'
import { withTempWorkspace } from '../testing/workspace.ts'
import { ProjectConventions, type ConventionAuthority } from './conventions.ts'
import { ProjectConventionFile, PROJECT_CONVENTIONS_FILE } from './conventions-file.ts'
import { VirtualFs } from '../vfs/virtual-fs.ts'
import { ReadTool } from '../tools/read.ts'
import { WriteTool } from '../tools/filesystem.ts'
import { SessionTools, Tools } from '../tools/registry.ts'
import type { ExecutionContext } from '../tools/context.ts'

const human = (quote: string): ConventionAuthority => ({
  source: { kind: 'user', sessionId: 'web:owner', physicalId: 'segment', id: 'input', quote }, quote,
})

function makeContext(root: string, overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  const tools = new SessionTools(new Tools(root), root)
  return {
    projectId: 'project-a',
    sessionId: 'web:owner',
    physicalSessionId: 'web_owner-0',
    messageId: 'msg-1',
    channel: 'web',
    chatId: 'owner',
    senderId: 'owner',
    admin: true,
    inputSource: 'user',
    tools,
    signal: new AbortController().signal,
    ...overrides,
  }
}

test('v:project/conventions.md supports Markdown authoring, prompt rendering, and admin-human write guards', async () => {
  await withTempWorkspace(async root => {
    let invalidated = 0
    const conventions = new ProjectConventionFile(root, 'project-a', () => invalidated++)
    const handlers = conventions.handlers()
    const vfs = new VirtualFs()
    vfs.mount('v:project', 'Project', handlers.read, handlers.list, handlers.write)
    const read = new ReadTool(root, vfs)
    const write = new WriteTool(root, false, vfs)
    const owner = makeContext(root)

    assert.equal(conventions.prompt(), null)
    assert.equal(await read.execute({ path: `v:project/${PROJECT_CONVENTIONS_FILE}` }, owner), '')

    // Non-admin, delegated, event, a2a, task/call turns cannot mutate conventions.
    for (const denied of [
      makeContext(root, { admin: false }),
      makeContext(root, { inputSource: 'session' }),
      makeContext(root, { inputSource: 'event' }),
      makeContext(root, { channel: 'a2a' }),
      makeContext(root, { projectId: 'project-b' }),
      makeContext(root, { tools: { executionMode: 'task' } as unknown as SessionTools }),
      makeContext(root, { tools: { executionMode: 'call' } as unknown as SessionTools }),
    ]) {
      await assert.rejects(
        write.execute({ path: `v:project/${PROJECT_CONVENTIONS_FILE}`, content: '- Bad rule\n' }, denied),
      )
    }
    assert.equal(invalidated, 0)

    // Admin human turn writes clean, intent-distilled Markdown (works even with remoteWorkdir set).
    const remoteOwner = makeContext(root, {
      remoteWorkdir: { nodeId: 'child', workdirId: 'dir', executor: {} as never },
    })
    const wrote = await write.execute({
      path: `v:project/${PROJECT_CONVENTIONS_FILE}`,
      content: '- **git-avoid-duplicate-commits**: Keep each change in a single commit; never split identical edits across duplicate commits.\n- **git-sync-windows**: Automatically git sync changes to Windows after committing.\n',
    }, remoteOwner)
    assert.match(wrote, /^OK write/)
    assert.equal(invalidated, 1)

    // Exact match-replace edit works via ordinary write tool.
    const edited = await write.execute({
      path: `v:project/${PROJECT_CONVENTIONS_FILE}`,
      match: 'Automatically git sync changes to Windows after committing.',
      content: 'Automatically git sync all committed changes to Windows.',
    }, owner)
    assert.match(edited, /^OK edit/)
    assert.equal(invalidated, 2)

    // Prompt renders clean Markdown (no JSON lines or revision numbers).
    const prompt = conventions.prompt(false)!
    assert.match(prompt, /^# Current Project conventions\n/)
    assert.match(prompt, /- \*\*git-avoid-duplicate-commits\*\*: Keep each change in a single commit/)
    assert.match(prompt, /- \*\*git-sync-windows\*\*: Automatically git sync all committed changes to Windows\./)
    assert.doesNotMatch(prompt, /\{"id":|"revision":/)

    // Over-budget write is rejected without modifying the file.
    await assert.rejects(
      write.execute({ path: `v:project/${PROJECT_CONVENTIONS_FILE}`, content: 'x'.repeat(16_001) }, owner),
      /budget/,
    )
    assert.match(readFileSync(conventions.filePath, 'utf8'), /git-avoid-duplicate-commits/)
  })
})

test('ProjectConventionFile migrates active rows from legacy conventions.sqlite into clean Markdown once', async () => {
  await withTempWorkspace(async root => {
    const legacy = new ProjectConventions(root, () => [])
    try {
      legacy.query("INSERT INTO project_conventions (id,text) VALUES ('git-sync','Sync commits to Windows')", 'web:owner', human('Sync commits to Windows'))
      legacy.query("INSERT INTO project_conventions (id,text) VALUES ('pkg','Use pnpm')", 'web:owner', human('Use pnpm'))
    } finally { legacy.close() }

    const file = new ProjectConventionFile(root, 'project-a')
    const prompt = file.prompt()!
    assert(existsSync(file.filePath))
    assert.match(prompt, /- \*\*git-sync\*\*: Sync commits to Windows/)
    assert.match(prompt, /- \*\*pkg\*\*: Use pnpm/)
    assert.doesNotMatch(prompt, /\{"id":/)
    assert.equal(
      readFileSync(file.filePath, 'utf8'),
      '- **git-sync**: Sync commits to Windows\n- **pkg**: Use pnpm\n',
    )
  })
})
