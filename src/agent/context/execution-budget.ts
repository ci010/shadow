import { createHash } from 'node:crypto'

export const SESSION_ITERATION_LIMIT = 1000

const progressGuard = Symbol('host progress guard')

/** A symbol survives the manager's object spread, never editable cron JSON.
 * These are emergency ceilings, not a normal target for a batch. */
export function progressLimits(allowedTools: readonly string[]) {
  return { allowedTools, [progressGuard]: true, inferenceRequests: 128, toolCalls: 384, argumentBytes: 1_048_576 } as const
}

/** Host-only policy: null explicitly disables aggregate budgets, not the allowlist. */
export type TrustedExecutionLimits = {
  allowedTools: readonly string[]
  [progressGuard]?: true
  onStall?: (reason: 'repeated' | 'failed') => void
} & (
  | { inferenceRequests: number; toolCalls: number; argumentBytes: number }
  | { inferenceRequests: null; toolCalls?: never; argumentBytes?: never }
)

export function hasProgressGuard(limits: TrustedExecutionLimits): boolean { return !!limits[progressGuard] }

export interface AutomationBudget {
  maxInferenceRequests?: number
  maxToolCalls?: number
  onExhausted?: (kind: 'inference request' | 'tool') => void
}

/** One vote per completed inference, not per parallel tool call. Keep only
 * digests; a changed result for the same invocation is new evidence. */
export class ExecutionProgress {
  private readonly seen = new Set<string>()
  private advanced = false
  private failed = false
  private stalled = 0
  reason?: 'no_progress:failed' | 'no_progress:repeated'

  constructor(private readonly onStall?: (reason: 'repeated' | 'failed') => void) {}

  observe(invocation: string, output: string, failed: boolean): void {
    if (failed) {
      this.failed = true
      return
    }
    // Generated spill addresses change on every call, even for the same preview.
    const stable = output.replace(/\nFull output saved to: v:output\/tool-result-[\w-]+\.txt\nUse read with path=.*$/, '')
    const key = createHash('sha256').update(invocation).update(stable).digest('hex')
    if (!this.seen.has(key)) this.advanced = true
    this.seen.add(key)
  }

  endRound(): void {
    this.stalled = this.advanced ? 0 : this.stalled + 1
    if (this.stalled >= 3 && !this.reason) {
      const reason = this.failed ? 'failed' : 'repeated'
      this.reason = `no_progress:${reason}`
      this.onStall?.(reason)
    }
    this.failed = this.advanced = false
  }
}

export class InferenceBudget {
  private used = 0

  constructor(private readonly limit: number | null = SESSION_ITERATION_LIMIT) {
    if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1)) throw new RangeError('Invalid inference budget')
  }

  get remaining(): number | undefined { return this.limit === null ? undefined : this.limit - this.used }

  get hasRemaining(): boolean { return this.limit === null || this.used < this.limit }

  take(reserve = 0): void {
    if (!Number.isSafeInteger(reserve) || reserve < 0) throw new RangeError('Invalid inference reservation')
    if (this.limit === null) return
    if (this.limit - this.used <= reserve) throw new Error('Inference budget exhausted; nested infer must leave one request for the parent.')
    this.used++
  }
}
