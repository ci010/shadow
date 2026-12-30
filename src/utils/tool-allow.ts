import type { AgentTypeDefinition } from '../agent/types/types.ts'

export function isToolAllowed(agentType: Pick<AgentTypeDefinition, 'allowedTools' | 'blockedTools'>,
  toolName: string, optIn = false
): boolean {
  const matches = (tools: readonly string[]) => tools.includes(toolName)
    || (toolName === 'delegate' && tools.includes('subagent'))
    || (toolName === 'subagent' && tools.includes('delegate'))
  if (agentType.allowedTools) {
    return matches(agentType.allowedTools)
  }
  if (optIn) {
    return false
  }
  if (agentType.blockedTools) {
    return !matches(agentType.blockedTools)
  }
  return true
}

/** Legacy subagent tool grants and blocks covered both delegation modes. */
export function isDelegationToolAllowed(agent: Pick<AgentTypeDefinition, 'allowedTools' | 'blockedTools'>,
  name: 'delegate' | 'subagent' | 'call',
): boolean {
  if (name === 'call' && agent.allowedTools !== undefined) {
    return agent.allowedTools.includes('call') || agent.allowedTools.includes('subagent')
  }
  if (name === 'call' && agent.blockedTools?.includes('subagent')) return false
  return isToolAllowed(agent, name)
}
