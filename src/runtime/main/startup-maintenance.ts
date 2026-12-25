import type { ProjectStartupMaintenance } from '../../projects/runtime.ts'
import type { ProjectScope } from '../../projects/scope.ts'

/** Limit background I/O across Projects, not just inside one index. Neither
 * a long history nor a due daily scan should block the other kind of work.
 * Running work is cancelled and drained by its owning Project services. */
export class StartupMaintenanceQueue {
  private readonly lanes: Array<{
    kind: keyof ProjectStartupMaintenance; limit: number; active: number; pending: Map<ProjectScope, () => Promise<void>>
  }> = [
    { kind: 'stats', limit: 2, active: 0, pending: new Map<ProjectScope, () => Promise<void>>() },
    { kind: 'knowledge', limit: 1, active: 0, pending: new Map<ProjectScope, () => Promise<void>>() },
  ]
  private opened = false
  private closed = false
  private scheduled?: NodeJS.Immediate

  constructor(private readonly current: (scope: ProjectScope) => boolean) {}

  enqueue(scope: ProjectScope, tasks: ProjectStartupMaintenance) {
    if (this.closed) return
    for (const lane of this.lanes) lane.pending.set(scope, tasks[lane.kind])
    this.schedule()
  }

  remove(scope: ProjectScope) {
    for (const lane of this.lanes) lane.pending.delete(scope)
  }

  open() { this.opened = true; this.schedule() }

  close() {
    this.closed = true
    clearImmediate(this.scheduled)
    this.scheduled = undefined
    for (const lane of this.lanes) lane.pending.clear()
  }

  private schedule() {
    if (this.closed || !this.opened || this.scheduled) return
    if (!this.lanes.some(lane => lane.pending.size && lane.active < lane.limit)) return
    this.scheduled = setImmediate(() => {
      this.scheduled = undefined
      for (const lane of this.lanes) {
        for (const [scope, run] of lane.pending) {
          if (lane.active >= lane.limit) break
          lane.pending.delete(scope)
          if (scope.closed || !this.current(scope)) continue
          lane.active++
          void scope.run(async () => {
            try { await run() }
            catch (error) { console.error(`[${lane.kind}] Startup maintenance failed`, error) }
            finally { lane.active--; this.schedule() }
          })
        }
      }
    })
  }
}
