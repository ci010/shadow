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
    'Native audio/video understanding is available. Standalone audio lasts one inference. Video references and bounded observations can continue across tools in this turn. Only use video_read with live input video references, never old receipt IDs. Receipts describe operations, not the contents of missing media.',
  ]
  if (canRead) {
    lines.push('For understanding local or approved Child audio/video, prefer direct read over manual extraction or transcription. No paging or scripts. Read again if needed.')
    if (canReopen) lines.push('Reopen a Web attachment via v:uploads/<filename> without a workspace selector.')
  }
  return lines.join('\n')
}

/** Only newly admitted Web uploads, never names parsed out of history, typed
 * messages, or arbitrary absolute paths supplied to the chat endpoint. */
export async function privateMediaInputs(root: string, paths: readonly string[], signal: AbortSignal): Promise<NativeMedia[]> {
  const result: NativeMedia[] = []
  for (const path of paths) {
    signal.throwIfAborted()
    const kind = nativeMediaKind(path)
    if (!kind) continue
    const file = await resolvePrivateMediaUpload(root, path)
    if (!file) continue // Ordinary file references remain text; read requires a separate tool invocation.
    if (result.length >= mediaLimits.attachments) throw new Error('Send at most eight audio or video attachments at a time.')
    const source = await prepareNativeMedia(kind, async (request, abort) => {
      if (await resolvePrivateMediaUpload(root, path) !== file) throw new Error('Media upload is no longer available.')
      return decodeNativeMedia(file, request, abort)
    }, signal)
    source.device = 'main'
    result.push(source)
  }
  return result
}
