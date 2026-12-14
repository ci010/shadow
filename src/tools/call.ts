import { isNativeCallInvocation } from '../sessions/execution-mode.ts'
import type { ExecutionContext } from './context.ts'
import type { SubagentTool } from './subagent.ts'
import type { Tool, ToolParameters } from './tool.ts'

/** Separate native entry point; admission and the child lifecycle stay shared. */
export class CallTool implements Tool {
  readonly name = 'call'
  readonly supportsLayerFSWorkdir = true
  readonly preserveOutput = true
  readonly description = 'Run a leaf in a snapshot of your context, returning only its concise result. Inherits role and inference settings. By default wait here; defer:true starts independent read/search research now. Use call({wait:true}) to collect all deferred results this turn before answering. No completion events. Native only; no asking, messaging, delegation or remote workdirs.'
  readonly parameters: ToolParameters = {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'Bounded assignment and expected result. Required unless waiting.' },
      description: { type: 'string', description: 'Optional short label for the call trace.' },
      defer: { type: 'boolean', description: 'Start now, collect later in this turn. Read/search only, up to four pending.' },
      wait: { type: 'boolean', description: 'Pass true alone to collect all pending calls in launch order.' },
    },
    additionalProperties: false,
  }

  constructor(private readonly delegation: SubagentTool) {}

  async execute(args: Record<string, unknown>, context: ExecutionContext): Promise<string> {
    if (!isNativeCallInvocation(context)) return 'Error: calls require native call invocation.'
    if ('wait' in args) {
      if (args.wait !== true || Object.keys(args).length !== 1) return 'Error: use call({wait:true}) alone.'
      return context.deferredCalls?.collect() ?? 'Error: no active call scope.'
    }
    if (Object.keys(args).some(key => !['task', 'description', 'defer'].includes(key))) return 'Error: unexpected call argument.'
    if (typeof args.task !== 'string' || !args.task.trim()) return 'Error: task is required.'
    if (args.description !== undefined && typeof args.description !== 'string') return 'Error: description must be a string.'
    if (args.defer !== undefined && typeof args.defer !== 'boolean') return 'Error: defer must be a boolean.'
    const request = {
      mode: 'call', task: args.task, description: args.description ?? args.task.trim().replace(/\s+/g, ' ').slice(0, 120),
    }
    if (!args.defer) return this.delegation.execute(request, context)
    if (!context.deferredCalls) return 'Error: no active call scope.'
    return context.deferredCalls.start((signal, onDeferredCallAdmitted) =>
      this.delegation.execute(request, { ...context, signal, onDeferredCallAdmitted }))
  }

  getChatTextDisplay(args: Record<string, unknown>): string {
    if (args.wait) return 'call({wait:true})'
    return String(args.description ?? args.task ?? '').trim().replace(/\s+/g, ' ').slice(0, 100)
  }
}
