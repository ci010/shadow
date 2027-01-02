import type { InboundMessage, MessageContext } from '../bus/events.ts'
import { channelAddressFromSessionId, type ChannelAddress } from '../bus/events.ts'
import type { CommandReceipt } from '../slash-commands/receipt.ts'
import type { SessionState } from './session-store.ts'
import { isOwnerSession } from './owner-policy.ts'
import { managedSessionWorkdirRef, resolveSessionLocations, type WorkdirLookup } from './locality.ts'
import { isManagedWorkdir, managedSessionWorkdirId } from '../execution/managed-workdir.ts'

/** Execution authority is not human approval. Only host-owned durable Web
 * identity may supply the missing principal on an event or session continuation.
 * Never consult sender/origin/attributes or the reply projection for authority. */
export function inputAdmin(sessionId: string, input: SessionInput, state?: SessionState): boolean {
  if (input.source.kind === 'user') return !input.source.sender.channelAddress && (input.source.sender.admin ?? false)
  return (input.source.kind === 'event' || input.source.kind === 'session') && state?.sessionId === sessionId &&
    typeof state.projectId === 'string' && isOwnerSession(state, state.projectId) &&
    !state.channelBoundary && !state.serviceGeneration
}

export interface ReplyAddress {
  channelAddress?: ChannelAddress
  channel: string
  chatId: string
  platformMessageId?: string
}

export interface UserInputSource {
  kind: 'user'
  sender: MessageContext
  realtime?: true
  realtimeDesktop?: true
  realtimeTarget?: string
  realtimeModel?: string
}

export function hasRealtimeFlags(value: Pick<UserInputSource, 'realtime' | 'realtimeDesktop' | 'realtimeTarget' | 'realtimeModel'>): boolean {
  return value.realtime !== undefined || value.realtimeDesktop !== undefined || value.realtimeTarget !== undefined || value.realtimeModel !== undefined
}

export function validRealtimeId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !/\s/.test(value)
}

export class RealtimeAdmissionError extends Error {
  constructor(readonly status: 400 | 403 | 409) {
    super(status === 409 ? 'realtime_busy' : status === 403 ? 'realtime_unavailable' : 'invalid_realtime')
  }
}

export function realtimeDestination(state: SessionState | null | undefined, id: string, projectId?: string): boolean {
  return !!projectId && !!state && state.sessionId === id && isOwnerSession(state, projectId)
    && (state.agentType ?? 'general') === 'general' && !state.exposureId && !state.retirement && !state.recovery
    && !state.channelSource && !state.channelBoundary && !state.serviceGeneration && !state.automaticWork
    && !state.automationReplyTo && !state.teamParentSessionId && !state.createdBySessionId && !state.sessionKind
    && !state.parentToolCallId && !state.task && !state.reportTo && !state.decisionOwnerSessionId
}

export function assertRealtimeDesktopScope(state: SessionState | undefined, id: string, projectId: string | undefined,
  target: string, workspace: string, lookup?: WorkdirLookup): void {
  if (!state || !projectId || !realtimeDestination(state, id, projectId) || !validRealtimeId(target)
    || (state.workspaceRoot !== undefined && state.workspaceRoot !== id)) throw new RealtimeAdmissionError(403)
  let resolved
  try { resolved = resolveSessionLocations(workspace, state, undefined, lookup).workdir }
  catch { throw new RealtimeAdmissionError(403) }
  if (!resolved.available || resolved.locality === 'layerfs' || resolved.workdir.nodeId !== target) throw new RealtimeAdmissionError(403)
  const { workdirId } = resolved.workdir
  if ((workdirId.startsWith('managed-session-v1:') && (resolved.locality !== 'local' || workdirId !== managedSessionWorkdirRef(id).workdirId))
    || (isManagedWorkdir(workdirId) && (resolved.locality !== 'remote' || workdirId !== managedSessionWorkdirId(projectId, id)))) {
    throw new RealtimeAdmissionError(403)
  }
}

export function assertRealtimeInput(id: string, input: SessionInput): void {
  if (input.source.kind !== 'user' || input.source.realtime !== true) throw new RealtimeAdmissionError(400)
  const { sender, realtimeDesktop, realtimeTarget } = input.source
  if ((realtimeDesktop !== undefined || realtimeTarget !== undefined)
    && (realtimeDesktop !== true || !validRealtimeId(realtimeTarget))) throw new RealtimeAdmissionError(400)
  if (sender.channel !== 'web' || sender.admin !== true || sender.senderId !== 'web-user' || sender.isGroup
    || sender.channelAddress || sender.channelAdmissionId || sender.channelLocation || sender.displayMetadata
    || !sender.chatId.trim() || `web:${sender.chatId}` !== id || input.replyTo?.channel !== 'web'
    || input.replyTo.chatId !== sender.chatId || input.replyTo.channelAddress) throw new RealtimeAdmissionError(403)
  if (input.kind !== 'message' || input.policy !== 'interactive' || input.media !== undefined
    || input.automationReplyTo !== undefined || input.copilotBackground !== undefined
    || !input.content.trim() || input.content.trimStart().startsWith('/')) throw new RealtimeAdmissionError(400)
}

