import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { extname } from 'node:path'
import { assertLocalPath } from './media-profile.ts'
import { mediaLimits, type MediaReply, type MediaRequest } from '../providers/native-media.ts'
import { audioExtensions, videoExtensions } from '../shared/native-media-extensions.ts'

const audio = new Set(audioExtensions)
const video = new Set(videoExtensions)

export function nativeMediaKind(path: string): 'audio' | 'video' | undefined {
  const ext = extname(path).toLowerCase()
  return audio.has(ext) ? 'audio' : video.has(ext) ? 'video' : undefined
}

const maxReply = mediaLimits.replyBytes
// Reserve space for 120 data URL prefixes, timestamps, JSON and base64 padding.
const maxBinary = (maxReply - 16384) * 3 / 4
const maxPixels = mediaLimits.sourcePixels
const rate = 16000
const formats = 'wav,mp3,mov,aac,flac,ogg,aiff,asf,matroska,amr,avi,mpeg,flv,mpegts'
const tooLarge = () => new Error('Media result too large; request a shorter interval or smaller frames.')
type ReadRequest = Extract<MediaRequest, { kind: 'read' }>
type Metadata = Extract<MediaReply, { kind: 'metadata' }>

// Pass an open regular file as seekable stdin (FFmpeg fd protocol), never a
// user-supplied URL. Reopen for each process so seeks don't share offsets.
// On Windows, map the open file to the child's standard input handle. FFmpeg
// duplicates CRT descriptor 0 in binary mode; never pass a parent HANDLE to -fd.
async function decoder(path: string, signal?: AbortSignal) {
  const invalid = () => new Error('Media must be an accessible regular file up to 8 GiB.')
  if (/^[a-z][\w+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) throw invalid()
  assertLocalPath(path)
  const original = await lstat(path).catch(() => { throw invalid() })
  if (!original.isFile() || !original.size || original.size > 8 * 1024 ** 3) throw invalid()

  const revision = createHash('sha256').update(JSON.stringify([
    original.dev, original.ino, original.size, original.mtimeMs, original.ctimeMs,
  ])).digest('hex')
  const run = async (binary: 'ffprobe' | 'ffmpeg', args: string[], limit: number, start?: number): Promise<Buffer> => {
    signal?.throwIfAborted()
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => { throw invalid() })
    try {
      const current = await file.stat().catch(() => { throw invalid() })
      if (!current.isFile() || current.dev !== original.dev || current.ino !== original.ino ||
          current.size !== original.size || current.mtimeMs !== original.mtimeMs || current.ctimeMs !== original.ctimeMs) throw invalid()
      signal?.throwIfAborted()
      const argv = [
        '-v', 'error', '-max_alloc', '268435456', '-max_pixels', String(maxPixels), '-threads', '2',
        '-protocol_whitelist', 'fd', '-format_whitelist', formats,
        ...(binary === 'ffmpeg' ? ['-nostdin', '-filter_threads', '1'] : []),
        ...(start ? ['-ss', start.toFixed(6)] : []), '-i', 'fd:', ...args,
      ]
      return await new Promise<Buffer>((resolve, reject) => {
        const child = spawn(binary, argv, { stdio: [file.fd, 'pipe', 'ignore'], windowsHide: true, shell: false })
        let failure: Error | undefined
        const chunks: Buffer[] = []
        let bytes = 0
        const stop = (error: Error) => {
          if (failure) return
          failure = error
          child.kill('SIGKILL')
        }
        const abort = () => stop(new Error('Media decoding aborted.'))
        const timer = setTimeout(() => stop(new Error('Media decoding timed out.')), 30000)
        signal?.addEventListener('abort', abort, { once: true })
        child.once('error', () => { failure = new Error(`Cannot run ${binary}; install FFmpeg with fd protocol support.`) })
        child.stdout!.on('error', () => stop(new Error('Cannot read decoder output.')))
        child.stdout!.on('data', (chunk: Buffer) => {
          if (failure) return
          bytes += chunk.length
          if (bytes > limit) stop(tooLarge())
          else chunks.push(chunk)
        })
        child.once('close', code => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
          if (signal?.aborted) reject(signal.reason)
          else if (failure) reject(failure)
          else if (code !== 0) reject(new Error('Cannot decode media; check the format and FFmpeg fd protocol support.'))
          else resolve(Buffer.concat(chunks, bytes))
        })
      })
    } finally {
      await file.close()
    }
  }
  return { run, revision }
}
type Run = Awaited<ReturnType<typeof decoder>>['run']

