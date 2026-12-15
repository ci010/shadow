import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { decodeNativeMedia, nativeMediaKind } from './native-media.ts'
import { run } from './process.ts'

async function temp(t: TestContext) {
  const dir = await mkdtemp(resolve('.native-media-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const available = ['ffmpeg', 'ffprobe'].every(binary => {
  const result = spawnSync(binary, ['-v', 'error', '-protocols'], { encoding: 'utf8' })
  return result.status === 0 && /^\s+fd$/m.test(result.stdout.split('Output:')[0])
})
const integration = { skip: available ? false : 'Needs FFmpeg and FFprobe with fd input support' }

function wav(url: string) {
  assert.match(url, /^data:audio\/wav;base64,/)
  const bytes = Buffer.from(url.split(',')[1], 'base64')
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF')
  assert.equal(bytes.readUInt32LE(4), bytes.length - 8)
  assert.equal(bytes.toString('ascii', 8, 12), 'WAVE')
  assert.equal(bytes.readUInt16LE(22), 1)
  assert.equal(bytes.readUInt32LE(24), 16000)
  assert.equal(bytes.readUInt32LE(40), bytes.length - 44)
  return bytes.subarray(44)
}

test('native media classifies by extension, rejects non-files and supports abort before IO', async t => {
  assert.equal(nativeMediaKind('clip.WEBM'), 'video')
  assert.equal(nativeMediaKind('music.M4A'), 'audio')
  assert.equal(nativeMediaKind('clip.m3u8'), undefined)
  assert.equal(nativeMediaKind('clip.ts'), undefined)
  const path = join(await temp(t), 'folder.mp4')
  await mkdir(path)
  const probe = { kind: 'metadata' } as const
  await assert.rejects(decodeNativeMedia(path, probe), /regular file/)
  await assert.rejects(decodeNativeMedia('https://example.invalid/private.mp4', probe), /regular file/)
  await assert.rejects(decodeNativeMedia('\\\\server\\share\\clip.mp4', probe), /network/)
  await assert.rejects(decodeNativeMedia(path, probe, AbortSignal.abort()), { name: 'AbortError' })
  if (process.platform !== 'win32') {
    await symlink(path, `${path}.mp4`)
    await assert.rejects(decodeNativeMedia(`${path}.mp4`, probe), /regular file/)
  }
})

test('client read returns ordered, cropped then scaled JPEGs and sample-bounded WAV', integration, async t => {
  const path = join(await temp(t), 'local ; [video].mp4')
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=160x90:r=10:d=4,drawbox=x=80:y=0:w=80:h=90:c=white:t=fill',
    '-f', 'lavfi', '-i', 'sine=duration=4', '-c:v', 'mpeg4', '-c:a', 'aac', path])
  assert.deepEqual(await decodeNativeMedia(path, { kind: 'metadata' }), {
    kind: 'metadata', width: 160, height: 90, duration_seconds: 4, has_audio: true, source_fps: 10,
  })
  const reply = await decodeNativeMedia(path, {
    kind: 'read', start_seconds: 1, end_seconds: 3, modalities: ['frames', 'audio'],
    frames: { fps: 2, crop: { x: 80, y: 0, width: 80, height: 90 }, size: { width: 40, height: 24 } },
  })
  assert.ok(reply.kind === 'read' && reply.frames && reply.audio)
  assert.deepEqual(reply.frames.map(f => f.timestamp_seconds), [1, 1.5, 2, 2.5])
  assert.equal(reply.audio.start_seconds, 1)
  const pcm = wav(reply.audio.audio_url)
  assert.equal(pcm.length, 64000)
  assert.ok(pcm.some(Boolean))
  assert.match(reply.frames[0].image_url, /^data:image\/jpeg;base64,/)
  const pixels = spawnSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'], {
    input: Buffer.from(reply.frames[0].image_url.split(',')[1], 'base64'),
  })
  assert.equal(pixels.status, 0)
  assert.equal(pixels.stdout.length, 40 * 24)
  assert.ok(pixels.stdout.every(p => p > 235))
  const tail = await decodeNativeMedia(path, { kind: 'read', start_seconds: 3.3, end_seconds: 5, modalities: ['audio'] })
  assert.ok(tail.kind === 'read' && tail.audio && !tail.frames)
  assert.equal(wav(tail.audio.audio_url).length, 22400)
})

