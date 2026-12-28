import { z } from 'zod'
import { inlineOptionImageSchema } from '../sessions/input-request.ts'
import { workKeySchema } from '../initiatives/work-key.ts'

export const briefItemLimit = 200
export const briefSourceLimit = 12

// IDs are local to the responding Project. Versions describe individual notes,
// not delivery order, read state, or the revision of the organizer snapshot.
const briefItemSchema = z.object({
  id: z.string().min(1).max(160),
  kind: z.enum(['request', 'topic', 'work']),
  title: z.string().min(1).max(160),
  markdown: z.string().min(1).max(12_004),
  homeMarkdown: z.string().trim().min(1).max(4000).optional(),
  state: z.string().min(1).max(40),
  at: z.string().datetime().nullable(),
  version: z.string().min(1).max(64),
  sessionIds: z.array(z.string().min(1).max(600)).max(briefSourceLimit),
  workKey: workKeySchema.optional(),
  group: z.string().min(1).max(120).optional(),
  stale: z.boolean().optional(),
  previews: z.array(inlineOptionImageSchema).min(2).max(3).optional(),
}).strict().refine(item => item.id.startsWith(`${item.kind}:`) && item.id.length > item.kind.length + 1
  && new Set(item.sessionIds).size === item.sessionIds.length
  && (item.kind === 'work' ? item.workKey === item.id : item.sessionIds.length > 0)
  && (!item.homeMarkdown || (item.kind === 'topic' && !item.stale))
  && (!item.previews || (item.kind === 'request' && item.sessionIds.length === 1))
  && (item.kind !== 'request' || item.state === 'waiting'))

export const attentionBriefSchema = z.object({
  projectId: z.string().min(1).max(512),
  items: z.array(briefItemSchema).max(briefItemLimit),
  partial: z.boolean(),
}).strict().refine(value => new Set(value.items.map(item => item.id)).size === value.items.length)

export type BriefItem = z.infer<typeof briefItemSchema>
export type AttentionBrief = z.infer<typeof attentionBriefSchema>
