import type { AgentTypeDefinition } from './types.ts'
import { parseFrontmatter } from '../../utils/frontmatter.ts'
import { isReasoningEffort } from '../llm-config.ts'
import { parseExecutionMode } from '../../sessions/execution-mode.ts'
import { ScriptImportsSchema } from '../../script-runtime/module-policy.ts'
import { expandToolSets, isBuiltinToolSet } from '../../tools/toolset.ts'

/**
 * Parse an AGENT.md file into an AgentTypeDefinition.
 * Understands optional YAML frontmatter between `---` fences.
 */
export function parseAgentFile(
  content: string,
  fallbackName: string,
  dirPath: string,
): AgentTypeDefinition {
  const { frontmatter: fm, body } = parseFrontmatter(content)

  if (Object.keys(fm).length === 0 && body === content.replace(/\r\n/g, '\n')) {
    return {
      name: fallbackName,
      description: content.slice(0, 200),
      prompt: content,
      definitionMarkdown: content,
      defaultMode: 'session',
      source: 'workspace',
      dirPath,
    }
  }

  if (fm.ephemeral !== undefined) {
    if (typeof fm.ephemeral !== 'boolean') {
      throw new TypeError(`Agent "${fallbackName}": legacy ephemeral must be a boolean.`)
    }
    if (fm.defaultMode !== undefined) {
      throw new TypeError(`Agent "${fallbackName}": use defaultMode without legacy ephemeral.`)
    }
    console.warn(`[agent-types] "${fallbackName}" uses deprecated ephemeral; replace it with defaultMode: ${fm.ephemeral ? 'task' : 'session'}.`)
  }

  const toolsets = toStringArray(fm.toolsets)
  if (toolsets) {
    for (const id of toolsets) {
      if (!isBuiltinToolSet(id)) {
        throw new TypeError(`Agent "${fallbackName}": unknown toolset "${id}".`)
      }
    }
  }
  const explicitAllowed = toStringArray(fm.allowedTools)
  const blockedTools = toStringArray(fm.blockedTools)
  const allowedTools = explicitAllowed !== undefined
    ? toolsets ? [...new Set([...expandToolSets(toolsets), ...explicitAllowed])] : explicitAllowed
    : toolsets && !fm.root && blockedTools === undefined
      ? expandToolSets(toolsets)
      : undefined

  return {
    name: typeof fm.name === 'string' ? fm.name : fallbackName,
    description: typeof fm.description === 'string' ? fm.description : '',
    prompt: body,
    definitionMarkdown: content,
    allowedTools,
    blockedTools,
    toolsets,
    allowedModules: fm.allowedModules === undefined ? undefined : ScriptImportsSchema.parse(fm.allowedModules),
    defaultMode: fm.defaultMode === undefined
      ? fm.ephemeral === true ? 'task' : 'session'
      : parseExecutionMode(fm.defaultMode),
    skills: typeof fm.skills === 'boolean' ? fm.skills : undefined,
    soul: typeof fm.soul === 'boolean' ? fm.soul : fm.ephemeral === true ? false : undefined,
    root: typeof fm.root === 'boolean' ? fm.root : undefined,
    source: 'workspace',
    dirPath,
    model: typeof fm.model === 'string' ? fm.model : undefined,
    temperature: typeof fm.temperature === 'number' ? fm.temperature : undefined,
    maxTokens: typeof fm.maxTokens === 'number' ? fm.maxTokens : undefined,
    thinking: fm.thinking && typeof fm.thinking === 'object' && 'type' in fm.thinking
      ? fm.thinking as { type: 'enabled' | 'disabled' }
      : undefined,
    reasoningEffort: isReasoningEffort(fm.reasoningEffort)
      ? fm.reasoningEffort
      : undefined,
  }
}

/** Coerce a YAML value (string[] or comma-separated string) into string[] | undefined. */
function toStringArray(val: unknown): string[] | undefined {
  if (Array.isArray(val)) return val.map(String).filter(Boolean)
  if (typeof val === 'string' && val) {
    return val.replace(/[\[\]]/g, '').split(',').map((t) => t.trim()).filter(Boolean)
  }
  return undefined
}
