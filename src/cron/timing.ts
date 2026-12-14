import { Cron } from 'croner'
import { z } from 'zod'

interface TimingInput {
  schedule: string
  intervalAnchor?: string
  timezone?: string
}

type Interval = { kind: 'interval'; anchor: number; period: number }
type Timing = Interval | { kind: 'cron' | 'legacy-aligned'; pattern: string; timezone: string }
export interface SchedulePreview {
  kind: Timing['kind']
  timezone?: string
  nextRuns: string[]
}
export interface ScheduledTimer {
  stop(): void
  nextRuns(count: number): Date[]
}

const isoInstant = z.string().datetime({ offset: true })
const shorthand = /^every\s+(\d+)([smh])$/i
const milliseconds = { s: 1000, m: 60_000, h: 3_600_000 }

function interval(input: TimingInput): Interval | undefined {
  const parts = shorthand.exec(input.schedule)
  if (!parts || !isoInstant.safeParse(input.intervalAnchor).success) return
  const anchor = Date.parse(input.intervalAnchor!)
  const period = Number(parts[1]) * milliseconds[parts[2].toLowerCase() as keyof typeof milliseconds]
  if (!Number.isSafeInteger(period) || period <= 0 || !Number.isFinite(new Date(anchor + period).getTime())) return
  return { kind: 'interval', anchor, period }
}

/** Also checked on stored jobs and Workflow snapshots, without creating timers. */
export function validTimingFields(input: TimingInput): boolean {
  if (input.timezone !== undefined) {
    // Intl also accepts raw offsets; only named zones apply to wall-clock schedules.
    if (typeof input.timezone !== 'string' || /^[+-]/.test(input.timezone) || /^every\s+/i.test(input.schedule)) return false
    try { new Intl.DateTimeFormat('en', { timeZone: input.timezone }) } catch { return false }
  }
  return input.intervalAnchor === undefined || !!interval(input)
}

export function timing(input: TimingInput, defaultZone: string): Timing {
  if (input.intervalAnchor !== undefined) {
    const elapsed = interval(input)
    if (!elapsed) throw new TypeError('Invalid anchored interval')
    return elapsed
  }
  const parts = shorthand.exec(input.schedule)
  if (!parts) return { kind: 'cron', pattern: input.schedule, timezone: input.timezone ?? defaultZone }
  // Preserve the original UTC field-step semantics for unmarked persisted and host jobs.
  const amount = Number(parts[1])
  if (amount < 1) throw new TypeError('Cron interval must be positive')
  const unit = parts[2].toLowerCase()
  const pattern = unit === 's' ? `*/${amount} * * * * *` : unit === 'm' ? `*/${amount} * * * *` : `0 */${amount} * * *`
  return { kind: 'legacy-aligned', timezone: 'UTC', pattern }
}

export function validateSchedule(input: TimingInput, defaultZone: string): void {
  const plan = timing(input, defaultZone)
  if (plan.kind === 'interval') return
  const cron = new Cron(plan.pattern, { paused: true, timezone: plan.timezone })
  try {
    if (!cron.nextRun()) throw new TypeError('Cron schedule has no future run')
  } finally { cron.stop() }
}

function nextTick({ anchor, period }: Interval, now: number): number {
  return anchor + Math.max(1, Math.floor((now - anchor) / period) + 1) * period
}

export function intervalRuns(first: number, period: number, count: number): Date[] {
  const dates: Date[] = []
  for (let i = 0; i < count; i++) {
    const date = new Date(first + i * period)
    if (!Number.isFinite(date.getTime())) break
    dates.push(date)
  }
  return dates
}

export function startTimer(plan: Timing, fire: () => Promise<void> | undefined): ScheduledTimer {
  if (plan.kind !== 'interval') return new Cron(plan.pattern, { timezone: plan.timezone, protect: true }, fire)
  const elapsed = plan
  let timer: ReturnType<typeof setTimeout>
  function arm(due: number): void {
    // Node clamps larger delays to 1ms. Keep the original deadline across chunks.
    timer = setTimeout(() => {
      const now = Date.now()
      if (now < due) return arm(due)
      // Rearm before dispatch so removal/disable during the handler cancels the new timer.
      // Skip missed periods, and let the service's shared admission guard drop overlaps.
      arm(nextTick(elapsed, now))
      fire()?.catch(error => console.error('[cron]', error))
    }, Math.min(due - Date.now(), 2_147_483_647))
  }
  arm(nextTick(elapsed, Date.now()))
  return {
    stop: () => clearTimeout(timer),
    nextRuns: count => intervalRuns(nextTick(elapsed, Date.now()), elapsed.period, count),
  }
}
