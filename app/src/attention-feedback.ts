// Device-only, per host and Project. Never serialize a row key, session, request,
// title or transcript. Votes are actions, not a durable preference about a chat.
import { hostBase } from './api-url.ts'

export const sources = ['recent', 'suggestions'] as const
export type Source = typeof sources[number]
export type Vote = 'up' | 'down'
export type Correction = 'pin' | 'unpin' | 'hide' | 'restore' | 'rename'
const counts = () => ({ seen: 0, opened: 0, resumed: 0, up: 0, down: 0 })
const totals = () => ({ recent: counts(), suggestions: counts(), pin: 0, unpin: 0, hide: 0, restore: 0, rename: 0 })
type Totals = ReturnType<typeof totals>
type LocalData = { enabled: boolean; days: Record<number, Totals> }
export const utcDay = (time: number) => Math.floor(time / 86_400_000)
export const feedbackKey = (base: string, project: string) => `shadow:attention-feedback:v1:${JSON.stringify([hostBase(base), project])}`

function validCounts(value: unknown, shape: object): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== Object.keys(shape).length) return false
  return Object.entries(shape).every(([key, sample]) => {
    const n = (value as Record<string, unknown>)[key]
    return typeof sample === 'number' ? typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n < 1e9 : validCounts(n, sample)
  })
}

function parseFeedback(raw: string | null, today: number, enabled: boolean): LocalData {
  const result: LocalData = { enabled, days: {} }
  if (raw === null) return result
  const data = JSON.parse(raw)
  if (!data || !data.days || typeof data.days !== 'object' || Array.isArray(data.days)) throw Error('Invalid attention counters')
  for (let i = today - 6; i <= today; i++) {
    const day = data.days[i]
    if (day === undefined) continue
    if (!validCounts(day, totals())) throw Error('Invalid attention day')
    result.days[i] = day
  }
  return result
}

export function summarize(data: LocalData) {
  const sum = totals()
  for (const day of Object.values(data.days)) {
    for (const source of sources) {
      for (const key of Object.keys(sum[source]) as (keyof ReturnType<typeof counts>)[]) sum[source][key] += day[source][key]
    }
    for (const field of ['pin', 'unpin', 'hide', 'restore', 'rename'] as const) sum[field] += day[field]
  }
  return sum
}

export class LocalFeedback {
  private votes = new Map<string, { day: number; value: Vote }>()
  private impressions = new Map<string, number>()
  data: LocalData = { enabled: false, days: {} }
  failed = false
  constructor(readonly key: string, private storage: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = () => localStorage,
    private clock = Date.now) { this.refresh() }

