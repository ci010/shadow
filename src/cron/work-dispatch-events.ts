import type { WorkRecord } from '../initiatives/work-contract.ts'

export type WorkDispatchTrigger = 'event' | 'fallback' | 'startup'

/** Goal revisions cover changes to dependencies and ancestry. Ignore notes, receipts,
 * and the dispatcher's own claims: these do not open a new admission opportunity. */
export function dispatchRelevant(record: WorkRecord, previous?: WorkRecord): boolean {
  if (!previous) return record.assignee === null && !['done', 'cancelled'].includes(record.status)
  if (record.automaticExecution?.stage === 'claimed' && previous.assignee === null) return false
  if (record.status !== previous.status || record.revision !== previous.revision) return true
  if (record.assignee === null && previous.assignee !== null) return true
  return record.status === 'blocked' && (record.manager !== previous.manager || record.assignee !== previous.assignee
    || record.automaticExecution?.stage !== previous.automaticExecution?.stage)
}

/** One trailing wake per burst, bounded even during sustained writes. An existing
 * Cron run consumes prior changes; writes during it set just one dirty bit. */
export class WorkDispatchEvents {
  private timer?: ReturnType<typeof setTimeout>
  private first?: number

  constructor(private busy: () => boolean, private wake: () => void) {}

  request(): void {
    const now = Date.now()
    this.first ??= now
    if (this.busy()) return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.busy()) return
      this.clear()
      this.wake()
    }, Math.max(0, Math.min(2_000, this.first + 10_000 - now)))
    this.timer.unref()
  }

  settled(): void { if (this.first !== undefined) this.request() }

  clear(): boolean {
    const pending = this.first !== undefined
    clearTimeout(this.timer)
    this.timer = undefined
    this.first = undefined
    return pending
  }
}
