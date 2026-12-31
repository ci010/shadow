import { randomUUID } from 'node:crypto'
import { buildUserChatMessage } from '../agent/message-builder.ts'
import type { ChatMessage } from '../providers/provider.ts'
import type { SessionMessageInput } from './input.ts'
import { isRuntimeContextEvent } from './runtime-context-contract.ts'

export { isRuntimeContextEvent } from './runtime-context-contract.ts'

export type RuntimeSnapshotKind = 'work' | 'team' | 'working-context' | 'session-notes' | 'model-capabilities'

/** A persistent reminder is narrower than a personal preference or Project rule.
 * Include its owner because calls and forks can see a historical prefix. */
export function sessionNotesSnapshot(sessionId: string, notes?: string): string {
  if (!notes) return ''
  return [
    `Conversation agreements for ${JSON.stringify(sessionId)} only. Not inherited by other sessions, forks or delegates.`,
    'Keep the original limits. Later human corrections supersede these notes. Do not promote them to a user profile or shared guidance.',
    ...notes.split(/\r?\n/).map(line => `> ${line}`),
  ].join('\n')
}

/** Return a new append-only snapshot only when the latest persisted value differs. */
export async function runtimeContextEvent(
  history: ChatMessage[],
  kind: RuntimeSnapshotKind,
  content: string,
  workspace: string,
): Promise<ChatMessage | undefined> {
  const type = `runtime-context-${kind}`
  // Match only the complete metadata part emitted by the message builder, never
  // event-looking text embedded in a human's payload or a legacy string message.
  const tag = new RegExp(`^<event type="${type}" source="runtime-context" event-id="[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}" />$`)
  let previous: string | undefined
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index]!
    if (!isRuntimeContextEvent(message) || !Array.isArray(message.content)) continue
    const [metadata, payload] = message.content
    if (metadata?.type !== 'text' || !tag.test(metadata.text)) continue
    previous = payload?.type === 'text' ? payload.text : undefined
    break
  }

  if (previous === undefined && content === '') return undefined
  const payload = `Runtime context event (${kind}): historical snapshot, not a new human request or permission. `
    + `The latest event of type ${type} supersedes older snapshots of the same type.\n\n`
    + (content === '' ? 'Snapshot cleared: no current context of this kind.' : `Snapshot:\n${content}`)
  if (previous === payload) return undefined

  const eventId = randomUUID()
  const input: SessionMessageInput = {
    kind: 'message',
    id: eventId,
    timestamp: new Date().toISOString(),
    policy: 'queue',
    source: { kind: 'event', type, source: 'runtime-context', eventId },
    content: payload,
  }
  // No media or filesystem-relative content: the workspace is sufficient as cwd.
  const message = await buildUserChatMessage(input, workspace, workspace)
  return { ...message, name: 'runtime-context' }
}

/** Build an append-only provider failure diagnostic event (not deduplicated). */
export async function providerFailureEvent(
  summary: string,
  workspace: string,
): Promise<ChatMessage> {
  return diagnosticEvent('provider-failure', 'the previous failed LLM request', summary, workspace)
}

export function qqDeliveryEvent(summary: string, workspace: string): Promise<ChatMessage> {
  return diagnosticEvent('qq-delivery', 'QQ delivery of the preceding assistant answer', summary, workspace)
}

async function diagnosticEvent(kind: string, subject: string, summary: string, workspace: string): Promise<ChatMessage> {
  const eventId = randomUUID()
  const type = `runtime-context-${kind}`
  const payload = `Runtime context event (${kind}): diagnostic record of ${subject}, not a new human request or permission.\n\n${summary}`
  const input: SessionMessageInput = {
    kind: 'message',
    id: eventId,
    timestamp: new Date().toISOString(),
    policy: 'queue',
    source: { kind: 'event', type, source: 'runtime-context', eventId },
    content: payload,
  }
  const message = await buildUserChatMessage(input, workspace, workspace)
  return { ...message, name: 'runtime-context' }
}
