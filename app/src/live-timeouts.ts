import { userStorage } from './team.ts'
export const liveTimeoutDefaults = { heartbeat: 45, subscription: 10 } as const
export const liveTimeoutLimits = { heartbeat: [30, 600], subscription: [1, 120] } as const
export type LiveTimeoutKind = keyof typeof liveTimeoutDefaults
export type LiveTimeouts = Record<LiveTimeoutKind, number>
const key = 'shadow.live-timeouts'

export function validLiveTimeout(kind: LiveTimeoutKind, value: unknown): value is number {
  const [min, max] = liveTimeoutLimits[kind]
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

export function readLiveTimeouts(): LiveTimeouts {
  const values: LiveTimeouts = { ...liveTimeoutDefaults }
  try {
    const saved = JSON.parse(userStorage().getItem(key) ?? 'null')
    for (const kind of ['heartbeat', 'subscription'] as const) {
      if (validLiveTimeout(kind, saved?.[kind])) values[kind] = saved[kind]
    }
  } catch { /* Missing or unavailable storage uses defaults. */ }
  return values
}

export function saveLiveTimeouts(values: LiveTimeouts): boolean {
  if (!validLiveTimeout('heartbeat', values.heartbeat) || !validLiveTimeout('subscription', values.subscription)) return false
  try {
    userStorage().setItem(key, JSON.stringify(values))
    return true
  } catch { return false }
}
