import { readFileSync, readdirSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { BUILTIN_SKILLS_DIR } from '../skills/builtins.ts'
import { parseSkillFile } from '../skills/parse.ts'

/** Host-owned builtin instructions only. Never resolves mutable Project overrides,
 * registers declarations, imports code, or consults the BOT's selected tool bundle. */
export function instructionSkills(platform: string) {
  const names = ['bot-sdk', ...(['qq', 'discord'].includes(platform) ? [`${platform}-api`] : [])]
  const documents = new Map<string, string>()
  const metadata = names.map(name => {
    const dir = join(BUILTIN_SKILLS_DIR, name)
    const content = readFileSync(join(dir, 'SKILL.md'), 'utf8')
    const { meta } = parseSkillFile(content, name)
    if (meta.tools || meta.toolsError) throw new Error(`Host instruction skill ${name} must not declare tools`)
    const root = `v:skills/${name}`
    documents.set(root, content)
    const collect = (directory: string, prefix: string) => {
      for (const entry of readdirSync(directory)) {
        if (entry.startsWith('.')) continue
        const file = join(directory, entry), info = lstatSync(file)
        if (info.isSymbolicLink()) throw new Error('Host instruction resources must not be symlinks')
        if (info.isDirectory()) collect(file, `${prefix}/${entry}`)
        else if (info.isFile()) documents.set(`${prefix}/${entry}`, readFileSync(file, 'utf8'))
      }
    }
    collect(dir, root)
    return `${meta.name}: ${meta.description} Read ${root}.`
  })
  const hint = '## Built-in instruction-only Skills\n' + metadata.join('\n') + '\nUse the existing read tool only if provided; otherwise report that limitation. Reading instructions or resources activates no tools and grants no permissions.'
  documents.set('v:skills', hint)
  return { documents, hint }
}
