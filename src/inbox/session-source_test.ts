import assert from 'node:assert/strict'
import { link, mkdir, symlink, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { buildMediaParts, buildTextInputMessage } from '../agent/message-builder.ts'
import { Bus } from '../bus/bus.ts'
import { SessionManager, type SessionManagerDeps } from '../sessions/session-manager.ts'
import { JsonlSessionStore } from '../sessions/session-store-jsonl.ts'
import { SqliteSessionStore } from '../sessions/session-store-sqlite.ts'
import type { SessionStore } from '../sessions/session-store.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { newPhysicalSessionId, sessionWorkspacePath } from '../utils/paths.ts'
import { createSessionSource } from './session-source.ts'

const id = 'web:chat-test'
const text = (text: string) => ({ type: 'text' as const, text })
function human(content: string) {
  const message = buildTextInputMessage({ kind: 'message', id: 'input', timestamp: new Date().toISOString(),
    source: { kind: 'user', sender: { channel: 'web', messageId: 'msg', senderId: 'web-user', chatId: 'chat-test', clientDeviceName: 'private' } },
    policy: 'interactive', content })
  const first = message.content[0]
  if (first.type === 'text') first.text = first.text.replace(/ \/>$/, ' web-request-id="12345678-abcd-4321-9876-123456789abc" />')
  return { ...message }
}

for (const Store of [JsonlSessionStore, SqliteSessionStore]) {
  test(`${Store.name}: project only Web exchanges across physical segments and revalidate explicit attachments`, async () => {
    await withTempWorkspace(async workspace => {
      const store: SessionStore = new Store(join(workspace, 'sessions'))
      await store.init()
      const bus = new Bus()
      let unavailable = false
      const sessions = new SessionManager({ workspace, store, bus, projectId: 'p',
        assertSessionFolder: () => { if (unavailable) throw new Error('Folder unavailable') },
        agentTypes: { resolve: () => ({ name: 'general' }) },
        workdirLookup: (ref: { nodeId: string; workdirId: string }) => ({ node: 'online', workdir: ref.nodeId === 'layerfs'
          ? { online: true, backend: 'layerfs', workspace: ref.workdirId } : { online: true, path: workspace } }),
      } as unknown as SessionManagerDeps)
      try {
        const root = sessionWorkspacePath(workspace, id)
        const dir = join(root, 'uploads')
        await mkdir(join(dir, 'archived'), { recursive: true })
        const file = join(dir, 'web_12345678-abcd-4321-9876-123456789abc_report.txt')
        const outside = join(workspace, 'private.txt')
        await writeFile(file, 'report')
        await writeFile(outside, 'private')
        await writeFile(join(dir, 'unsent.txt'), 'private')
        await writeFile(join(dir, 'archived', '0123456789ab-public.csv'), 'data')
        await link(outside, join(dir, 'linked.txt'))
        if (process.platform !== 'win32') await symlink(outside, join(dir, 'symbolic.txt'))
        const state = { sessionId: id, topic: 'Demo', projectId: 'p', segmentIndex: 1, physicalIdVersion: 2 as const, mode: 'session' as const }
        await store.saveState(id, state)
        const first = human('hello')
        const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
        const large = join(dir, 'large.bin')
        await writeFile(large, '')
        await truncate(large, 16 * 1024 * 1024 + 1)
        first.content.push(...await buildMediaParts([file, outside, large, `data:image/png;base64,${png}`], workspace, root))
        const responseContext = { version: 1, turnId: 'turn', responseId: 'turn:1', source: { kind: 'user' }, userInvolved: true }
        const progress = { role: 'assistant', content: 'working', responseContext, reasoning_text: 'private',
          tool_calls: [{ id: '2', type: 'function', function: { name: 'read', arguments: '{"path":"private"}' } }] }
        const rejected = { role: 'assistant', content: 'private\nMEDIA:uploads/unsent.txt', responseContext }
        await store.createSessionLog(newPhysicalSessionId(id, 0), [
          { role: 'system', content: 'private' }, { role: 'user', content: 'private' },
          { role: 'user', content: [text('<sender id="s" name="agent" source="session" />'), text('private')] },
          { role: 'assistant', content: 'private' }, first,
          { role: 'user', name: 'runtime-context', content: [text('<event type="runtime-context-work" />'), text('private')] },
          { role: 'assistant', content: 'private', tool_calls: [{ id: '1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: '1', content: 'private' },
          progress, { role: 'tool', tool_call_id: '2', content: 'private' },
          rejected, { role: 'user', name: '__work_realignment__', content: 'private' },
          rejected, { role: 'user', name: '__session_follow_up__', content: 'private' },
          { role: 'assistant', content: '<think>private\nMEDIA:uploads/unsent.txt\n</think>world', reasoning_content: 'private', reasoning_text: 'private' },
        ])
        const last = newPhysicalSessionId(id, 1)
        await store.createSessionLog(last, [
          { summary_context: 'private' }, human('next [file: uploads/unsent.txt]'),
          { role: 'assistant', content: `ok ${outside}\nMEDIA:uploads/archived/0123456789ab-public.csv\nMEDIA:${outside}\nMEDIA:uploads/../private.txt\nMEDIA:uploads/linked.txt\nMEDIA:uploads/symbolic.txt` },
        ])
        await sessions.start()
        const source = createSessionSource(sessions)
        assert.equal(source.title(id), 'Demo')
        assert.equal(source.title('web:missing'), undefined)
        assert.equal(source.title('discord:test'), undefined)
        const view = await source.read(id)
        assert.deepEqual(view.messages, [
          { role: 'user', text: 'hello' }, { role: 'assistant', text: 'working' }, { role: 'assistant', text: 'world' },
          { role: 'user', text: 'next [attachment]' }, { role: 'assistant', text: 'ok [path]' },
        ])
        assert.doesNotMatch(JSON.stringify(view), /private|uploads|web-request|sender|reasoning/)
        assert.equal(view.attachments.length, 3)
        const [report, image, archived] = view.attachments
        assert.equal(report.name, 'report.txt')
        assert.equal(image.mime, 'image/png')
        assert.equal(archived.name, 'public.csv')
        assert.match(report.key, /^[a-f0-9]{64}$/)
        assert.deepEqual(await source.attachment(id, image.key), Buffer.from(png, 'base64'))
        assert.deepEqual(await source.attachment(id, archived.key), Buffer.from('data'))
        assert.deepEqual(await source.attachment(id, report.key), Buffer.from('report'))
        assert.equal(await source.attachment(id, outside), undefined)
        assert.equal(await source.attachment(id, '0'.repeat(64)), undefined)
        await writeFile(file, 'changed')
        assert.equal(await source.attachment(id, report.key), undefined)
        const prose = '  1/2 src/foo </tag> v:shadows/self/sessions/abc https://example.com/a/b shadow:host/sessions/id'
        const injected = '\n\n<workflow-reference-context>\nHost-resolved identity snapshot at message admission.\n["private"]\n</workflow-reference-context>'
        await store.appendRawEvents(last, [human(prose + injected),
          { role: 'assistant', content: `${prose}\nC:\\Users\\private /home/private file:///tmp/private` }])
        assert.deepEqual((await source.read(id)).messages.slice(-2), [
          { role: 'user', text: prose }, { role: 'assistant', text: `${prose}\n[path] [path] [path]` },
        ])
        await truncate(large, 16 * 1024 * 1024)
        assert.ok((await source.read(id)).attachments.some(item => item.name === 'large.bin'))
        await sessions.setSessionExposure(id, true)
        unavailable = true
        assert.equal(source.title(id), 'Conversation')
        await assert.rejects(source.read(id), /Folder unavailable/)
        await sessions.setSessionExposure(id, false)
        assert.deepEqual(sessions.publishedSessions(), [])
        assert.equal(source.title(id), undefined)
        unavailable = false
        const live = sessions.getSessionState(id)!
        await truncate(large, 16 * 1024 * 1024 + 1)
        const [currentReport] = (await source.read(id)).attachments
        for (const [nodeId, workdirId] of [['child', 'remote'], ['layerfs', 'layerfs:branch']]) {
          live.workdir = { version: 2, nodeId, workdirId, displayPathSnapshot: root }
          assert.deepEqual((await source.read(id)).attachments, [currentReport, image])
          assert.deepEqual(await source.attachment(id, currentReport.key), Buffer.from('changed'))
          assert.equal(await source.attachment(id, archived.key), undefined)
        }
        live.workspaceRoot = 'web:someone-else'
        assert.deepEqual((await source.read(id)).attachments, [image])
        live.projectId = 'other'
        assert.equal(source.title(id), undefined)
        await assert.rejects(source.read(id))
        assert.equal(await source.attachment(id, image.key), undefined)
      } finally { await sessions.stop(); bus.stopAll(); store.close?.() }
    })
  })
}
