import type { InboundMessage, MessageContext } from '../bus/events.ts'
import { channelAddressFromSessionId, type ChannelAddress } from '../bus/events.ts'
import type { CommandReceipt } from '../slash-commands/receipt.ts'
import type { SessionState } from './session-store.ts'
import { isOwnerSession } from './owner-policy.ts'
import { teamActor, teamMemberSession } from '../identity/team.ts'

/** Only authenticated host context supplies Web identity. Never forward body credentials. */
export function webPrincipal() {
  const actor = teamActor()
  return { senderId: actor ? `team:${actor}` : 'web-user', senderName: actor ?? 'web-user', admin: !actor }
}

/** Execution authority is not human approval. Only host-owned durable Web
 * identity may supply the missing principal on an event or session continuation.
 * Never consult sender/origin/attributes or the reply projection for authority. */
export function inputAdmin(sessionId: string, input: SessionInput, state?: SessionState): boolean {
  if (input.source.kind === 'user') return !input.source.sender.channelAddress && (input.source.sender.admin ?? false) &&
    !(state?.projectId && teamMemberSession(state.projectId, sessionId))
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
  /** Reviewable task run identity; absent on legacy tasks and calls. */
  runId?: string
  sessionId: string
  turnId: string
  inputId: string
  source: InputSource
  status: 'completed' | 'failed' | 'cancelled'
  /** A nonempty, accepted final assistant reply was indexed for this turn. */
  finalReply?: true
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
    source: { kind: 'user', sender },
    replyTo: {
      ...(message.channelAddress ? { channelAddress: message.channelAddress } : {}),
      channel: message.channel,
      chatId: message.chatId,
      platformMessageId: message.platformMessageId,
    },
  }
  return message.retry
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
