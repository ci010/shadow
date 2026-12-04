import type { ExecutionContext } from './context.ts'
import type { Tool, ToolParameters } from './tool.ts'
import type { TopicService } from '../sessions/topics.ts'
import { REASONING_EFFORTS } from '../agent/llm-config.ts'

export class SessionCreateTool implements Tool {
  readonly name = 'session_create'
  readonly supportsLayerFSWorkdir = true
  readonly supportsRemoteWorkdir = true
  readonly description = 'Create a durable peer conversation. Read/write v:sessions/self.json for your own metadata/completion. Optionally supply work:{key} for an existing unassigned note you coordinate; the host links and assigns it before initialMessage. Work is a shared notebook, not an execution requirement. Keep goals and rationale in the note, and give the peer only the local objective, constraints and stop condition.'
  readonly parameters: ToolParameters = {
    type: 'object',
    properties: {
      topic: { type: 'string', description: 'Required: stable overarching conversation topic, max 120 characters.' },
      focus: { type: 'string', description: 'Optional current step, max 4000 characters. Display falls back to topic when empty.' },
      requestId: { type: 'string', description: 'Optional UUID; reuse exactly the same request on retry. Initial messages are never replayed.' },
      folderId: { type: 'string', description: 'Current Project folder shortName, name-ID selector or full UUID. Uses the registered folder and its node. Omit for a discussion-only session; never a path.' },
      agentType: { type: 'string', description: 'Agent template name, default general.' },
      model: { type: 'string', description: 'Optional exact model ID from v:models; omission preserves agent/Project defaults.' },
      effort: { type: 'string', enum: [...REASONING_EFFORTS], description: 'Optional reasoning effort supported by the selected model; omission preserves agent/Project defaults.' },
      workRoot: { type: 'string', description: 'Optional root Work key for shared context; not an assignment. Omit for ordinary conversations.' },
      initialMessage: { type: 'string', description: 'Optional kickoff request, with the necessary context and source references.' },
      work: { type: 'object', description: '{key:string}, an unassigned note coordinated by this session. Link responsibility and contextual questions before kickoff; no adoption protocol.' },
    },
    required: ['topic'],
    additionalProperties: false,
  }
  constructor(private readonly topics: TopicService) {}

  async execute(args: Record<string, unknown>, context: ExecutionContext): Promise<string> {
    context.signal.throwIfAborted()
    this.topics.assertActor(context.projectId, context.sessionId, true)
    return JSON.stringify(await this.topics.create(args, context.sessionId, context.signal))
  }
}

export { SessionCreateTool as SessionTool }
