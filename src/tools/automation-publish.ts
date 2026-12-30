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

export interface ExecutionReport {
  content: string
  success: boolean
  attention?: boolean
}

/** An accepted negative result, not a provider or transport failure. */
export class ReportFailure extends Error {
  override name = 'ReportFailure'
}

export class AutomationPublishTool implements Tool {
  readonly name = 'report'
  readonly supportsLayerFSWorkdir = true
  readonly supportsRemoteWorkdir = true
  readonly parameters: ToolParameters = {
    type: 'object', properties: {
      content: { type: 'string', description: 'Complete final result, or the reason for failure.' },
      success: { type: 'boolean', description: 'Defaults to true. Set false to finish as failed without retry.' },
      attention: { type: 'boolean', description: 'Only for auto-attention automations. Set true to flag this result; otherwise quiet.' },
    },
    required: ['content'], additionalProperties: false,
  }
  readonly description = 'Submit the final result of this task or automation. In persistent conversations use only for the active delegated input, never ordinary chat. Call alone and directly after collecting deferred calls. Acceptance ends execution; it does not grant review approval.'

  // Legacy factory signature. Run-specific criteria belong in the task input, not the cached tool list.
  constructor(_criteria?: string) {}

  async execute(args: Record<string, unknown>, context: ExecutionContext): Promise<string> {
    if (!context.stageReport || context.toolCallName !== this.name || !context.soleDirectToolCall
      || context.scriptInvocation || context.javascriptInvocation || context.recoveringToolCall || context.deferredCalls?.size) {
      throw new Error('Call report alone and directly for the active assignment after collecting all deferred calls.')
    }
    if (!args || !Object.hasOwn(args, 'content') || typeof args.content !== 'string' || !args.content.trim()
      || Object.keys(args).some(key => !['content', 'success', 'attention'].includes(key))
      || (Object.hasOwn(args, 'success') && typeof args.success !== 'boolean')
      || (Object.hasOwn(args, 'attention') && typeof args.attention !== 'boolean')) {
      throw new Error('Expected nonempty content and optional boolean success and attention.')
    }
    context.stageReport({ content: args.content, success: args.success !== false,
      ...(typeof args.attention === 'boolean' ? { attention: args.attention } : {}) })
    return PUBLICATION_ACCEPTED
  }
}
