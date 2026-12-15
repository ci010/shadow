import { imageSize } from 'image-size'
import { z } from 'zod'
import { mediaLimits, type MediaReply, type MediaRequest } from '../../providers/native-media.ts'

// The executor transports stdout in 8192-character chunks. Bound their aggregate,
// including JSON, base64 and data URL prefixes, independently on both ends.
export const MAX_MEDIA_REPLY_BYTES = mediaLimits.replyBytes

const seconds = z.number().finite().nonnegative()
const dimension = z.number().int().positive().max(mediaLimits.sourceSide)
const dimensions = { width: dimension, height: dimension }
const validPixels = ({ width, height }: { width: number; height: number }) => width * height <= mediaLimits.sourcePixels
const coordinate = z.number().int().nonnegative().max(mediaLimits.sourceSide - 1)
const outputDimension = dimension.max(mediaLimits.outputSide)
const maxFrames = mediaLimits.frames

export const mediaRequestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('audio') }).strict(),
  z.object({ kind: z.literal('metadata'), pin: z.literal(true).optional() }).strict(),
  z.object({
    kind: z.literal('read'), revision: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    start_seconds: seconds.max(mediaLimits.maxSeconds), end_seconds: seconds,
    modalities: z.array(z.enum(['frames', 'audio'])).min(1).max(2).refine(m => new Set(m).size === m.length),
    frames: z.object({
      fps: z.number().min(mediaLimits.minFps).max(mediaLimits.maxFps),
      size: z.object({ width: outputDimension, height: outputDimension }).strict().optional(),
      crop: z.object({ x: coordinate, y: coordinate, ...dimensions }).strict().refine(validPixels).optional(),
    }).strict().optional(),
  }).strict(),
]).refine(r => {
  if (r.kind !== 'read') return true
  const duration = r.end_seconds - r.start_seconds
  if (duration < 0.000001 || r.end_seconds > r.start_seconds + mediaLimits.readSeconds) return false
  if (!r.modalities.includes('frames')) return !r.frames
  return duration * (r.frames?.fps ?? 1) <= maxFrames + 1e-9
})

const replySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('audio-only') }).strict(),
  z.object({ kind: z.literal('source-changed') }).strict(),
  z.object({ kind: z.literal('audio'), audio_url: z.string() }).strict(),
  z.object({
    kind: z.literal('metadata'), revision: z.string().regex(/^[0-9a-f]{64}$/).optional(), duration_seconds: seconds.positive(), ...dimensions,
    source_fps: z.number().finite().positive(), has_audio: z.boolean(),
  }).strict(),
  z.object({
    kind: z.literal('read'),
    frames: z.array(z.object({ timestamp_seconds: seconds, image_url: z.string() }).strict()).min(1).max(maxFrames).optional(),
    audio: z.object({ start_seconds: seconds, audio_url: z.string() }).strict().optional(),
  }).strict(),
])

function inlineBytes(url: string, prefix: string): Buffer {
  if (!url.startsWith(prefix)) throw new Error('Invalid media URL')
  const data = url.slice(prefix.length)
  const bytes = Buffer.from(data, 'base64')
  if (!bytes.length || bytes.toString('base64') !== data) throw new Error('Invalid media encoding')
  return bytes
}

// The native decoder emits a complete 16 kHz mono PCM WAV, not an arbitrary
// audio container, filename or a URL that the provider would need to resolve.
function validWav(url: string) {
  const b = inlineBytes(url, 'data:audio/wav;base64,')
  return b.length >= 444 && b.length % 2 === 0 && b.toString('latin1', 0, 4) === 'RIFF' &&
    b.readUInt32LE(4) === b.length - 8 && b.toString('latin1', 8, 16) === 'WAVEfmt ' &&
    b.readUInt32LE(16) === 16 && b.readUInt16LE(20) === 1 && b.readUInt16LE(22) === 1 &&
    b.readUInt32LE(24) === 16000 && b.readUInt32LE(28) === 32000 && b.readUInt16LE(32) === 2 &&
    b.readUInt16LE(34) === 16 && b.toString('latin1', 36, 40) === 'data' && b.readUInt32LE(40) === b.length - 44
}

export function parseMediaReply(output: string, request: MediaRequest): MediaReply {
  // Zod still visits every array entry after a .max() violation. Reject oversized
  // lists before building a separate validation error for every malformed frame.
  const value = JSON.parse(output)
  if (Array.isArray(value?.frames) && value.frames.length > maxFrames) throw new Error('Too many media frames')
  const reply = replySchema.parse(value)
  if (reply.kind === 'audio-only' && request.kind === 'metadata') return reply
  if (reply.kind === 'metadata' && request.kind === 'metadata' && validPixels(reply) && !!request.pin === !!reply.revision) return reply
  if (reply.kind === 'source-changed' && request.kind === 'read' && request.revision) return reply
  if (reply.kind === 'audio' && request.kind === 'audio' && validWav(reply.audio_url)) return reply
  if (reply.kind === 'read' && request.kind === 'read') {
    // An audio track can be absent when frames and audio are requested together.
    const { frames, audio } = reply
    if (!!frames !== request.modalities.includes('frames') || (!frames && !audio) ||
        (audio && (!request.modalities.includes('audio') || audio.start_seconds !== request.start_seconds || !validWav(audio.audio_url)))) {
      throw new Error('Unexpected media modalities')
    }
    for (const [index, frame] of (frames ?? []).entries()) {
      const time = request.start_seconds + index / (request.frames?.fps ?? 1)
      if (frame.timestamp_seconds !== time || time >= request.end_seconds) throw new Error('Unexpected frame time')
      const bytes = inlineBytes(frame.image_url, 'data:image/jpeg;base64,')
      const info = imageSize(bytes)
      const size = request.frames?.size
      if (size && (info.width !== size.width || info.height !== size.height)) throw new Error('Unexpected media frame size')
      if (info.type !== 'jpg' || !info.width || !info.height || info.width > mediaLimits.sourceSide || info.height > mediaLimits.sourceSide ||
          !validPixels(info) || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) throw new Error('Invalid media frame')
    }
    return reply
  }
  throw new Error('Unexpected media reply')
}
