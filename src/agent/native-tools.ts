import type { ChatMessage, LLMResponse, ToolCall } from '../providers/provider.ts'

/** A handler is a one-shot capability, not a name registered for function calls.
 * The provider keeps ownership of opaque wire IDs, order and serialization. */
export interface NativeOperation {
  call: ToolCall
  round?: NonNullable<ChatMessage['video_round']>
  execute(): Promise<{ summary: Record<string, unknown>, output?: unknown }>
}
export interface NativeBatch {
  operations: NativeOperation[]
  reserve?: () => void
  resume(): Promise<NativeBatch | LLMResponse>
}
export type NativeDispatch = (operation: NativeOperation) => Promise<void>

/** Preserve a single usage/abort/transport scope across client-tool continuations.
 * Low-level adapter users without a session run the same bound handlers headlessly. */
export async function runNativeTools(step: NativeBatch | LLMResponse, dispatch: NativeDispatch | undefined, signal?: AbortSignal): Promise<LLMResponse> {
  while ('operations' in step) {
    signal?.throwIfAborted()
    step.reserve?.()
    for (const operation of step.operations) {
      signal?.throwIfAborted()
      if (!dispatch) await operation.execute()
      else {
        let answered = false
        await dispatch({ call: operation.call, round: operation.round, async execute() {
          const result = await operation.execute()
          answered = true
          return result
        } })
        if (!answered) throw new Error('Native tool did not complete; refusing an incomplete continuation.')
      }
    }
    signal?.throwIfAborted()
    step = await step.resume()
  }
  return step
}

export function nativeHistoryCall(id: string | undefined, name: string | undefined): boolean {
  return (name === 'video.metadata' || name === 'video.view') && !!id && /^native_video_[0-9a-f-]{36}$/.test(id)
}
