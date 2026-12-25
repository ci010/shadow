import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readdir, readFile } from 'node:fs/promises'
import { parseAgentFile } from './parse.ts'
import type { AgentTypeDefinition } from './types.ts'

const BUILTIN_AGENTS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  './builtin',
)

export async function getBuiltinAgentTypes(): Promise<AgentTypeDefinition[]> {
  const types: AgentTypeDefinition[] = []
  const entries = (await readdir(BUILTIN_AGENTS_DIR, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
  // Only overlap bundled files. Keep validation and registration order stable.
  for (let i = 0; i < entries.length; i += 8) {
    const batch = entries.slice(i, i + 8)
    const reads = await Promise.allSettled(batch.map(entry => readFile(join(BUILTIN_AGENTS_DIR, entry.name, 'AGENT.md'), 'utf8')))
    for (const [index, read] of reads.entries()) {
      if (read.status === 'rejected') throw read.reason
      const name = batch[index]!.name
      const def = parseAgentFile(read.value, name, join(BUILTIN_AGENTS_DIR, name))
      def.source = 'builtin'
      types.push(def)
    }
  }
  return types
}

/** Historical definitions are resolution-only, not independent active Agent sources. */
export async function getRetiredBuiltinGeneralTypes(general: AgentTypeDefinition): Promise<AgentTypeDefinition[]> {
  const legacy = parseAgentFile(await readFile(new URL('./retired-general-legacy.md', import.meta.url), 'utf8'), 'general-legacy', dirname(BUILTIN_AGENTS_DIR))
  return [
    { ...general, name: 'general-v2', description: 'Historical General V2 definition', dirPath: undefined },
    { ...legacy, source: 'builtin', dirPath: undefined },
  ]
}
