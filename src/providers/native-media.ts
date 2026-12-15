/** Protocol availability is route-specific, never inferred from attachment presence. */
export function nativeMediaRoute(provider: string | undefined, model: string): boolean {
  return provider === 'copilot' && model === 'gpt-6.3-astra'
}

/** A host-bound media capability. Never construct one from prompt text or persisted paths. */
export interface NativeMedia {
  kind: 'audio' | 'video'
  /** Execution role only, for diagnostics; never a device identifier or path. */
  device?: 'main' | 'child'
  read(request: MediaRequest, signal?: AbortSignal): Promise<MediaReply>
}

/** Shared limits for provider calls, filesystem wire validation and local decoding. */
export const mediaLimits = {
  replyBytes: 16 * 1024 * 1024, sourceSide: 8192, sourcePixels: 16_777_216, outputSide: 4096,
  maxSeconds: 86_400, readSeconds: 120, frames: 120, minFps: 0.01, maxFps: 30, attachments: 8,
} as const

export type MediaRequest =
  | { kind: 'audio' }
  | { kind: 'metadata' }
  | {
    kind: 'read'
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
  | { kind: 'metadata'; duration_seconds: number; width: number; height: number; source_fps: number; has_audio: boolean }
  | {
    kind: 'read'
    frames?: { timestamp_seconds: number; image_url: string }[]
    audio?: { start_seconds: number; audio_url: string }
  }

/** Resolve ambiguous containers before selecting the Responses content type. */
export async function prepareNativeMedia(kind: NativeMedia['kind'], read: NativeMedia['read'], signal: AbortSignal): Promise<NativeMedia> {
  const info = kind === 'video' ? await read({ kind: 'metadata' }, signal) : undefined
  const initial = info?.kind === 'metadata' ? info : await read({ kind: 'audio' }, signal)
  if (initial.kind !== 'metadata' && initial.kind !== 'audio') throw new Error('Invalid media input.')
  return {
    kind: initial.kind === 'metadata' ? 'video' : 'audio',
    async read(request, abort) {
      abort?.throwIfAborted()
      if (request.kind === initial.kind) return initial
      if (initial.kind === 'metadata' && request.kind === 'read') return read(request, abort)
      throw new Error('Unexpected media request.')
    },
  }
}
