import type { Entry, Section } from './attention-brief.ts'

export type HomeRow = { item: Entry; kind: Section }
export type HomeChapter = { id: string; name: string; rows: HomeRow[] }

// Keep only identities between refreshes. A changed, removed or inaccessible
// entry must never be recovered from a previous edition's text.
export type HomeOrder = { id: string; keys: string[] }[]
export function homeOrder(chapters: HomeChapter[]): HomeOrder {
  return chapters.map(({ id, rows }) => ({ id, keys: rows.map(row => row.item.key) }))
}
export function composeHome(rows: HomeRow[], previous: HomeOrder = []): HomeChapter[] {
  const groups = new Map<string, HomeChapter>()
  const projects = new Map(previous.map((p, index) => [p.id, index]))
  const positions = new Map(previous.flatMap(p => p.keys.map((key, index) => [key, index] as const)))
  for (const row of rows) {
    const { projectId: id, project: name } = row.item
    let chapter = groups.get(id)
    if (!chapter) groups.set(id, chapter = { id, name, rows: [] })
    chapter.rows.push(row)
  }
  const chapters = [...groups.values()]
  if (!previous.length) return chapters
  const last = Number.MAX_SAFE_INTEGER
  chapters.sort((a,b) => (projects.get(a.id) ?? last) - (projects.get(b.id) ?? last))
  for (const chapter of chapters) chapter.rows.sort(({item:a}, {item:b}) =>
    Number(b.kind === 'request') - Number(a.kind === 'request') || (positions.get(a.key) ?? last) - (positions.get(b.key) ?? last))
  return chapters
}

export function homeDestination(item: Entry, index: number) {
  const id = item.sessionIds[index - 1]
  return id && item.destinations.find(chat => chat.id === id) || undefined
}
