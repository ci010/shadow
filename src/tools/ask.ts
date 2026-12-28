import type { ExecutionContext } from './context.ts'
import type { InputRequests } from '../sessions/input-requests.ts'
import { YieldError, type InputAnswer } from '../sessions/input-request.ts'
import type { Tool, ToolParameters, ToolResult } from './tool.ts'
import { buildMediaParts } from '../agent/message-builder.ts'
import { channelSupportsAsk, CHAT_QUESTION_GUIDANCE } from './ask-policy.ts'

const parameters = {
  type: 'object' as const,
  properties: {
    questions: {
      type: 'array',
      minItems: 1,
      maxItems: 3,
      description: 'Inline clarification round of 1–3 questions (direct Web general conversations only). Each item has two text options, or 2–6 labeled image choices. Users can also type a custom response.',
      items: {
        type: 'object',
        properties: {
          content: { type: 'string' },
          options: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 6, uniqueItems: true, description: 'Exactly two text choices unless images are supplied; then one unique label for each image, in order.' },
          images: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 6, uniqueItems: true,
            description: 'Optional visual choices: existing PNG/JPEG/WebP/GIF files under this session’s SHADOW_SESSION_DATA_DIR/uploads. Use fresh relative paths like uploads/design/a.png, not URLs, absolute paths or base64. The selected label is returned.' },
        },
        required: ['content', 'options'],
        additionalProperties: false,
      },
    },
    question: {
      type: 'string',
      description: 'Plain-text input question (for non-inline contexts, child-to-parent questions, or A2A callers).',
    },
  },
  additionalProperties: false,
}

export class AskTool implements Tool<ToolResult> {
  readonly name = 'ask'
  readonly readonly = false
  readonly supportsLayerFSWorkdir = true
  readonly supportsRemoteWorkdir = true
  readonly description = 'Ask for user or parent input, then wait. Supply either questions (1–3 inline questions with two text options or 2–6 image choices, for direct Web general conversations) or question (plain text input). Roots ask humans; children ask their stored parent. Use reply for pending requests; messages do not answer them.'
  readonly parameters: ToolParameters = parameters

  constructor(private readonly inputs: Pick<InputRequests, 'get' | 'ask'>) {}

  async execute(args: Record<string, unknown>, ctx: ExecutionContext): Promise<ToolResult> {
    ctx.signal.throwIfAborted()
    if (!channelSupportsAsk(ctx.channel, ctx.sessionId) || !channelSupportsAsk(ctx.channelAddress?.platform)) {
      throw new YieldError('forbidden', CHAT_QUESTION_GUIDANCE)
    }
    const denied = ctx.tools?.executionDenial?.('ask', args)
    if (denied) return denied
    const keys = Object.keys(args)
    if (keys.length === 1 && Object.hasOwn(args, 'questions')) {
      return this.askInput({ questions: args.questions }, ctx)
    }
    if (keys.length === 1 && Object.hasOwn(args, 'question') && typeof args.question === 'string') {
      return this.askInput(args.question, ctx)
    }
    throw new YieldError('invalid_request', 'Supply either questions (1–3 inline items) or question (plain text).')
  }

  private async askInput(question: Parameters<InputRequests['ask']>[0], ctx: ExecutionContext): Promise<ToolResult> {
    try { return await this.answerResult(await this.inputs.ask(question, ctx), ctx) }
    catch (error) {
      if (error instanceof YieldError && error.code === 'unavailable') return JSON.stringify({
        kind: 'input', status: 'unavailable', ...(typeof question === 'string' ? { approved: false } : {}), reason: error.message,
      })
      throw error
    }
  }

  private async answerResult(answer: InputAnswer, ctx: ExecutionContext): Promise<ToolResult> {
    if (answer.answeredBy === 'user') ctx.onHumanAskAnswer?.()
    const text = JSON.stringify(answer)
    if (!answer.media?.length) return text
    return { content: [{ type: 'text', text }, ...await buildMediaParts(answer.media, ctx.cwd ?? '.', ctx.cwd ?? '.', ctx.signal)] }
  }
}
