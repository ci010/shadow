import type { ExecutionRequestV2, JobEventV1, JobStateV1 } from './contracts.ts'
import { isCopyJob } from './copy-job-lifetime.ts'

interface JobEventSource {
  readonly request: Pick<ExecutionRequestV2, 'operation' | 'args'>
  readonly events: JobEventV1[]
  readonly status: { readonly state: JobStateV1 }
  readonly changed: Promise<void>
}

const terminalStates = new Set<JobStateV1>([
  'completed',
  'failed',
  'rejected',
  'expired',
  'cancelled',
])

export function isTerminalJobState(state: JobStateV1): boolean {
  return terminalStates.has(state)
}

export function readJobEvents(
  source: JobEventSource,
  signal: AbortSignal,
  abort: () => void,
): AsyncGenerator<JobEventV1, void> {
  // Execution starts eagerly, so cancellation must work before the first next().
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  return readEvents()

  async function* readEvents(): AsyncGenerator<JobEventV1, void> {
    let cursor = 0
    try {
      while (true) {
        while (cursor < source.events.length) {
          yield structuredClone(source.events[cursor++])
        }
        if (isTerminalJobState(source.status.state)) return
        const changed = source.changed
        if (cursor < source.events.length) continue
        await changed
      }
    } finally {
      signal.removeEventListener('abort', abort)
      if (isCopyJob(source.request.operation) && isTerminalJobState(source.status.state)) {
        source.events.length = 0
        source.request.args = undefined
      }
    }
  }
}