  // Counters can never restore consent, even on clients without Web Locks.
  get consentKey() { return `${this.key}:opt-in` }
  private read(raw: string | null) {
    return parseFeedback(raw, utcDay(this.clock()), this.storage().getItem(this.consentKey) === 'yes')
  }
  private async serialize(operation: () => void) {
    try {
      if (globalThis.navigator?.locks) await navigator.locks.request(this.key, operation)
      else operation()
    } catch { this.failed = true }
  }
  refresh(cleared = false) {
    if (cleared) { this.votes.clear(); this.impressions.clear() }
    try {
      const raw = this.storage().getItem(this.key)
      this.data = this.read(raw)
      this.failed = false
      const pruned = JSON.stringify({ days: this.data.days })
      if (raw && pruned !== raw) void this.serialize(() => {
        if (this.storage().getItem(this.key) === raw) this.storage().setItem(this.key, pruned)
      })
    } catch { this.data = { enabled: false, days: {} }; this.failed = true }
  }
  private update(write: (data: LocalData, day: number) => void, after?: () => void, explicit = false) {
    return this.serialize(() => {
      const data = this.read(this.storage().getItem(this.key))
      if (!explicit && !data.enabled) { this.data = data; return }
      write(data, utcDay(this.clock()))
      this.storage().setItem(this.key, JSON.stringify({ days: data.days }))
      after?.()
      this.data = data
      this.failed = false
    })
  }
  clear() {
    return this.serialize(() => {
      this.storage().removeItem(this.consentKey)
      this.storage().removeItem(this.key)
      this.refresh(true)
    })
  }
  setEnabled(on: boolean) {
    return this.serialize(() => {
      if (on) this.storage().setItem(this.consentKey, 'yes')
      else this.storage().removeItem(this.consentKey)
      this.impressions.clear()
      this.refresh()
    })
  }
  correct(action: Correction) {
    if (this.data.enabled) void this.update((data, day) => { (data.days[day] ??= totals())[action]++ })
  }
  record(source: Source, action: 'seen' | 'opened' | 'resumed', key: string) {
    if (!this.data.enabled) return
    const token = `${source}:${key}`, now = this.clock()
    if (action === 'seen' && now - (this.impressions.get(token) ?? -Infinity) < 30 * 60_000) return
    void this.update((data, day) => { (data.days[day] ??= totals())[source][action]++ }, () => {
      if (action !== 'seen') return
      this.impressions.set(token, now)
      for (const [id, at] of this.impressions) if (now - at >= 30 * 60_000) this.impressions.delete(id)
    })
  }
  vote(source: Source, key: string) {
    const choice = this.votes.get(`${source}:${key}`)
    return choice && this.data.days[choice.day] ? choice.value : undefined
  }
  rate(source: Source, key: string, value: Vote) {
    const token = `${source}:${key}`
    let next: { day: number; value: Vote } | undefined
    return this.update((data, day) => {
      const before = this.votes.get(token)
      const prior = before && data.days[before.day]?.[source]
      if (before && prior && prior[before.value]) prior[before.value]--
      if (!prior || before?.value !== value) {
        const row = data.days[day] ??= totals()
        row[source][value]++
        next = { day, value }
      }
    }, () => { if (next) this.votes.set(token, next); else this.votes.delete(token) }, true)
  }
}

// One short-lived journey in this renderer. Only a local composer send whose
// admission ID appears in the host's persisted history can complete it.
type Journey = { base: string; project: string; session: string; expires: number; complete: () => void; requests: Set<string>; history?: Set<string> }
let active: Journey | undefined
let expiry: ReturnType<typeof setTimeout> | undefined
export function stopJourney() {
  clearTimeout(expiry)
  active = undefined
}
export function startJourney(base: string, project: string, session: string, complete: () => void) {
  stopJourney()
  const ttl = 10 * 60_000
  active = { base: hostBase(base), project, session, expires: Date.now() + ttl, complete, requests: new Set() }
  expiry = setTimeout(stopJourney, ttl)
}
function current(base: string, project: string, session: string) {
  if (active && active.expires > Date.now() && active.project === project && active.session === session && active.base === hostBase(base)) return active
}
function confirm(journey: Journey, id: string) {
  if (journey !== active || journey.expires <= Date.now() || !journey.requests.has(id) || !journey.history?.has(id)) return
  stopJourney()
  journey.complete()
}
export function attentionSubmission(base: string, project: string, session: string) {
  const journey = current(base, project, session)
  if (!journey) return
  journey.history ??= new Set()
  return (id: string) => {
    if (active !== journey) return
    journey.requests.add(id)
    confirm(journey, id)
  }
}
export function attentionHistory(base: string, project: string, session: string, rows: { role: string; requestId?: string }[]) {
  const journey = current(base, project, session)
  if (!journey?.history) return
  // A live snapshot can precede the POST receipt. Retain only a small tail
  // after a local submission started, never inspect earlier visits on open.
  journey.history.clear()
  for (let i = rows.length - 1; i >= 0 && journey.history.size < 8; i--) {
    const row = rows[i]!
    if (row.role !== 'user' || !row.requestId) continue
    journey.history.add(row.requestId)
    confirm(journey, row.requestId)
    if (!active) return
  }
}
