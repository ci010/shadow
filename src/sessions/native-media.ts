import { AggregatedProvider, parseModelSpec } from '../providers/aggregated.ts'
import type { LLMProvider } from '../providers/provider.ts'
import { mediaLimits, nativeMediaRoute, prepareNativeMedia, type NativeMedia } from '../providers/native-media.ts'
import { resolvePrivateMediaUpload } from '../utils/private-media-upload.ts'
import { decodeNativeMedia, nativeMediaKind } from '../video/native-media.ts'

/** Do not infer support from a model ID on an arbitrary OpenAI-compatible gateway. */
export function supportsNativeMedia(provider: LLMProvider, spec: string): boolean {
  if (provider instanceof AggregatedProvider) {
    const { model, provider: id } = parseModelSpec(provider.qualifiedModelId(spec))
    return !!id && nativeMediaRoute(provider.getProvider(id)?.name, model)
  }
  return nativeMediaRoute(provider.name, spec)
}

/** Stable capability guidance, not a per-request list of attachments or tool handles. */
export function modelCapabilityInstructions(acceptsMedia: boolean, canRead: boolean, canReopen: boolean): string {
  if (!acceptsMedia) return ''
  const lines = [
    'Native audio/video understanding is available. Standalone audio lasts one inference. Video references and bounded observations can continue across tools in this turn. Only use video_read with live input video references. Historical tool summaries do not contain the original frames or sound.',
  ]
  if (canRead) {
    lines.push('For understanding local or approved Child audio/video, prefer direct read over manual extraction or transcription. No paging or scripts. Read again if needed.')
    if (canReopen) lines.push('Reopen a Web attachment via v:uploads/<filename> without a workspace selector.')
  }
  return lines.join('\n')
}

/** Only newly admitted Web uploads, never names parsed out of history, typed
 * messages, or arbitrary absolute paths supplied to the chat endpoint. */
export async function privateMediaInputs(root: string, paths: readonly string[], signal: AbortSignal, limit: number = mediaLimits.attachments): Promise<NativeMedia[]> {
  const result: NativeMedia[] = []
  for (const path of paths) {
    signal.throwIfAborted()
    const kind = nativeMediaKind(path)
    if (!kind) continue
    const file = await resolvePrivateMediaUpload(root, path)
    if (!file) continue // Ordinary file references remain text; read requires a separate tool invocation.
    if (result.length >= limit) throw new Error('Send at most eight audio or video attachments at a time.')
    const source = await prepareNativeMedia(kind, async (request, abort) => {
      if (await resolvePrivateMediaUpload(root, path) !== file) throw new Error('Media upload is no longer available.')
      return decodeNativeMedia(file, request, abort)
    }, signal)
    source.device = 'main'
    result.push(source)
  }
  return result
}

/** Derive a compact, non-executable observation from the recorded tool pair.
 * Never replay preview paths, raw IDs, arbitrary strings or unknown fields. */
export function videoObservation(name: string, args: string, result: unknown): string {
  const fields: Record<string, number | boolean | string> = {}
  const read = (text: unknown, keys: string[]) => {
    if (typeof text !== 'string') return
    let data: unknown
    try { data = JSON.parse(text) } catch { return }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return
    for (const key of keys) {
      const value = (data as Record<string, unknown>)[key]
      if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) fields[key] = value
      if (typeof value !== 'string') continue
      if ((key === 'videoId' && /^video_[1-9]\d{0,7}$/.test(value)) ||
          (key === 'device' && ['main', 'child'].includes(value)) ||
          (key === 'modalities' && ['frames', 'audio', 'frames,audio', 'audio,frames'].includes(value)) ||
          (key === 'status' && ['completed', 'failed', 'aborted'].includes(value)) ||
          (key === 'reason' && ['binding', 'request', 'decode', 'result', 'execution'].includes(value))) fields[key] = value
    }
  }
  read(args, ['videoId', 'device', 'startSeconds', 'endSeconds', 'modalities', 'fps',
    'crop.x', 'crop.y', 'crop.width', 'crop.height', 'size.width', 'size.height'])
  read(result, ['status', 'reason', 'width', 'height', 'durationSeconds', 'sourceFps', 'hasAudio', 'frames', 'audio', 'audioSeconds'])
  return `Historical ${name} (summary only): ${JSON.stringify(fields)}`
}
