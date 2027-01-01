import { z } from 'zod'

/** No input contents, wall-clock timestamps or caller-supplied user identities. */
export const presenceReportSchema = z.object({
  clientId: z.string().uuid(),
  visible: z.boolean(), focused: z.boolean(),
  interactionAgeMs: z.number().int().min(0).max(86_400_000).nullable(),
  system: z.object({
    idleSeconds: z.number().int().min(0), locked: z.boolean().nullable(),
    display: z.enum(['attached', 'headless', 'unknown']).optional(),
  }).strict().nullable(),
}).strict()
export type PresenceReport = z.infer<typeof presenceReportSchema>

export type DeviceOccupancy = {
  state: 'active' | 'idle' | 'locked' | 'unknown'
  display: 'attached' | 'headless' | 'unknown'
  observedAt?: string
}
