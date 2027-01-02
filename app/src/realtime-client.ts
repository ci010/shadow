import { z } from 'zod'
import { apiUrl } from './api-url.ts'
import { t } from './i18n.ts'

const id = z.string().min(1)
const conversation = id.regex(/^web:chat-/)
const binding = z.object({ chatId: id.regex(/^chat-rt-hub-/), sessionId: conversation, target: id, model: id })
  .refine(value => value.sessionId === `web:${value.chatId}`)
const proposal = z.object({ id, kind: z.enum(['delegate', 'instruct', 'open', 'desktop']), text: id, sessionId: conversation.optional() })
const snapshot = z.object({
  busy: z.boolean(), requestId: id.optional(), stage: id,
  history: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string() })),
  sessions: z.array(z.object({ sessionId: conversation, title: z.string(), busy: z.boolean(), status: z.string(), summary: z.string().optional() })),
  proposal: proposal.optional(), model: id.optional(),
  failure: z.object({ requestId: id, message: id }).optional(),
})
export type RealtimeProposal = z.infer<typeof proposal>
export type RealtimeSnapshot = z.infer<typeof snapshot>
export type RealtimeBinding = z.infer<typeof binding>
export type RealtimeMode = 'assistant' | 'desktop' | 'forward'

export function realtimeClient(base: string) {
  async function json<T>(path: string, schema: z.ZodType<T>, body?: object, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(30_000)
    const response = await fetch(apiUrl(base, `/api/chat/${path}`), {
      ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout, cache: 'no-store', redirect: 'error',
    })
    if (!response.ok) throw new Error(response.status === 409 ? t('This request is no longer current. Check the active session.')
      : response.status === 403 ? t('Main did not authorize this request.')
      : t('Main could not complete this request (HTTP {status}).', { status: response.status }))
    const parsed = schema.safeParse(await response.json())
    if (!parsed.success) throw new Error(t('Invalid realtime response. Refresh before continuing.'))
    return parsed.data
  }
  return {
    open: (folderId: string, model: string, signal: AbortSignal) => json('realtime/open', binding,
      { ...(folderId && { folderId }), ...(model && { model }) }, signal),
    status: (chatId: string, signal: AbortSignal) => json(`realtime/status?chatId=${encodeURIComponent(chatId)}`, snapshot, undefined, signal),
    send: (hub: RealtimeBinding, content: string, desktop: boolean, guide?: string) => json('send',
      z.object({ chatId: z.literal(hub.chatId), requestId: id }).refine(r => !guide || r.requestId === guide), {
        chatId: hub.chatId, content, realtime: true, realtimeModel: hub.model, delivery: 'realtime', stream: false, senderId: 'admin',
        ...(desktop && { realtimeDesktop: true, realtimeTarget: hub.target }), ...(guide && { realtimeGuide: guide }),
      }),
    // Direct delivery deliberately has no model or task-description field.
    // Whitespace is inspected for admission only, never normalized here.
    forward: (chatId: string, text: string, sessionId?: string) => json('realtime/dispatch',
      z.object({ sessionId: conversation }).refine(r => !sessionId || r.sessionId === sessionId),
      { chatId, text, ...(sessionId && { sessionId }) }),
  }
}