test('inherited stdin supports backward seeking in an MP4 with a trailing index', integration, async t => {
  const path = join(await temp(t), 'seekable.mp4')
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=24:d=6', '-c:v', 'mpeg4', '-q:v', '2', path])
  const bytes = await readFile(path)
  // FFmpeg must seek back from the moov atom to the start of mdat, beyond
  // its probe buffer. A non-seekable pipe cannot handle this file layout.
  assert.ok(bytes.indexOf('moov') - bytes.indexOf('mdat') > 256 * 1024)
  const request = { kind: 'read' as const, start_seconds: 0, end_seconds: 1, modalities: ['frames' as const], frames: { fps: 2 } }
  const reply = await decodeNativeMedia(path, request)
  assert.ok(reply.kind === 'read' && reply.frames?.length === 2)
  await assert.rejects(decodeNativeMedia(path, { ...request, end_seconds: 5, frames: { fps: 25 } }), /too large/)
  await assert.rejects(decodeNativeMedia(path, { ...request, frames: { fps: 31 } }), /Invalid frame rate/)
  await assert.rejects(decodeNativeMedia(path, { ...request, end_seconds: 121 }), /Invalid video interval/)
})

test('silent video, exclusive end and invalid interval, crop, size and rate', integration, async t => {
  const path = join(await temp(t), 'silent.mkv')
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=96x64:r=10:d=3', '-c:v', 'mpeg4', path])
  const request = { kind: 'read' as const, start_seconds: 0, end_seconds: 3, modalities: ['frames' as const, 'audio' as const] }
  const reply = await decodeNativeMedia(path, { ...request, start_seconds: 2.25, end_seconds: 4, frames: { fps: 2 } })
  assert.ok(reply.kind === 'read' && !reply.audio)
  assert.deepEqual(reply.frames?.map(f => f.timestamp_seconds), [2.25, 2.75])
  await assert.rejects(decodeNativeMedia(path, { ...request, modalities: ['audio'] }), /no audio/)
  for (const override of [{ end_seconds: NaN }, { start_seconds: -1 }, { start_seconds: 3 }, { frames: { fps: 60 } },
    { frames: { fps: Infinity } }, { frames: { fps: 1, size: { width: 20000, height: 1 } } },
    { frames: { fps: 1, crop: { x: 8, y: 0, width: 96, height: 64 } } }]) {
    await assert.rejects(decodeNativeMedia(path, { ...request, ...override }), /Invalid|too large|Crop/)
  }
})

test('transcode standalone audio, bound output, abort and reject renamed playlists without path leaks', integration, async t => {
  const dir = await temp(t)
  const audio = join(dir, 'private.flac')
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', audio])
  const request = { kind: 'audio' } as const
  const reply = await decodeNativeMedia(audio, request)
  assert.ok(reply.kind === 'audio')
  assert.equal(wav(reply.audio_url).length, 32000)
  const playlist = join(dir, 'private.wav')
  await writeFile(playlist, 'ffconcat version 1.0\nfile private.flac\n')
  await assert.rejects(decodeNativeMedia(playlist, request), /^(Error: )?Cannot decode media; check the format and FFmpeg fd protocol support\.$/)
  const long = join(dir, 'long.flac')
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=400', long])
  await assert.rejects(decodeNativeMedia(long, request, AbortSignal.timeout(10)), { name: 'TimeoutError' })
  await assert.rejects(decodeNativeMedia(long, request), /too large/)
})

test('audio-only MP4 is classified by its streams before native input', integration, async t => {
  const path = join(await temp(t), 'microphone.mp4')
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', '-c:a', 'aac', path])
  assert.deepEqual(await decodeNativeMedia(path, { kind: 'metadata' }), { kind: 'audio-only' })
  const sound = await decodeNativeMedia(path, { kind: 'audio' })
  assert.ok(sound.kind === 'audio' && wav(sound.audio_url).length > 30000)
})

test('a turn-bound video cannot mix cached metadata with a replacement file', integration, async t => {
  const { prepareNativeMedia } = await import('../providers/native-media.ts')
  const path = join(await temp(t), 'pin.mp4')
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=64x64:d=1', '-c:v', 'mpeg4', path])
  const source = await prepareNativeMedia('video', (spec, signal) => decodeNativeMedia(path, spec, signal), new AbortController().signal)
  await writeFile(path, 'replaced after metadata')
  assert.deepEqual(await source.read({ kind: 'read', start_seconds: 0, end_seconds: 1, modalities: ['frames'], frames: { fps: 1 } }), { kind: 'source-changed' })
  assert.equal(source.invalidated, true)
  await assert.rejects(source.read({ kind: 'metadata' }), /changed/)
})
