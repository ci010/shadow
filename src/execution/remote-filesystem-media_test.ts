import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { folderFixture } from '../folders/test-fixtures.ts'
import { ReadTool } from '../tools/read.ts'
import { SessionTools, Tools } from '../tools/registry.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { CapabilityFilesystem } from './capability-filesystem.ts'
import { MAX_MEDIA_REPLY_BYTES } from './filesystem/media-wire.ts'
import { LocalExecutor, type LocalJobOperationHandler } from './local-executor.ts'
import { ProcessManager } from './processes/manager.ts'
import { executeRemoteFilesystemMedia as media, executeRemoteFilesystemText, type RemoteFilesystemTarget } from './remote-filesystem-client.ts'
import { fixtureDirectoryAdmission, fixtureProjectExecutor } from './test-fixtures.ts'

function child(rootPath: string, handler?: LocalJobOperationHandler): RemoteFilesystemTarget {
  const bindings = [{ workdirId: 'granted', rootPath }]
  const local = new LocalExecutor(new ProcessManager(), 'child', [handler ?? new CapabilityFilesystem(bindings)],
    fixtureDirectoryAdmission('child', bindings))
  return { executor: fixtureProjectExecutor('default', local), nodeId: 'child', workdirId: 'granted',
    sessionId: 'test', turnId: 'turn', signal: new AbortController().signal }
}

const metadata = { kind: 'metadata' } as const