export interface SessionInputSource {
  kind: 'session'
  sessionId: string
  inputId?: string
  senderName?: string
  workStamps?: import('../initiatives/work-contract.ts').WorkStamp[]
  /** Explicit kickoff correlation; admission is not execution or completion. */
  workAssignment?: { key: string; assignmentRevision: number }
  /** Work references are context, never an assignment or authorization grant. */
  coordination?: {
    intent: 'request' | 'question' | 'progress' | 'handoff' | 'acknowledgement'
    initiativeId?: string
    itemId?: string
  }
}

export interface InputOrigin {
  sessionId: string
  inputId: string
  source: UserInputSource | SessionInputSource
}

export interface EventInputSource {
  kind: 'event'
  eventId: string
  type: string
  source: string
  senderId?: string
  senderName?: string
  isGroup?: boolean
  origin?: InputOrigin
  /** Host-confirmed automatic scheduler tick; never inferred from event attributes. */
  scheduledTick?: true
  coalesced?: { count: number; eventIds: string[]; origins: InputOrigin[] }
  /** Display data only; never used for scheduling or authorization. */
  attributes?: Record<string, unknown>
}

export type InputSource = UserInputSource | SessionInputSource | EventInputSource
export type DeliveryPolicy = 'interactive' | 'queue' | 'steering' | 'next-step' | 'silent'

interface InputEnvelope {
  id: string
  timestamp: string
  source: InputSource
  replyTo?: ReplyAddress
}

export interface SessionMessageInput extends InputEnvelope {
  /** Host-only binding check at admission, never an authorization grant. */
  automationReplyTo?: string
  copilotBackground?: InboundMessage['copilotBackground']
  kind: 'message'
  content: string
  media?: string[]
  policy: DeliveryPolicy
}

export interface SessionControlInput extends InputEnvelope {
  kind: 'control'
  command:
    | { type: 'retry'; fallbackContent?: string; media?: string[] }
    | { type: 'resume'; recoveryId: string; acknowledgeToolReplay?: boolean }
    | { type: 'cancel' }
    | { type: 'compact' }
}

export type SessionInput = SessionMessageInput | SessionControlInput

export interface DeliveryReceipt {
  status: 'accepted'
  /** Accepted by the external handler without selecting, creating or waking a Session. */
  disposition?: 'filtered'
  sessionId: string
  inputId: string
  delivery?: DeliveryPolicy
  commandReceipt?: CommandReceipt
}

export interface AcceptedSessionInput {
  sessionId: string
  input: SessionInput
}

export interface SessionTurnFact {
  /** Execution path, including replays whose control input has no realtime marker. */
  realtime?: true
  /** Reviewable task run identity; absent on legacy tasks and calls. */
  runId?: string
  sessionId: string
  turnId: string
  inputId: string
  source: InputSource
  status: 'completed' | 'failed' | 'cancelled'
  /** A nonempty, accepted final assistant reply was indexed for this turn. */
  finalReply?: true
  /** Explicit terminal report accepted for this input, including success:false. */
  reported?: boolean
  content: string
  error?: string
}

export type DeliverInput = (sessionId: string, input: SessionInput) => Promise<DeliveryReceipt>
export type ReceiveChannelMessage = (message: InboundMessage) => Promise<DeliveryReceipt>
/** Narrow platform receive data supplied by the selected BOT, never by payload or
 * connection settings. Discord keeps its existing binding/proof policy contract. */
export type ChannelReceiveConfiguration =
  | Readonly<{ platform: 'qq'; trigger: 'mention' | 'all' }>
  | Readonly<{ platform: 'feishu'; trigger: 'mention' | 'all' }>
  | Readonly<{ platform: 'discord' }>
  | Readonly<{ platform: 'wechat' }>
/** Undefined configuration is only for standalone adapters. */
export type RunChannelPolicy = (configuration?: ChannelReceiveConfiguration) => Promise<void>
/** Host-owned lazy platform policy, invoked by the selected BOT handler, not the adapter entry. */
export type ReceiveChannelPolicy = (message: InboundMessage, runPolicy: RunChannelPolicy) => Promise<void>

