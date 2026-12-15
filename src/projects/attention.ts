import { z } from 'zod'

// Same ceilings as the saved focus snapshot. Count repeated memberships across
// directions against one response budget, not a separate budget per root.
export const attentionMemberLimit = 2400
export const attentionSchema = z.object({
  directions: z.array(z.object({
    id: z.string().min(1).max(120),
    title: z.string().min(1).max(160),
    purpose: z.string().min(1).max(500),
    members: z.array(z.object({
      sessionId: z.string().min(1).max(600),
      at: z.string().datetime(),
      days: z.number().int().positive().max(attentionMemberLimit),
    }).strict()).min(1).max(attentionMemberLimit),
  }).strict()).max(200),
}).strict().refine(value => value.directions.reduce((n, d) => n + d.members.length, 0) <= attentionMemberLimit)

export type AttentionSnapshot = z.infer<typeof attentionSchema>
