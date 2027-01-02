/** Stable routing identity; platform/chat alone is only a legacy default-org address. */
export interface ChannelAddress {
  projectId: string
  botInstanceId: string
  platform: string
  conversationId: string
  /** Legacy Connection metadata only; it no longer selects a second session ID. */
  legacySessionId?: boolean
}

export function channelSessionId(address: ChannelAddress): string {
  if ([address.projectId, address.botInstanceId, address.platform, address.conversationId]
    .some(value => typeof value !== 'string' || !value)
    || (address.legacySessionId !== undefined && typeof address.legacySessionId !== 'boolean')) {
    throw new TypeError('Incomplete channel address')
  }
  return `channel-inbox:${[address.projectId, address.botInstanceId, address.platform, address.conversationId].map(encodeURIComponent).join(':')}`
}

export function channelAddressFromSessionId(sessionId: string): ChannelAddress | undefined {
  const prefix = sessionId.startsWith('channel-inbox:') ? 'channel-inbox:' : sessionId.startsWith('bot:') ? 'bot:' : undefined
  if (!prefix) return undefined
  const parts = sessionId.slice(prefix.length).split(':')
  if (parts.length !== 4 || parts.some(part => !part)) throw new TypeError('Invalid bot session ID')
  const [projectId, botInstanceId, platform, conversationId] = parts.map(decodeURIComponent)
  return { projectId, botInstanceId, platform, conversationId }
}

/** Platform-provided display context, never Shadow identity, authority or scheduling. */
export interface ChannelMessageMetadata {
  messageType?: number
  source?: string
  author?: { bot?: boolean; role?: string }
  mentions?: Array<{ id?: string; name?: string; bot?: boolean; role?: string; isSelf?: boolean }>
  attachments?: Array<{ path: string; contentType?: string; size?: number; width?: number; height?: number; sticker?: boolean }>
}

/** Shared inbound metadata and agent execution context. */
export interface MessageContext {
  /** In-process arrival lease. Never deserialized or persisted as authority. */
  channelInputGuard?: () => void
  /** Opaque, in-memory admission from the platform adapter; never grants authority when deserialized. */
  channelAdmissionId?: string
  channelLocation?: import('../channels/integration-contract.ts').DiscordLocation
  channelAddress?: ChannelAddress
  /** Channel identifier (e.g. "discord", "telegram", "system") */
  channel: string
  /** Internal correlation/tracking ID. May be a UUID for synthetic messages (subagent, system, etc.). */
  messageId: string
  /**
   * Platform-native message ID for reply threading.
   * Only set for real platform messages (Discord snowflake, Feishu message_id, etc.).
   * Undefined for synthetic messages — channels must not use this for reply references in that case.
   */
  platformMessageId?: string
  /** Sender's user id within the channel */
  senderId: string
  /** Sender display name */
  senderName?: string
  displayMetadata?: ChannelMessageMetadata
  /** Host-attested Web client display name. Not an execution target or grant. */
  clientDeviceName?: string
  /** Chat / conversation id within the channel */
  chatId: string
  /** Human-readable chat or channel name, if known */
  chatName?: string
  /** True when the message originates from a group / multi-participant chat */
  isGroup?: boolean
  /** True when the session has elevated (admin) privileges */
  admin?: boolean
}

/**
 * Message flowing from a channel into the agent.
 * Extends MessageContext so all context fields live at the top level.
 */
export interface InboundMessage extends MessageContext {
  /** Per-request Web transport selection, never a sender privilege. */
  realtime?: true
  realtimeDesktop?: true
  realtimeTarget?: string
  realtimeModel?: string
  /** Web-only untrusted context; never sender metadata or command text. */
  copilotBackground?: import('../shared/copilot-background.ts').CopilotBackground
  /** Text content of the message */
  content: string
  /** ISO-8601 timestamp */
  timestamp: string
  /** Optional attached media URLs or base64 data URIs */
  media?: string[]
  /** Record message in history but suppress the bot's response */
  silent?: boolean
  /** Explicit web input queued after the current turn, without steering it. */
  delivery?: 'queue'
  /**
   * Re-run the agent loop on the existing session history without appending a
   * new user message. Used by the web "retry" action so a failed request can be
   * retried without duplicating the prompt in history.
   */
  retry?: boolean
  /**
   * Legacy adapter metadata, retained for wire compatibility only.
   * It does not choose source identity, scheduling, or prompt roles.
   */
  eventMeta?: Record<string, unknown>
}

/**
 * Message flowing from the agent out to a channel.
 */
export interface OutboundMessage {
  /** Host-generated inference failure; visible in WebChat but not delivered by service bots. */
  inferenceError?: boolean
  /** Completed model answer, not a decision prompt, progress update or failure. */
  finalAnswer?: boolean
  /** Runtime-issued lease; plain JSON copies cannot authorize a platform delivery. */
  boundary?: {
    access: import('../memory/contracts.ts').MemoryAccess
    revision: string
    senderId: string
  }
  channelAddress?: ChannelAddress
  /** Target channel identifier */
  channel: string
  /** Target chat / conversation id */
  chatId: string

  event: 'response' | 'tool_call' | 'tool_result'
  /** Text content */
  content: string
  /** Optional id of the message being replied to */
  replyTo?: string
  /** Optional attached media */
  media?: string[]
  /** Full tool call data (for tool_call events). Channels that support rich display can use this instead of content. */
  toolCall?: { name: string; arguments: Record<string, unknown> }
  toolCallId?: string
  toolName?: string
  /** Recorded author envelope for a peer message, not assistant response text. */
  sessionMessage?: import('../providers/message-contract.ts').ChatMessage
  responseContext?: import('../sessions/response-context-contract.ts').ResponseContext
  /**
   * When true, signals that this is the final message for this queryId.
   * The channel manager will release any stored message-ID tracking for this query.
   */
  done: boolean
  /** Token usage stats for the LLM call (attached on final response). */
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number }
  /** Arbitrary channel-specific metadata */
  metadata?: Record<string, unknown>
}

/**
 * Derive a logical session ID from a message.
 */
export function deriveSessionId(msg: InboundMessage): string {
  if (msg.channelAddress) {
    if (msg.channelAddress.platform !== msg.channel || msg.channelAddress.conversationId !== msg.chatId) {
      throw new TypeError('Channel address does not match message destination')
    }
    return channelSessionId(msg.channelAddress)
  }
  return `${msg.channel}:${msg.chatId}`
}
