import { z } from 'zod'

export const BotHostScopeSchema = z.object({
  projectId: z.string().min(1).max(512), botId: z.string().min(1).max(128),
  revision: z.string().min(1).max(512), bindingKey: z.string().min(1).max(2048),
  sessionId: z.string().min(1).max(512),
  address: z.object({ projectId: z.string(), botInstanceId: z.string(), platform: z.enum(['discord', 'qq', 'feishu']), conversationId: z.string().min(1).max(512) }).strict(),
}).strict()
export type BotHostScope = z.infer<typeof BotHostScopeSchema>
export type BotHostCapability = 'wake' | 'watermark' | 'messages' | 'work' | 'send'
export const BotWakeConfigSchema = z.object({
  intervalMinutes: z.number().int().min(1).max(10080),
  prompt: z.string().trim().min(1).max(4000).optional(),
}).strict()
export type BotWakeConfig = z.infer<typeof BotWakeConfigSchema>

export const BotWakeSchema = BotHostScopeSchema.extend({
  intervalMinutes: z.number().int().min(1).max(10080),
  prompt: z.string().trim().min(1).max(4000).optional(),
  declarative: z.boolean().optional(),
}).strict()
export type BotWake = z.infer<typeof BotWakeSchema>
