import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Skill } from './loader.ts'
import { scanSkillsDirectory } from './parse.ts'

/**
 * Built-in skills ship with the application source under `src/skills/builtin/`.
 * They are always available regardless of workspace, and can be shadowed by a
 * workspace skill of the same name.
 */
const BUILTIN_SKILLS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  './builtin',
)

let pendingScan: Promise<Map<string, Skill>> | undefined

/** Share only overlapping reads, never a settled (possibly partial) scan. */
export async function getBuiltinSkills(): Promise<Map<string, Skill>> {
  pendingScan ??= scanSkillsDirectory(BUILTIN_SKILLS_DIR, 'builtin').finally(() => {
    pendingScan = undefined
  })
  // Managers expose mutable Skill objects, including nested tool declarations.
  return structuredClone(await pendingScan)
}

export { BUILTIN_SKILLS_DIR }
