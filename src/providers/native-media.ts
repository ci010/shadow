/** Protocol availability is route-specific, never inferred from attachment presence. */
export function nativeMediaRoute(provider: string | undefined, model: string): boolean {
  return provider === 'copilot' && model === 'gpt-6.3-astra'
}

export interface VideoSource {
  id: string
  path: string
  revision?: string
  workspace?: string
  device: 'main' | 'child'
  nodeId?: string
  workdirId?: string
  cwd?: string
}

/** A host-bound media capability. Never construct one from prompt text or persisted paths. */
export interface NativeMedia {
  kind: 'audio' | 'video'
  videoId?: string
  revision?: string
  /** Execution role only, for diagnostics; never a device identifier or path. */
  device?: 'main' | 'child'
  /** Set when the original source can no longer serve the bound revision. */
  invalidated?: boolean
  read(request: MediaRequest, signal?: AbortSignal): Promise<MediaReply>
}

/** Shared limits for provider calls, filesystem wire validation and local decoding. */
export const mediaLimits = {
  replyBytes: 16 * 1024 * 1024, sourceSide: 8192, sourcePixels: 16_777_216, outputSide: 4096,
  maxSeconds: 86_400, readSeconds: 120, frames: 120, minFps: 0.01, maxFps: 30, attachments: 8,
} as const

export type MediaRequest =
  | { kind: 'audio' }
  | { kind: 'metadata', pin?: true }
  | {
    kind: 'read'
    revision?: string
    start_seconds: number
    end_seconds: number
    modalities: ('frames' | 'audio')[]
    frames?: {
      fps: number
      size?: { width: number; height: number }
      crop?: { x: number; y: number; width: number; height: number }
    }
  }

export type MediaReply =
  | { kind: 'audio-only' }
  | { kind: 'audio'; audio_url: string }
  | { kind: 'source-changed' }
  | { kind: 'metadata'; revision?: string; duration_seconds: number; width: number; height: number; source_fps: number; has_audio: boolean }
  | {
    kind: 'read'
    frames?: { timestamp_seconds: number; image_url: string }[]
    audio?: { start_seconds: number; audio_url: string }
  }

/** Resolve ambiguous containers before selecting the Responses content type. */
export async function prepareNativeMedia(kind: NativeMedia['kind'], read: NativeMedia['read'], signal: AbortSignal): Promise<NativeMedia> {
  const info = kind === 'video' ? await read({ kind: 'metadata', pin: true }, signal) : undefined
  const initial = info?.kind === 'metadata' ? info : await read({ kind: 'audio' }, signal)
  if (initial.kind !== 'metadata' && initial.kind !== 'audio') throw new Error('Invalid media input.')
  if (initial.kind === 'metadata' && !initial.revision) throw new Error('Video source revision unavailable; update the decoding device.')
  const source: NativeMedia = {
    kind: initial.kind === 'metadata' ? 'video' : 'audio',
    ...(initial.kind === 'metadata' ? { revision: initial.revision } : {}),
    async read(request, abort) {
      abort?.throwIfAborted()
      if (source.invalidated) throw new Error('Video source changed. Read again.')
      if (request.kind === initial.kind) return initial
      if (initial.kind === 'metadata' && request.kind === 'read') {
        const reply = await read({ ...request, revision: initial.revision }, abort)
        if (reply.kind === 'source-changed') source.invalidated = true
        return reply
      }
      throw new Error('Unexpected media request.')
    },
  }
  return source
}
