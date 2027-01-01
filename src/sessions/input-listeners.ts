import { deriveSessionId } from '../bus/events.ts'
import { matchesInput, type InputEnvelope, type InputListener, type InputRoute } from '../input/router.ts'
import type { BotInstanceStore } from '../channels/bot-store.ts'
import { channelMessageEnvelope, type ChannelInputPayload, type ChannelInputResult } from '../channels/input.ts'
import { ChannelAdmissionError } from '../channels/base.ts'
import type { ReceiveChannelMessage } from './input.ts'
import type { SessionReader } from './ports.ts'

export type InputSessions = Pick<SessionReader, 'getSessionState' | 'assertFolderAccess'>

/** The topic is only a lookup key. Require the exact prepared host identity,
 * not an alias or a cold archive. Live state includes reversible retirements. */
export function sessionInputListener(projectId: string, sessions: InputSessions, route: InputRoute): InputListener | undefined {
  if (route.source.type !== 'web' || route.source.id !== 'web' || route.kind !== 'message') return
  const id = `web:${route.topic}`
  const state = sessions.getSessionState(id)
  if (!state || state.sessionId !== id || (state.projectId && state.projectId !== projectId)) return
  return { source: { type: 'web', id: 'web' }, kind: 'message', topic: state.sessionId.slice(4), target: { kind: 'session', id } }
}

/** Selected ordinary Session handler. Matching a listener does not replace live
 * receipt/folder/Session execution checks (AgentApp and SessionManager retain those). */
export async function handleSessionInput(id: string, input: InputEnvelope<ChannelInputPayload>, options: {
  sessions: InputSessions; bots: BotInstanceStore; receive: ReceiveChannelMessage
}): Promise<ChannelInputResult> {
  const { sessions, bots } = options
  if (input.projectId !== bots.projectId || input.payload.kind !== 'message') throw new ChannelAdmissionError('Session input mismatch', 403)
  const message = input.payload.message
  if (message.channel !== 'web') throw new ChannelAdmissionError('External input requires a BOT handler', 403)
  const expected = channelMessageEnvelope(bots, message)
  const listener = sessionInputListener(bots.projectId, sessions, input)
  if (!listener || listener.target.id !== id || deriveSessionId(message) !== id || !matchesInput(listener, expected) || !matchesInput(listener, input))
    throw new ChannelAdmissionError('Session input listener no longer available', 403)
  sessions.assertFolderAccess(id)
  return options.receive({ ...message, senderId: 'web-user', senderName: 'web-user', admin: true })
}