test('media uses granted physical roots, rejects mixed/malformed reads, aborts without fallback', async t => {
  const { folders, workspace } = await folderFixture(t)
  const target = child(folders)
  await writeFile(join(workspace, 'clip.mp4'), 'outside')
  await symlink(workspace, join(folders, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(media(target, 'escape/clip.mp4', metadata), { code: 'path-denied' })
  await assert.rejects(media(target, '../main/clip.mp4', metadata), { code: 'path-denied' })
  await assert.rejects(media(target, '.', metadata), { code: 'file-type-denied' })
  await assert.rejects(media(target, 'clip.mp4', metadata), { code: 'file-not-found' })
  await assert.rejects(media({ ...target, workdirId: 'other' }, '.', metadata))
  await assert.rejects(media({ ...target, signal: AbortSignal.abort() }, '.', metadata), { name: 'AbortError' })
  const args = { path: '.', kind: 'media', request: metadata }
  const read = { kind: 'read', start_seconds: 0, end_seconds: 1, modalities: ['frames'] }
  for (const invalid of [
    { ...args, query: 'x' }, { ...args, search: {} }, { ...args, kind: 'image' }, { ...args, request: {} },
    { ...args, request: { ...metadata, path: 'other' } }, { ...args, request: { ...read, end_seconds: 0 } },
    { ...args, request: { ...read, frames: { fps: 1, size: { width: 4097, height: 1 } } } },
    { ...args, request: { ...read, frames: { fps: 31 } } },
    { ...args, request: { ...read, frames: { fps: 0.009 } } },
    { ...args, request: { ...read, start_seconds: 86401, end_seconds: 86402 } },
    { ...args, request: { ...read, end_seconds: 121, modalities: ['audio'] } },
    { ...args, request: { ...read, end_seconds: 5, frames: { fps: 30 } } },
  ]) await assert.rejects(executeRemoteFilesystemText(target, 'filesystem.read', invalid), { code: 'invalid-filesystem-args' })
})

test('media client rejects mismatched, malformed and oversized Child replies and propagates cancellation', async t => {
  const { folders } = await folderFixture(t)
  const fake = (execute: LocalJobOperationHandler['execute']) => child(folders, { handles: op => op === 'filesystem.read', execute })
  for (const output of ['not JSON', '{"kind":"metadata"}', '{"kind":"audio","audio_url":"https://example.invalid"}',
    '{"kind":"audio","audio_url":"data:audio/wav;base64,YQ=="}']) {
    await assert.rejects(media(fake(async () => output), 'test.wav', { kind: 'audio' }), { code: 'invalid-media' })
  }
  await assert.rejects(media(fake(async () => 'a'.repeat(MAX_MEDIA_REPLY_BYTES + 1)), 'test.wav', { kind: 'audio' }), { code: 'result-too-large' })
  const controller = new AbortController()
  let childAborted = false
  const target = fake(async (_, signal) => {
    signal.addEventListener('abort', () => { childAborted = true }, { once: true })
    controller.abort()
    signal.throwIfAborted()
    return 'unexpected'
  })
  await assert.rejects(media({ ...target, signal: controller.signal }, 'clip.mp4', metadata), { name: 'AbortError' })
  assert.equal(childAborted, true)
})

test('granted Child decodes metadata, frames and multi-chunk WAV with filesystem.read', async t => {
  for (const binary of ['ffmpeg', 'ffprobe']) {
    const result = spawnSync(binary, ['-v', 'error', '-protocols'], { encoding: 'utf8' })
    if (result.status !== 0 || !/^\s+fd$/m.test(result.stdout.split('Output:')[0])) return t.skip('requires FFmpeg fd input')
  }
  const { folders } = await folderFixture(t)
  const fixture = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:r=2:d=1',
    '-f', 'lavfi', '-i', 'sine=duration=8', '-t', '1', '-c:v', 'mpeg4', '-c:a', 'aac', join(folders, 'clip.mp4'), join(folders, 'tone.wav')])
  assert.equal(fixture.status, 0, fixture.stderr.toString())
  const target = child(folders)
  const info = await media(target, 'clip.mp4', metadata)
  assert.ok(info.kind === 'metadata' && info.width === 64 && info.has_audio)
  const clip = await media(target, 'clip.mp4', { kind: 'read', start_seconds: 0, end_seconds: 1,
    modalities: ['frames', 'audio'], frames: { fps: 2 } })
  assert.ok(clip.kind === 'read' && clip.frames?.length === 2 && clip.audio)
  // A later turn resolves the workspace again, not an executor saved in history.
  const base = new Tools(folders)
  base.register(new ReadTool(folders))
  const tools = new SessionTools(base, folders)
  const source = { id: 'video_1', path: 'clip.mp4', device: 'child' as const, nodeId: 'child', workdirId: 'granted', workspace: 'test' }
  const context: ExecutionContext = { sessionId: 'web:test', physicalSessionId: 'test', channel: 'web', senderId: 'tester', chatId: 'test',
    messageId: 'later', signal: target.signal, tools, cwd: folders, resolveToolTarget: async (workspace, operation) => {
      assert.equal(workspace, 'test')
      assert.equal(operation, 'filesystem.read')
      return { remoteWorkdir: target, fileChangeTarget: target }
    } }
  assert.deepEqual(await tools.videoReader(source, context).read(metadata), await media(target, 'clip.mp4', { ...metadata, pin: true }))
  await assert.rejects(tools.videoReader({ ...source, workdirId: 'other' }, context).read(metadata), /unavailable/)
  // Main has the same clip. It must not be used if a Child target is absent or remapped.
  await assert.rejects(tools.videoReader({ ...source, workspace: undefined }, context).read(metadata), /unavailable/)
  await assert.rejects(tools.videoReader(source, { ...context, resolveToolTarget: undefined }).read(metadata), /unavailable/)
  const pinned = await media(target, 'clip.mp4', { ...metadata, pin: true })
  assert.ok(pinned.kind === 'metadata' && pinned.revision?.length === 64)
  const request = { kind: 'read' as const, revision: pinned.revision, start_seconds: 0, end_seconds: 1,
    modalities: ['frames' as const], frames: { fps: 1 } }
  assert.equal((await media(target, 'clip.mp4', request)).kind, 'read')
  await writeFile(join(folders, 'clip.mp4'), 'replacement')
  assert.deepEqual(await media(target, 'clip.mp4', request), { kind: 'source-changed' })
  const audio = await media(target, 'tone.wav', { kind: 'audio' })
  assert.ok(audio.kind === 'audio' && audio.audio_url.length > 256 * 1024)
})
