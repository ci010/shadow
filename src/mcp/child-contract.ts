import { z } from 'zod'

export const CHILD_MCP_OPERATION = 'workdir.mcp'
export const childMcpArgsSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('inspect-browser') }).strict(),
  z.object({ action: z.literal('initialize'), source: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), expectedProfileKey: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict(),
  z.object({ action: z.literal('call'), binding: z.string().uuid(), tool: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), args: z.record(z.unknown()) }).strict(),
  z.object({ action: z.literal('release'), binding: z.string().uuid() }).strict(),
]).refine(args => args.action !== 'initialize' || (args.source === 'chrome-devtools') === (args.expectedProfileKey !== undefined), 'Expected profile key is required only for Child browser initialization')
export type ChildMcpArgs = z.infer<typeof childMcpArgsSchema>
export const MAX_CHILD_MCP_RESULT_BYTES = 1024 * 1024
