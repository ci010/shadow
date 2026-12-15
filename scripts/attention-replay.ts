import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { rankAttention, resumeChats } from '../app/src/sidebar-attention.ts'

// Offline single-Project proxy: each opaque conversation is its own direction.
// No profiles, conversation bodies, current Focus labels or future groupings.
const events = z.array(z.object({ sessionId: z.string().min(1), at: z.string().datetime({ offset: true }) }).strict()).max(100_000)
  .parse(JSON.parse(readFileSync(0, 'utf8'))).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
const day = (at: string) => Math.floor(Date.parse(at) / 86_400_000)
const byDay = new Map<number, typeof events>()
for (const event of events) {
  const key = day(event.at)
  const rows = byDay.get(key) ?? []
  rows.push(event)
  byDay.set(key, rows)
}
const seen = new Map<string, { sessionId: string; at: string; days: number }>()
const metric = () => ({ hits: 0, removed: 0, previous: [] as string[] })
const repeat = metric(), resume = metric(), latest = metric()
let targets = 0, checkpoints = 0
for (const [date, rows] of byDay) {
  for (const { sessionId, at } of rows) {
    const prior = seen.get(sessionId)
    seen.set(sessionId, { sessionId, at, days: !prior ? 1 : prior.days + Number(day(prior.at) !== date) })
  }
  if (date < day(events[0]!.at) + 4 || !byDay.has(date + 1)) continue
  const now = (date + 1) * 86_400_000 - 1
  const members = [...seen.values()]
  const directions = members.map(m => ({ id: m.sessionId, title: '', purpose: '', members: [m] }))
  const ranked = rankAttention([{ projectId: 'p', eligible: new Set(seen.keys()), directions }], new Map(), now).map(d => d.id)
  const continued = resumeChats(members.map(m => ({ projectId: 'p', sessionId: m.sessionId, lastUserMessageAt: m.at })), now).map(m => m.sessionId)
  const recent = members.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 4).map(m => m.sessionId)
  const future = new Set(byDay.get(date + 1)!.map(r => r.sessionId).filter(id => seen.has(id)))
  targets += future.size
  checkpoints++
  function score(result: ReturnType<typeof metric>, ids: string[]) {
    result.hits += ids.filter(id => future.has(id)).length
    result.removed += result.previous.filter(id => !ids.includes(id)).length
    result.previous = ids
  }
  score(repeat, ranked); score(resume, continued); score(latest, recent)
}
const aggregate = ({ hits, removed }: ReturnType<typeof metric>) => ({ hits, removed })
console.log(JSON.stringify({ checkpoints, targets, repeat: aggregate(repeat), resume: aggregate(resume), latest: aggregate(latest) }))
