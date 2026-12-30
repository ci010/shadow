import { join } from 'node:path'
import { appDataPaths, projectDataPaths } from '../utils/data-paths.ts'

export const DEFAULT_PROJECT_ID = 'default'

export interface ProjectRecord {
  id: string
  name: string
  createdAt: string
}

export interface SessionRef {
  projectId: string
  sessionId: string
}

export const PROJECT_ID_LIMIT = 32

export function isProjectId(id: unknown): id is string {
  if (typeof id !== 'string') return false
  // Keep the original catalog's UUID acceptance rule; never rewrite old IDs.
  if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(id)) return true
  return [...id].length <= PROJECT_ID_LIMIT && id === id.toLowerCase() && id === id.normalize('NFC') &&
    /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u.test(id) &&
    !/^(?:constructor|prototype|con|prn|aux|nul|(?:com|lpt)[0-9¹²³])$/.test(id)
}

export function projectPaths(hostHome: string, projectId: string) {
  if (!isProjectId(projectId)) {
    throw new TypeError('Invalid project ID')
  }
  const root = join(appDataPaths(hostHome).projects, projectId)
  return { root, home: root, configPath: join(projectDataPaths(root).config, 'project.json') }
}

export function projectBasePath(projectId: string): string {
  return `/projects/${encodeURIComponent(projectId)}/`
}