/** Compatibility belongs at the channel boundary, not in the mailbox. */
export function channelMessageInput(message: InboundMessage): SessionInput {
  if (message.delivery !== undefined && message.delivery !== 'queue') {
    throw new TypeError('Invalid channel delivery policy')
  }
  if (message.retry && (message.silent || message.delivery)) {
    throw new TypeError('A retry cannot be silent or queued')
  }
  const sender: MessageContext = {
    channelInputGuard: message.channelInputGuard,
    channelAdmissionId: message.channelAdmissionId,
    channelLocation: message.channelLocation,
    ...(message.channelAddress ? { channelAddress: message.channelAddress } : {}),
    channel: message.channel,
    chatId: message.chatId,
    messageId: message.messageId,
    platformMessageId: message.platformMessageId,
    senderId: message.senderId,
    senderName: message.senderName,
    ...(message.displayMetadata ? { displayMetadata: message.displayMetadata } : {}),
    ...(message.clientDeviceName ? { clientDeviceName: message.clientDeviceName } : {}),
    chatName: message.chatName,
    isGroup: message.isGroup,
    admin: message.admin,
  }
  const envelope: InputEnvelope = {
    id: message.messageId,
    timestamp: message.timestamp,
    source: {
      kind: 'user', sender, ...(message.realtime === true ? { realtime: true } : {}),
      ...(message.realtimeDesktop !== undefined ? { realtimeDesktop: message.realtimeDesktop } : {}),
      ...(message.realtimeTarget !== undefined ? { realtimeTarget: message.realtimeTarget } : {}),
      ...(message.realtimeModel !== undefined ? { realtimeModel: message.realtimeModel } : {}),
    },
    replyTo: {
      ...(message.channelAddress ? { channelAddress: message.channelAddress } : {}),
      channel: message.channel,
      chatId: message.chatId,
      platformMessageId: message.platformMessageId,
    },
  }
  const input: SessionInput = message.retry
    ? {
      ...envelope,
      kind: 'control',
      command: { type: 'retry', fallbackContent: message.content, media: message.media },
    }
    : {
      ...envelope,
      kind: 'message',
      content: message.content,
      ...(message.channel === 'web' && !message.channelAddress && message.copilotBackground
        ? { copilotBackground: message.copilotBackground } : {}),
      media: message.media,
      policy: message.silent ? 'silent' : message.delivery ?? 'interactive',
    }
  if (hasRealtimeFlags(message)) {
    if (message.eventMeta !== undefined || message.retry !== undefined || message.silent !== undefined) {
      throw new RealtimeAdmissionError(400)
    }
    assertRealtimeInput(`web:${message.chatId}`, input)
  }
  return input
}

/** Legacy channel IDs are interpreted only for reply projection. */
export function sessionReplyAddress(sessionId: string): ReplyAddress | undefined {
  const channelAddress = channelAddressFromSessionId(sessionId)
  if (channelAddress) return { channel: channelAddress.platform, chatId: channelAddress.conversationId, channelAddress }
  const colon = sessionId.indexOf(':')
  return colon > 0 && colon < sessionId.length - 1
    ? { channel: sessionId.slice(0, colon), chatId: sessionId.slice(colon + 1) }
    : undefined
}

export function inputSender(input: SessionInput): { id: string; name: string } {
  const source = input.source
  if (source.kind === 'user') {
    return { id: source.sender.senderId, name: source.sender.senderName ?? source.sender.senderId }
  }
  if (source.kind === 'session') {
    return { id: source.sessionId, name: source.senderName ?? source.sessionId }
  }
  return {
    id: source.senderId ?? `event:${source.type}`,
    name: source.senderName ?? 'System Event',
  }
}

/** Tool/channel context is a projection, never the identity of the input target. */
export function inputContext(sessionId: string, input: SessionInput, state?: SessionState): MessageContext {
  const reply = input.replyTo ?? sessionReplyAddress(sessionId)
  const sender = inputSender(input)
  const user = input.source.kind === 'user' ? input.source.sender : undefined
  return {
    channelAdmissionId: user?.channelAdmissionId,
    channelLocation: user?.channelLocation,
    ...((reply?.channelAddress ?? user?.channelAddress) ? { channelAddress: reply?.channelAddress ?? user?.channelAddress } : {}),
    channel: reply?.channel ?? 'system',
    chatId: reply?.chatId ?? sessionId,
    messageId: input.id,
    platformMessageId: reply?.platformMessageId,
    senderId: sender.id,
    senderName: sender.name,
    ...(user?.displayMetadata ? { displayMetadata: user.displayMetadata } : {}),
    chatName: user?.chatName,
    isGroup: user?.isGroup ?? (input.source.kind === 'event' ? input.source.isGroup : undefined),
    admin: inputAdmin(sessionId, input, state),
  }
}

export function inputContent(input: SessionInput): string {
  return input.kind === 'message' ? input.content
    : input.command.type === 'retry' ? input.command.fallbackContent ?? '' : ''
}

export function retryMessage(input: SessionControlInput): SessionMessageInput {
  if (input.command.type !== 'retry') throw new TypeError('Only retry has fallback content')
  return {
    id: input.id,
    timestamp: input.timestamp,
    source: input.source,
    replyTo: input.replyTo,
    kind: 'message',
    policy: 'queue',
    content: input.command.fallbackContent ?? '',
    media: input.command.media,
  }
}
