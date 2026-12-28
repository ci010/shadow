import { hostBase } from './api-url.ts'
import type { Entry, Section } from './attention-brief.ts'

export type CanvasRow = { item: Entry; kind: Section }
export interface Rect { x: number; y: number; width: number; height: number }
export type CanvasCard = CanvasRow & Rect & { slot: number }
export interface Island extends Rect {
  id: string; projectId: string; name: string; cards: CanvasCard[]; index: number; total: number
}
export const layoutKey = (base: string) => `shadow:attention-layout:1:${hostBase(base)}`
// Only identities and addresses survive a reload. Never cache titles, sources,
// excerpts or draft text in the layout, or use it to reconstruct visible entries.
export type Locations = Map<string, number>
export type Places = { islands: Locations; cards: Locations }
const limit = 4096
export function parsePlaces(raw: string | null): Places {
  const valid = (pairs: unknown): Locations => {
    const map = new Map<string, number>()
    if (Array.isArray(pairs)) for (const pair of pairs.slice(0, limit)) {
      if (!Array.isArray(pair) || pair.length !== 2) continue
      const [key, slot] = pair
      if (typeof key !== 'string' || key.length > 2048 || !Number.isInteger(slot) || slot < 0 || slot >= limit) continue
      try {
        const id = JSON.parse(key)
        if (Array.isArray(id) && id.length === 2 && typeof id[0] === 'string' && (typeof id[1] === 'string' || Number.isInteger(id[1]))) map.set(key, slot)
      } catch { /* Ignore one invalid address, not the rest of the layout. */ }
    }
    return map
  }
  const value = JSON.parse(raw ?? 'null')
  return { islands: valid(value?.islands), cards: valid(value?.cards) }
}
export function encodePlaces(places: Places) {
  return JSON.stringify({ islands: [...places.islands].slice(0, limit), cards: [...places.cards].slice(0, limit) })
}

/** Reserve surviving positions before allocating holes. Rankings seed new
 * cards only. A removed item can leave a hole without shifting its neighbours. */
function allocate(keys: string[], previous: Locations) {
  const next: Locations = new Map(), taken = new Set<number>()
  for (const key of keys) {
    const slot = previous.get(key)
    if (slot === undefined || taken.has(slot)) continue
    next.set(key, slot); taken.add(slot)
  }
  let slot = 0
  for (const key of keys) if (!next.has(key)) {
    while (taken.has(slot)) slot++
    next.set(key, slot++)
  }
  return next
}
const sizes: Rect[] = [
  { x: 349, y: 92, width: 376, height: 270 },
  { x: 32, y: 57, width: 258, height: 173 },
  { x: 72, y: 253, width: 240, height: 157 },
]
// Grow in square shells, without changing the stride when more Projects join.
function origin(slot: number) {
  const side = Math.floor(Math.sqrt(slot)), offset = slot - side * side
  const col = offset < side ? offset : side
  const row = offset < side ? side : offset - side
  return { x: col * 808, y: row * 488 }
}
export function arrange(rows: CanvasRow[], previous: Places, reserved = new Set<string>()) {
  const projects = new Map<string, CanvasRow[]>()
  for (const row of rows) {
    const id = row.item.projectId
    if (!projects.has(id)) projects.set(id, [])
    projects.get(id)!.push(row)
  }
  // Reserve reviewed/snoozed entries already seen on this canvas, and slots
  // belonging to temporarily unavailable Projects. Never render these records.
  const held = new Map<string, string[]>()
  for (const key of reserved) {
    if (!previous.cards.has(key)) continue
    const project = JSON.parse(key)[0] as string
    if (!held.has(project)) held.set(project, [])
    held.get(project)!.push(key)
    if (!projects.has(project)) projects.set(project, [])
  }
  const reservedIslands = new Set<string>()
  const islands: Island[] = [], cards: Locations = new Map()
  const batches: Island[][] = []
  for (const [projectId, members] of projects) {
    const positions = allocate([...members.map(row => row.item.key), ...(held.get(projectId) ?? [])], previous.cards)
    for (const [key, slot] of positions) {
      cards.set(key, slot)
      if (reserved.has(key)) reservedIslands.add(JSON.stringify([projectId, Math.floor(slot / sizes.length)]))
    }
    const chunks = new Map<number, CanvasCard[]>()
    for (const row of members) {
      const slot = positions.get(row.item.key)!
      const chunk = Math.floor(slot / sizes.length)
      if (!chunks.has(chunk)) chunks.set(chunk, [])
      chunks.get(chunk)!.push({ ...row, slot, ...sizes[slot % sizes.length]! })
    }
    const ordered = [...chunks.keys()].sort((a,b) => a - b)
    ordered.forEach((chunk, index) => {
      const group = chunks.get(chunk)!
      const island = { id: JSON.stringify([projectId, chunk]), projectId, name: members[0]!.item.project,
        x: 0, y: 0, width: 760, height: 440, cards: group, index, total: ordered.length }
      ;(batches[index] ??= []).push(island)
    })
  }
  // First island of each Project before subsequent islands of a large Project.
  const ordered = batches.flat()
  const slots = allocate([...new Set([...ordered.map(i => i.id), ...reservedIslands])], previous.islands)
  for (const island of ordered) {
    const point = origin(slots.get(island.id)!)
    islands.push({ ...island, ...point })
  }
  return { islands, places: { islands: slots, cards } }
}
export function related(a: Entry, b: Entry) {
  return a.projectId === b.projectId && a.key !== b.key && a.sessionIds.some(id => b.sessionIds.includes(id))
}