interface Stream {
  codec_type?: string
  width?: number
  height?: number
  avg_frame_rate?: string
  r_frame_rate?: string
  disposition?: { attached_pic?: number }
  side_data_list?: { rotation?: number }[]
}

function fps(value?: string) {
  const [n, d] = String(value).split('/').map(Number)
  const result = n / d
  return Number.isFinite(result) && result > 0 ? result : 0
}

async function metadata(run: Run): Promise<Metadata | { kind: 'audio-only' }> {
  const bytes = await run('ffprobe', ['-show_entries',
    'format=duration:stream=codec_type,width,height,avg_frame_rate,r_frame_rate:stream_disposition=attached_pic:stream_side_data=rotation',
    '-of', 'json'], 128 * 1024)
  const data: { streams?: Stream[], format?: { duration?: string } } = JSON.parse(bytes.toString())
  const stream = data.streams?.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic)
  // Browser microphone recordings often use a .webm or .mp4 container.
  if (!stream && data.streams?.some(s => s.codec_type === 'audio')) return { kind: 'audio-only' }
  const duration = Number(data.format?.duration)
  let { width = 0, height = 0 } = stream ?? {}
  const source_fps = fps(stream?.avg_frame_rate) || fps(stream?.r_frame_rate)
  if (!source_fps || !Number.isFinite(duration) || duration <= 0 || !dimension(width) || !dimension(height) || width * height > maxPixels) {
    throw new Error('Unsupported video dimensions, duration or frame rate.')
  }
  // FFmpeg autorotates before filtering. Report coordinates in the same space.
  const rotation = stream?.side_data_list?.find(s => s.rotation !== undefined)?.rotation ?? 0
  if (Math.abs(rotation) % 180 === 90) [width, height] = [height, width]
  return { kind: 'metadata', duration_seconds: duration, width, height, source_fps,
    has_audio: !!data.streams?.some(s => s.codec_type === 'audio') }
}

function dimension(n: number) {
  return Number.isInteger(n) && n > 0 && n <= mediaLimits.sourceSide
}

function framePlan(options: ReadRequest['frames'], duration: number, source: Metadata) {
  if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options))) throw new Error('Invalid frame options.')
  const { fps, crop, size } = options ?? { fps: 1 }
  if (!Number.isFinite(fps) || fps < mediaLimits.minFps || fps > mediaLimits.maxFps) throw new Error('Invalid frame rate.')
  const count = Math.ceil(duration * fps - 1e-9)
  if (count > mediaLimits.frames) throw tooLarge()
  const filters = [`fps=${fps}:start_time=0:round=up:eof_action=pass`]
  if (crop !== undefined) {
    if (!crop || !dimension(crop.width) || !dimension(crop.height) || !Number.isInteger(crop.x) || !Number.isInteger(crop.y) ||
        crop.x < 0 || crop.y < 0 || crop.x + crop.width > source.width || crop.y + crop.height > source.height) {
      throw new Error('Crop must fit inside the video.')
    }
    filters.push(`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`)
  }
  if (size !== undefined) {
    if (!size || !dimension(size.width) || !dimension(size.height) || size.width > mediaLimits.outputSide || size.height > mediaLimits.outputSide) throw new Error('Invalid frame size.')
    filters.push(`scale=${size.width}:${size.height}`)
  }
  return { fps, count, filters }
}

