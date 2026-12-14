import { AggregatedProvider, parseModelSpec } from '../providers/aggregated.ts'
import type { LLMProvider } from '../providers/provider.ts'
import { mediaLimits, prepareNativeMedia, type NativeMedia } from '../providers/native-media.ts'
import { resolvePrivateMediaUpload } from '../utils/private-media-upload.ts'
import { decodeNativeMedia, nativeMediaKind } from '../video/native-media.ts'

/** Do not infer support from a model ID on an arbitrary OpenAI-compatible gateway. */
export function supportsNativeMedia(provider: LLMProvider, spec: string): boolean {
  if (provider instanceof AggregatedProvider) {
    const { model, provider: id } = parseModelSpec(provider.qualifiedModelId(spec))
    return model === 'gpt-6.3-astra' && !!id && provider.getProvider(id)?.name === 'copilot'
  }
  return provider.name === 'copilot' && spec === 'gpt-6.3-astra'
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
    result.push(await prepareNativeMedia(kind, async (request, abort) => {
      if (await resolvePrivateMediaUpload(root, path) !== file) throw new Error('Media upload is no longer available.')
      return decodeNativeMedia(file, request, abort)
    }, signal))
  }
  return result
}
