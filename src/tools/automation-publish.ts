import type { SessionState } from '../sessions/session-store.ts'
import type { ExecutionContext } from './context.ts'
import type { Tool, ToolParameters } from './tool.ts'

/** Only the original, host-created cron execution owns this result card. */
export function cronAttention(state: SessionState) {
  const { automation, statePersistence: policy } = state
  if (state.mode !== 'task' || state.parent || state.parentSessionId || state.parentToolCallId
    || policy?.kind !== 'fresh-automation' || policy.version !== 1 || policy.jobId !== automation?.jobId
    || automation?.contextMode !== 'fresh' || automation.legacy || automation.config?.source !== 'cron'
    || state.sessionId !== `cron:${automation.runId}` || state.executionId !== state.sessionId) return
  return automation.config.attention
}

export const PUBLICATION_ACCEPTED = 'Final result accepted.'

export class AutomationPublishTool implements Tool {
  readonly name = 'automation_publish'
  readonly supportsLayerFSWorkdir = true
  readonly supportsRemoteWorkdir = true
  readonly parameters: ToolParameters = {
    type: 'object', properties: { content: { type: 'string', description: 'Complete final reply for this run.' } },
    required: ['content'], additionalProperties: false,
  }
  readonly description: string
  constructor(criteria?: string) {
    this.description = 'Finish this automation and flag its final reply for attention. Call alone, directly, only when the result merits attention. Otherwise finish with an ordinary final reply, which stays quiet.'
      + (criteria ? ` Attention criteria: ${criteria}` : '')
  }

  async execute(args: Record<string, unknown>, context: ExecutionContext): Promise<string> {
    if (!context.stageAutomationReply || context.toolCallName !== this.name || !context.soleDirectToolCall
      || context.scriptInvocation || context.javascriptInvocation || context.recoveringToolCall || context.deferredCalls?.size) {
      throw new Error('Call automation_publish alone and directly after collecting all deferred calls.')
    }
    if (!args || !Object.hasOwn(args, 'content') || Object.keys(args).length !== 1
      || typeof args.content !== 'string' || !args.content.trim()) throw new Error('Expected only a nonempty content string.')
    context.stageAutomationReply(args.content)
    return PUBLICATION_ACCEPTED
  }
}
