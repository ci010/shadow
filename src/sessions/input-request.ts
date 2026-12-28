import { z } from 'zod'
import { workDecisionContextSchema } from '../initiatives/work-notes.ts'
import { answerMediaSchema } from './answer-media.ts'

const id = z.string().min(1).max(1024)
export const inputTextSchema = z.string().trim().min(1).max(4000)
const inlineOptionSchema = z.string().min(1).max(4000).refine(option => option.trim().length > 0)
// Candidate pictures are references to this session's private uploads, not
// arbitrary model-provided URLs, device paths or media supplied by the user in an answer.
export const inlineOptionImageSchema = z.string().max(512).refine(path => {
  const parts = path.split('/')
  return parts[0] === 'uploads' && parts.length > 1 && parts.every(part =>
    !!part && !/[. ]$/.test(part) && !/[\x00-\x1f\x7f\\:*?"<>|#%]/.test(part)) && /\.(?:png|jpe?g|webp|gif)$/i.test(path)
})
export const inlineInputQuestionsSchema = z.array(z.object({
  content: inputTextSchema,
  options: z.array(inlineOptionSchema).min(2).max(6),
  images: z.array(inlineOptionImageSchema).min(2).max(6).optional(),
}).strict().refine(({ options, images }) => options.length === (images?.length ?? 2)
  && new Set(options.map(option => option.trim())).size === options.length
  && (!images || new Set(images).size === images.length))).min(1).max(3)
const inlineInputAnswerSchema = z.union([
  z.object({ option: inlineOptionSchema }).strict(),
  z.object({ text: inputTextSchema, media: answerMediaSchema.optional() }).strict(),
])
export const inlineInputAnswersSchema = z.array(inlineInputAnswerSchema).min(1).max(3)
export const inputRequestSchema = z.object({
  kind: z.literal('input'), id, sessionId: id, question: inputTextSchema,
  questions: inlineInputQuestionsSchema.optional(),
  recipient: z.object({ kind: z.enum(['user', 'parent', 'caller']), sessionId: id }).strict(),
  origin: z.object({ physicalId: id, toolCallId: id.optional() }).strict(),
  createdAt: z.string().datetime(), deadline: z.string().datetime().nullable(),
  workContext: workDecisionContextSchema.optional(),
}).strict()
export type InputRequest = z.infer<typeof inputRequestSchema>
export interface InputAnswer {
  requestId: string
  text: string
  answeredBy: 'user' | 'parent' | 'caller'
  answeredAt: string
  media?: string[]
  answers?: z.infer<typeof inlineInputAnswersSchema>
}
export interface InputRecord {
  version: 1
  request: InputRequest
  answer?: InputAnswer
  closed?: { status: 'cancelled' | 'failed'; message: string; at: string }
}

export class YieldError extends Error {
  override readonly name = 'YieldError'

  constructor(
    readonly code: 'invalid_request' | 'not_found' | 'forbidden' | 'conflict' | 'unavailable',
    message: string,
  ) {
    super(message)
  }
}

export function parseInputRequest(value: unknown, sessionId: string): InputRequest {
  const request = inputRequestSchema.parse(value)
  if (request.sessionId !== sessionId || (request.recipient.kind !== 'parent' && request.recipient.sessionId !== sessionId)) {
    throw new TypeError('Input request does not belong to this session.')
  }
  if (request.questions && (request.recipient.kind !== 'user' || request.question !== request.questions[0].content)) {
    throw new TypeError('An inline round requires a user recipient and matching fallback question.')
  }
  return request
}
