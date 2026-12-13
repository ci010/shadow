import type { ExecutionContext } from './context.ts'
import type { Tool, ToolParameters } from './tool.ts'

export class ContextHandoffTool implements Tool {
  readonly name = 'context_handoff'
  readonly supportsLayerFSWorkdir = true
  readonly supportsRemoteWorkdir = true
  readonly description = 'Trigger a context handoff (compaction) for the current session to replace the current history segment with a concise continuation summary. Use when context usage, payload size, or accumulated images are causing request timeouts/failures or degrading performance. Call alone as the sole direct top-level tool call via invoke_tool, not in a parallel batch or script.'
  readonly parameters: ToolParameters = {
    type: 'object',
    properties: {
      reason: {
        type: 'string',
        description: 'Brief reason for triggering context handoff (e.g. repeated 408 timeouts due to large image payload, or high context usage).',
      },
    },
    additionalProperties: false,
  }

  async execute(args: Record<string, unknown>, context: ExecutionContext): Promise<string> {
    const allowedDirectCall = context.toolCallName === this.name
      || (context.toolCallName === 'invoke_tool' && context.soleDirectToolCall === true)
    if (!context.requestContextHandoff || context.scriptInvocation || !allowedDirectCall) {
      throw new Error('context_handoff must be the sole direct top-level tool call in an ordinary session. Retry it alone; no state changed.')
    }
    const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined
    context.requestContextHandoff({ reason })
    return `Context handoff scheduled${reason ? ` (${reason})` : ''}. The session history will be compacted into a new segment before the next inference.`
  }
}
