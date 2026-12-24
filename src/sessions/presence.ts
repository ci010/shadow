import { z } from 'zod'

/** No input contents, wall-clock timestamps or caller-supplied user identities. */
export const presenceReportSchema = z.object({
  clientId: z.string().uuid(),
  visible: z.boolean(), focused: z.boolean(),
  interactionAgeMs: z.number().int().min(0).max(86_400_000).nullable(),
  system: z.object({
    idleSeconds: z.number().int().min(0), locked: z.boolean().nullable(),
    display: z.enum(['attached', 'headless', 'unknown']).optional(),
  }).strict().nullable(),
}).strict()
export type PresenceReport = z.infer<typeof presenceReportSchema>
export type PresenceState = 'active' | 'away' | 'unknown'
export type PresenceSource = { user: string; nodeId: string; bindingId: string }
export type DeviceOccupancy = {
  state: 'active' | 'idle' | 'locked' | 'unknown'
  occupiedBy: string[]
  display: 'attached' | 'headless' | 'unknown'
  observedAt?: string
}
type DeviceSample = PresenceSource & { received: number; report: PresenceReport }
const MAX_DEVICE_SAMPLES = 2048

export class UserPresence {
  private devices = new Map<string, DeviceSample>()
  private users = new Map<string, Map<string, { report: PresenceReport; received: number }>>()
  private truncated = new Set<string>()
  constructor(private now = Date.now, readonly freshnessMs = 45_000, readonly idleMs = 120_000,
    private resolveSource?: (request: Request) => PresenceSource | undefined) {}

  reportFrom(request: Request, value: PresenceReport, fallbackUser: string): void {
    const report = presenceReportSchema.parse(value)
    const source = this.resolveSource?.(request)
    const received = this.now()
    if (!source) return this.record(fallbackUser, report, received)
    const { user, nodeId, bindingId } = source
    this.record(`web:team:${user}`, report, received)
    if (bindingId === 'main') this.record('web:web-user', report, received)

    // A window keeps its key across HTTP fallback and socket reconnection. A failed
    // native read withdraws that window's previous evidence; web-only input never
    // establishes activity on a machine.
    const key = JSON.stringify([user, nodeId, bindingId, report.clientId])
    this.devices.delete(key)
    if (!report.system) return
    if (this.devices.size >= MAX_DEVICE_SAMPLES) this.devices.delete(this.devices.keys().next().value!)
    this.devices.set(key, { user, nodeId, bindingId, report, received })
  }

  occupancy(source: PresenceSource): DeviceOccupancy {
    const now = this.now()
    let latest: DeviceSample | undefined
    let interacted = false
    for (const [key, sample] of this.devices) {
      const age = now - sample.received
      if (age < 0 || age >= this.freshnessMs) { this.devices.delete(key); continue }
      if (sample.user !== source.user || sample.nodeId !== source.nodeId || sample.bindingId !== source.bindingId) continue
      // Windows share OS state, but each has its own interaction history. The
      // newest OS reading (including lock) supersedes earlier window readings.
      latest = sample
      const r = sample.report
      if (!r.system?.locked && r.visible && r.focused && r.interactionAgeMs !== null && r.interactionAgeMs + age < this.idleMs) {
        interacted = true
      }
    }
    if (!latest) return { state: 'unknown', occupiedBy: [], display: 'unknown' }
    const system = latest.report.system!
    const active = system.idleSeconds * 1000 + (now - latest.received) < this.idleMs
    const state = system.locked ? 'locked' : active || interacted ? 'active' : 'idle'
    return { state, occupiedBy: state === 'active' && interacted ? [source.user] : [],
      display: system.display ?? 'unknown', observedAt: new Date(latest.received).toISOString() }
  }

  report(user: string, value: unknown): void {
    this.record(user, presenceReportSchema.parse(value), this.now())
  }
  private record(user: string, report: PresenceReport, received: number): void {
    let clients = this.users.get(user)
    if (!clients) this.users.set(user, clients = new Map())
    // Forgetting a client must never turn incomplete evidence into all-away.
    if (!clients.has(report.clientId) && clients.size >= 128) {
      clients.delete(clients.keys().next().value!)
      this.truncated.add(user)
    }
    clients.set(report.clientId, { report, received })
  }
  state(user: string): PresenceState {
    const clients = this.users.get(user)
    if (!clients?.size) return 'unknown'
    let unknown = this.truncated.has(user)
    for (const { report: r, received } of clients.values()) {
      const age = this.now() - received
      if (age < 0 || age > this.freshnessMs) { unknown = true; continue }
      if (r.system?.locked === true) continue
      if (r.system && r.system.idleSeconds * 1000 + age < this.idleMs) return 'active'
      if (r.visible && r.focused && r.interactionAgeMs !== null && r.interactionAgeMs + age < this.idleMs) return 'active'
      // Hidden/unfocused Web is NOT proof that the human is away.
      if (!r.system || r.system.locked === null) unknown = true
    }
    return unknown ? 'unknown' : 'away'
  }
}

export interface UserWaitPolicy { timeoutMs: number | null; awayGraceMs: number }
export function resolveUserWaitPolicy(session: { timeoutMs: number | null } | undefined,
  global: { timeoutMs: number | null } | undefined,
  unattended: UserWaitPolicy = { timeoutMs: 600_000, awayGraceMs: 30_000 }): UserWaitPolicy {
  const configured = session ?? global
  return { ...unattended, timeoutMs: configured ? configured.timeoutMs : unattended.timeoutMs }
}
/** Polling lives exclusively on the backend. Activity never extends the fixed deadline. */
export function watchUserWait(policy: UserWaitPolicy, state: () => PresenceState, expired: () => void,
  now = Date.now): () => void {
  if (policy.timeoutMs === null) return () => {}
  const deadline = now() + policy.timeoutMs
  let awaySince: number | undefined
  const tick = () => {
    const time = now()
    if (state() === 'away') awaySince ??= time
    else awaySince = undefined
    if (time >= deadline || awaySince !== undefined && time - awaySince >= policy.awayGraceMs) {
      clearInterval(timer)
      expired()
    }
  }
  const timer = setInterval(tick, Math.min(1000, policy.timeoutMs, Math.max(1, policy.awayGraceMs)))
  tick()
  return () => clearInterval(timer)
}