async function readFrames(run: Run, plan: ReturnType<typeof framePlan>, start: number, limit: number) {
  // Include a short preroll to sample the frame covering a non-frame-aligned start.
  const seek = Math.max(0, start - 1)
  const vf = [`setpts=PTS-${(start - seek).toFixed(6)}/TB`, ...plan.filters].join(',')
  const bytes = await run('ffmpeg', ['-map', '0:V:0', '-map_metadata', '-1', '-vf', vf, '-frames:v', String(plan.count),
    '-threads', '1', '-c:v', 'mjpeg', '-q:v', '4', '-f', 'image2pipe', 'pipe:1'], limit, seek)
  const frames = []
  // These are fresh FFmpeg MJPEG frames without source metadata. Entropy-coded
  // JPEG bytes escape FF, so FF D9 delimits the output images.
  const eoi = Buffer.from([0xff, 0xd9])
  for (let pos = 0; pos < bytes.length;) {
    const end = bytes.indexOf(eoi, pos)
    if (end < 0 || bytes[pos] !== 0xff || bytes[pos + 1] !== 0xd8 || frames.length >= plan.count) throw new Error('Invalid JPEG output.')
    frames.push({ timestamp_seconds: start + frames.length / plan.fps, image_url: `data:image/jpeg;base64,${bytes.toString('base64', pos, end + 2)}` })
    pos = end + 2
  }
  if (!frames.length) throw new Error('No frames in the requested interval.')
  return frames
}

async function wav(run: Run, start = 0, duration?: number) {
  // A WAV muxed to a non-seekable pipe has unknown chunk sizes. Wrap bounded
  // raw PCM ourselves so consumers receive a complete RIFF file.
  const pcm = await run('ffmpeg', ['-map', '0:a:0', '-ac', '1', '-ar', String(rate),
    ...(duration === undefined ? [] : ['-af', `aresample=${rate}:async=1:first_pts=0`, '-t', duration.toFixed(6)]),
    '-f', 's16le', 'pipe:1'], maxBinary - 44, start)
  if (pcm.length < rate * 2 * 0.0125) throw new Error('Audio must be at least 12.5 ms long.')
  const header = Buffer.alloc(44)
  header.write('RIFF')
  header.writeUInt32LE(pcm.length + 36, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

export async function decodeNativeMedia(path: string, request: MediaRequest, signal?: AbortSignal): Promise<MediaReply> {
  signal?.throwIfAborted()
  const kind = nativeMediaKind(path)
  if (!kind || (kind === 'audio' && request.kind !== 'audio')) throw new Error('Unsupported media type.')
  const { run, revision } = await decoder(path, signal)
  if (request.kind === 'read' && request.revision && request.revision !== revision) return { kind: 'source-changed' }
  const source = kind === 'video' ? await metadata(run) : undefined
  if (request.kind === 'metadata' && request.pin && source?.kind === 'metadata') return { ...source, revision }
  if (request.kind === 'audio' && (!source || source.kind === 'audio-only')) {
    return { kind: 'audio', audio_url: `data:audio/wav;base64,${(await wav(run)).toString('base64')}` }
  }
  if (source && request.kind === 'metadata') return source
  if (source?.kind !== 'metadata' || request.kind !== 'read') throw new Error('Unsupported media request.')
  const { start_seconds: start, end_seconds: end, modalities } = request
  const duration = Math.min(end, source.duration_seconds) - start
  if (request.kind !== 'read' || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > mediaLimits.maxSeconds || duration < 0.000001 || end > start + mediaLimits.readSeconds ||
      !Array.isArray(modalities) || !modalities.length || modalities.length > 2 || new Set(modalities).size !== modalities.length ||
      modalities.some(m => m !== 'frames' && m !== 'audio')) throw new Error('Invalid video interval or modalities.')
  const plan = modalities.includes('frames') ? framePlan(request.frames, duration, source) : undefined
  const sound = modalities.includes('audio') && source.has_audio ? await wav(run, start, duration) : undefined
  if (!plan && !sound) throw new Error('Video has no audio track.')
  const reply: MediaReply = { kind: 'read' }
  if (sound) reply.audio = { start_seconds: start, audio_url: `data:audio/wav;base64,${sound.toString('base64')}` }
  if (plan) reply.frames = await readFrames(run, plan, start, maxBinary - (sound?.length ?? 0))
  return reply
}
