import type { FolderRecord } from './folders-client.ts'
import type { ProjectRecord } from './projects.ts'
import type { ConversationSettings } from './session-settings.ts'

export interface FirstMessage {
  text: string
  files: readonly File[]
  folderId?: string
  settings: ConversationSettings
}

export type ComposeTarget = { projectId: string; folder?: FolderRecord }

// A missing explicit destination is never permission to route to the remaining project.
export function resolveComposeTarget(projects: readonly ProjectRecord[], explicit?: ComposeTarget): ComposeTarget | undefined {
  if (!explicit) return projects.length === 1 ? { projectId: projects[0].id } : undefined
  if (!projects.some(project => project.id === explicit.projectId)) return undefined
  if (explicit.folder?.projectId && explicit.folder.projectId !== explicit.projectId) return undefined
  return explicit
}

export function filterComposeProjects(projects: readonly ProjectRecord[], query: string) {
  const term = query.trim().toLowerCase()
  return projects.filter(({ name, id }) => name.toLowerCase().includes(term) || id.toLowerCase().includes(term))
}

// Keep identity, not position, across catalog refreshes. Only user input may pick a replacement.
export function composeCursor(ids: readonly string[], current: string | undefined, step: 1 | -1) {
  if (!ids.length) return undefined
  const index = current ? ids.indexOf(current) : -1
  if (index < 0) return step === 1 ? ids[0] : ids.at(-1)
  return ids[(index + step + ids.length) % ids.length]
}
