import { assertPersonalOutput } from '../bots/personal-output.ts'
import { assertServiceOutput } from '../bots/service-output.ts'
import { type ChannelSource } from './passive-contract.ts'
import { markIngressFailure } from './ingress-diagnostic.ts'
import { lifecycleErrorDetail } from './lifecycle-diagnostic.ts'
import { IntegrationError } from './integration-store.ts'
import { ChannelMessageStream } from './message-stream.ts'
import { onBackendNetworkChanged } from '../execution/network/backend.ts'
import { projectStoragePath } from '../utils/data-paths.ts'
import { ChannelAdmissionError, ChannelConnectionError, type BaseChannel } from './base.ts'
import { unavailableCapabilities, type ChannelCapabilities } from './capabilities.ts'
import { YieldError } from '../sessions/input-request.ts'
import { channelAddressFromSessionId, channelSessionId, type ChannelAddress, type OutboundMessage } from '../bus/events.ts'
import type { Bus, BusTopics } from '../bus/bus.ts'
import { registerQQDispatcher, settleQQDelivery } from '../bus/qq-delivery.ts'
import { isQQDeliveryKind } from '../slash-commands/receipt.ts'
import type { Config } from '../config/schema.ts'
import type { Hono } from 'hono'
import type { SessionManager } from '../sessions/session-manager.ts'
import type { ReceiveChannelMessage, ReceiveChannelPolicy } from '../sessions/input.ts'
import { DiscordChannel } from './discord.ts'
import { FeishuChannel } from './feishu.ts'
import { QQChannel } from './qq.ts'
import { QQDeliveryError } from './qq-replies.ts'
import { WebChannel } from './web.ts'
import { WeChatChannel } from './wechat.ts'
import { WeixinDeliveryError } from './wechat/sdk.ts'
import { CHANNEL_IDS, type BotInstanceStatus, type ChannelId, type ChannelSetupStatus, type ChannelState } from './setup-contract.ts'
import { channelConfigured, channelSetupStatus, ChannelSetupError, isChannelId } from './setup.ts'
import type { BotInstance, BotInstanceStore } from './bot-store.ts'
import { getProjectScope, type ProjectScope } from '../projects/scope.ts'
import type { RealtimePublisher } from '../realtime/hub.ts'
import type { ChannelOperationContext, ChannelOperationRequest } from './operations.ts'
import type { DiscordIntegration } from './integration.ts'
import type { DiscordBinding, DiscordIntegrationTransport } from './integration-contract.ts'

import type { ServiceDiscoveryStore } from './service-discovery.ts'

// Only fixed routing categories: never log arbitrary channel names, addresses,
// message text or exceptions (which may contain transport credentials).
function deliveryDiagnostic(msg: OutboundMessage, projectId: string, error: unknown) {
  const channel = isChannelId(msg.channel) || msg.channel === 'web' ? msg.channel : 'other'
  const event = msg.event === 'tool_call' || msg.event === 'tool_result' ? msg.event
    : msg.done ? 'final' : msg.sessionMessage ? 'peer-projection' : 'progress'
  const address = msg.channelAddress
  const cause = !address && channel !== 'web' ? 'missing-address'
    : address && (address.projectId !== projectId || address.platform !== msg.channel || address.conversationId !== msg.chatId) ? 'address-mismatch'
    : address?.legacySessionId ? 'legacy-address'
    : error instanceof ChannelConnectionError ? 'connection'
    : error instanceof YieldError ? 'route-or-guard' : 'adapter-or-lease'
  return `channel=${channel} event=${event} cause=${cause}`
}

type ChannelFactory = (id: ChannelId, config: Config, instance?: BotInstance) => BaseChannel
export interface ChannelManagerOptions {
  resolveInputReferences?: (references: unknown) => string
  projectId: string
  instanceStore: BotInstanceStore
  factory?: ChannelFactory
  /** Defaults to the construction scope; the host closes it after channel shutdown. */
  scope?: ProjectScope
  realtime?: RealtimePublisher
  serviceDiscovery?: ServiceDiscoveryStore
  /** Explicit Personal inboxes on the shared QQ/Feishu connector path. */
  personalInboxAssigned?: (address: ChannelAddress) => boolean
  serviceAssigned?: (address: ChannelAddress) => boolean
  serviceGeneration?: (address: ChannelAddress) => string | undefined
  trustedConversation?: (connectionId: string, chatId: string) => boolean
  messageStream?: ChannelMessageStream
  discordIntegration?: DiscordIntegration
  /** External observation subscriptions share the same router as ordinary platform input. */
  routeObservation?: (connection: string, bindingId: string, runPolicy: () => Promise<void>) => Promise<void>
  routeInputPolicy?: ReceiveChannelPolicy
  /** Real host Request authorization, checked before Web state preparation. */
  authorizeWebRequest?: (request: Request) => boolean | Promise<boolean>
  webClientDeviceName?: (request: Request) => string | undefined
}

// Host-wide ownership, not a routing registry. Failed cleanup retains its claim.
const platformOwners = new Map<string, BaseChannel>()
const scopedApps = new WeakMap<Hono, ChannelManager>()

/**
 * Initializes enabled channels and manages outbound message dispatch.
 */
export class ChannelManager {
  private channels = new Map<string, BaseChannel>()
  private running = false
  private unsubscribeNetwork?: () => void

  /** Failed starts are removed from channels, so retry from saved enabled configuration. */
  refreshFailedDiscordConnections(): Promise<void> {
    return this.inScope(() => {
      const operation = this.operations.then(async () => {
        if (this.closing || !this.running || !this.app) return
        const ids = this.options
          ? this.options.instanceStore.list().filter(bot => bot.platform === 'discord' && bot.enabled).map(bot => bot.id)
          : this.config.channels.discord?.enabled ? ['discord'] : []
        for (const id of ids) {
          if (this.cleanupFailed.has(id) || this.needsApply.has(id)) continue
          if (!['error', 'disconnected'].includes(this.health.get(id)?.state ?? '')) continue
          if (!await this.stopBot(id)) continue
          const channel = this.options ? this.installBot(this.options.instanceStore.get(id)) : this.install('discord')
          await this.startChannel(id, channel)
        }
      })
      this.operations = operation.catch(() => {})
      return operation
    })
  }
  private dispatchController?: AbortController
  private dispatchTask?: Promise<void>
  private failureSubscription?: string
  private readonly deliveryReceipts = new Set<Promise<void>>()
  private transportsStopping = false
  private app?: Hono
  private closing = false
  private operations: Promise<unknown> = Promise.resolve()
  private backgroundStarts = new Set<BaseChannel>()
  private health = new Map<string, { state: ChannelState; message?: string }>()
  private cleanupFailed = new Set<string>()
  private shutdownTask?: Promise<void>
  private configRevision = 0
  private needsApply = new Set<string>()
  private readonly factory?: ChannelFactory
  private readonly options?: ChannelManagerOptions
  private readonly scope?: ProjectScope
  readonly projectId?: string

  constructor(
    private config: Config,
    private bus: Bus,
    private sessionManager: SessionManager,
    private receive: ReceiveChannelMessage,
    factoryOrOptions?: ChannelFactory | ChannelManagerOptions,
    options?: ChannelManagerOptions,
  ) {
    this.options = typeof factoryOrOptions === 'function' ? options : factoryOrOptions ?? options
    this.factory = typeof factoryOrOptions === 'function' ? factoryOrOptions : this.options?.factory
    this.projectId = this.options?.projectId
    this.scope = this.options?.scope ?? getProjectScope()
    if (this.options && this.scope && this.scope.projectId !== this.projectId) throw new TypeError('Channel manager project scope mismatch')
    if (this.options && this.options.instanceStore.projectId !== this.projectId) throw new TypeError('Bot store ownership mismatch')
    if (this.options?.messageStream && this.options.messageStream.project !== this.projectId) throw new TypeError('Stream ownership mismatch')
    if (this.options?.serviceDiscovery && this.options.serviceDiscovery.projectId !== this.projectId) throw new TypeError('Discovery ownership mismatch')
    this.bus.declareQueue('message.outbound')
  }

  private inScope<T>(operation: () => T): T {
    return this.scope ? this.scope.run(operation) : operation()
  }

  init(): Promise<void> {
    return this.inScope(() => this.initChannels())
  }

  private async initChannels(): Promise<void> {
    const ch = this.config.channels

    if (this.options) {
      for (const bot of this.options.instanceStore.list()) {
        if (bot.enabled && channelConfigured(bot.platform, { [bot.platform]: bot.config })) this.installBot(bot)
      }
    } else for (const id of CHANNEL_IDS) {
      if (id !== 'wechat' && ch[id]?.enabled && channelConfigured(id, ch)) this.install(id)
    }

    // Web channel is always enabled (serves as the browser/observer interface)
    {
      const web = new WebChannel(this.bus, {
        allowFrom: ch.web?.allowFrom,
        workspace: this.config.agent.workspace,
        sessionManager: this.sessionManager,
        realtime: this.options?.realtime,
        authorize: this.options?.authorizeWebRequest,
        clientDeviceName: this.options?.webClientDeviceName,
        resolveInputReferences: this.options?.resolveInputReferences,
        prepareSession: async id => {
          this.sessionManager.assertFolderAccess(id)
          await this.sessionManager.prepareCommandSession(id)
          this.sessionManager.assertFolderAccess(id)
        },
      })
      this.channels.set('web', web)
    }

    if (ch.wechat?.enabled && !this.options) {
      const wechat = new WeChatChannel(this.bus, {
        workspace: this.config.agent.workspace,
        allowFrom: ch.wechat.allowFrom,
      })
      this.channels.set('wechat', wechat)
    }

    for (const [key, channel] of this.channels) {
      if (!this.options || key === 'web') this.bindChannel(channel, key)
    }
    if (this.options && (ch.wechat?.enabled || ch.wechatDesktop?.enabled)) {
      console.warn('[channel-manager] Legacy WeChat config is ignored in project runtimes; add a WeChat Connection instead')
    }

    console.info(
      `[channel-manager] Channels initialized: ${Array.from(this.channels.keys()).join(', ')
      }`,
    )
  }

  private install(id: ChannelId): BaseChannel {
    const channel = this.factory?.(id, this.config) ?? this.createChannel(id)
    this.bindChannel(channel)
    channel.setStatusListener?.((state) => {
      if (this.channels.get(id) === channel && !this.needsApply.has(id)) this.health.set(id, {
        state,
        ...(state === 'running' ? { message: 'The platform SDK is running. It does not expose transport readiness; connection is not verified.' } : {}),
        ...(state === 'error' ? { message: 'Connection failed. Check credentials, platform permissions, and network access.' } : {}),
      })
    })
    this.channels.set(id, channel)
    return channel
  }

  private installBot(bot: BotInstance): BaseChannel {
    const config = { ...this.config, channels: { ...this.config.channels, [bot.platform]: bot.config } }
    const channel = this.factory?.(bot.platform, config, bot) ?? this.createChannel(bot.platform, config, bot)
    if (channel.name !== bot.platform || !channel.setBotScope || (bot.platform === 'discord' && !channel.setIdentityHandler)) {
      throw new ChannelSetupError('bot_adapter_scope_unavailable', 503)
    }
    this.bindChannel(channel, bot.id, bot)
    let identityFailure: string | undefined
    channel.setIdentityHandler?.(identity => {
      if (this.channels.get(bot.id) !== channel || this.closing) throw new ChannelAdmissionError('Stale bot identity', 503)
      try {
        this.claimIdentity(channel, `${bot.platform}:actual:${identity}`)
      } catch (error) {
        identityFailure = error instanceof ChannelSetupError ? error.code : 'bot_identity_unavailable'
        throw error
      }
    })
    let streamDegraded = false
    let lastGapState: ChannelState | undefined
    channel.setStatusListener?.(state => {
      const gapEligible = ['connecting', 'disconnected', 'error'].includes(state)
      // Suppress back-to-back duplicate 'connecting' transitions (e.g. start() -> connect())
      // while preserving explicit disconnected/error events such as stop() after lost().
      const duplicateGapState = state === 'connecting' && lastGapState === 'connecting'
      lastGapState = gapEligible ? state : undefined
      if (this.options?.messageStream && this.channels.get(bot.id) === channel && gapEligible && !duplicateGapState) {
        // Gap logging is diagnostic only: storage failures must not escape into
        // transport callbacks or prevent health updates and lifecycle cleanup.
        try {
          const stream = this.options.messageStream
          const gaps = stream.directory()
            .filter(e => e.connection === bot.id)
            .map(entry => ({
              connection: bot.id,
              conversation: entry.conversation,
              platform: bot.platform,
              kind: 'gap' as const,
              detail: `Transport ${state}; messages may be missing. Offline edits/deletes are not recoverable.`,
              ...(entry.parent ? { parent: entry.parent } : {}),
            }))
          if (gaps.length > 0) {
            const write = gaps.length === 1 ? stream.append(gaps[0]!) : stream.appendMany(gaps)
            void write.catch(error => {
              streamDegraded = true
              this.logLifecycleFailure(bot.id, 'stream-gap', error)
              if (this.channels.get(bot.id) === channel) {
                const health = this.health.get(bot.id)
                if (health) this.health.set(bot.id, { ...health, message: 'Channel event stream degraded: transport gap could not be recorded; messages may be missing.' })
                this.options?.realtime?.invalidateResource?.('channels')
              }
            })
          }
        } catch (error) {
          streamDegraded = true
          this.logLifecycleFailure(bot.id, 'stream-gap', error)
        }
      }
      if (this.channels.get(bot.id) === channel && !this.cleanupFailed.has(bot.id)) {
        this.health.set(bot.id, {
          state: identityFailure ? 'error' : state,
          ...(identityFailure ? { message: identityFailure }
            : streamDegraded ? { message: 'Channel event stream degraded: transport gap could not be recorded; messages may be missing.' }
            : state === 'running' ? { message: 'The platform SDK is running; transport readiness is not verified.' } : {}),
        })
        // Notify after publishing the authoritative snapshot, not just on config writes.
        this.options?.realtime?.invalidateResource?.('channels')
      }
    })
    this.channels.set(bot.id, channel)
    return channel
  }

  private claimIdentity(channel: BaseChannel, identity: string): void {
    if (!identity.split(':').at(-1)) throw new ChannelSetupError('bot_identity_unavailable', 503)
    const owner = platformOwners.get(identity)
    if (owner && owner !== channel) throw new ChannelSetupError('bot_identity_already_bound', 503)
    platformOwners.set(identity, channel)
  }

  private releaseIdentity(channel: BaseChannel): void {
    for (const [identity, owner] of platformOwners) if (owner === channel) platformOwners.delete(identity)
  }

  botStatuses(): BotInstanceStatus[] {
    if (!this.options) throw new ChannelSetupError('bot_instances_unavailable', 503)
    return this.options.instanceStore.list().map(bot => this.botStatus(bot.id))
  }

  /** Same live status as the compatibility inventory, without expanding all Bots. */
  botStatus(id: string): BotInstanceStatus {
    if (!this.options) throw new ChannelSetupError('bot_instances_unavailable', 503)
    return this.options.instanceStore.status(id, this.health.get(id))
  }

  private botOperation<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.operations.then(() => this.inScope(async () => {
      if (!this.options || this.closing) throw new ChannelSetupError('bot_instances_unavailable', 503)
      return operation()
    }))
    this.operations = pending.catch(() => {})
    return pending
  }

  private accessChange<T>(id: string, operation: () => Promise<T>): Promise<T> {
    return this.botOperation(async () => {
      const release = this.options!.instanceStore.beginAccessChange(id)
      try { return await operation() } finally { release() }
    })
  }

  private matchesBotContext(sessionId: string, bot: BotInstance): boolean {
    const seen = new Set<string>()
    let id: string | undefined = sessionId
    while (id && !seen.has(id)) {
      const address = channelAddressFromSessionId(id)
      if (address?.projectId === bot.projectId && address.botInstanceId === bot.id) return true
      seen.add(id)
      const state = this.sessionManager.getSessionState(id)
      id = state?.parentSessionId ?? state?.channelBoundary?.ownerSessionId
    }
    return false
  }

  wechatLogin(id: string, wait = false): Promise<unknown> {
    return this.botOperation(async () => {
      const bot = this.options!.instanceStore.get(id)
      const channel = this.channels.get(id)
      if (bot.platform !== 'wechat' || !bot.enabled || !(channel instanceof WeChatChannel)) {
        throw new ChannelSetupError('wechat_connection_required')
      }
      return wait ? channel.waitForLogin() : channel.startLogin()
    })
  }

  createBot(input: { platform: ChannelId; displayName: string; config: Record<string, unknown> }, signal?: AbortSignal): Promise<BotInstanceStatus> {
    return this.botOperation(async () => {
      const bot = this.options!.instanceStore.create(input.platform, input.displayName, input.config, signal)
      if (bot.enabled) {
        const channel = this.installBot(bot)
        if (this.app) await this.startChannel(bot.id, channel)
      }
      return this.options!.instanceStore.status(bot.id, this.health.get(bot.id))
    })
  }

  updateBot(id: string, input: { displayName?: string; config?: Record<string, unknown> }, signal?: AbortSignal): Promise<BotInstanceStatus> {
    return this.accessChange(id, async () => {
      if (this.cleanupFailed.has(id)) throw new ChannelSetupError('channel_restart_required', 503)
      const previous = this.options!.instanceStore.get(id)
      if (input.config?.enabled === false) {
        await this.sessionManager.retireIdleConversationContexts(sessionId => this.matchesBotContext(sessionId, previous))
      }
      const bot = this.options!.instanceStore.update(id, input, signal)
      if (!await this.stopBot(id)) return this.options!.instanceStore.status(id, this.health.get(id))
      if (bot.enabled && !this.closing) {
        const channel = this.installBot(bot)
        if (this.app) await this.startChannel(id, channel)
      }
      return this.options!.instanceStore.status(id, this.health.get(id))
    })
  }

  deleteBot(id: string, signal?: AbortSignal): Promise<void> {
    return this.accessChange(id, async () => {
      const retiring = this.options!.instanceStore.get(id)
      await this.sessionManager.retireIdleConversationContexts(sessionId => this.matchesBotContext(sessionId, retiring))
      signal?.throwIfAborted()
      if (!await this.stopBot(id)) throw new ChannelSetupError('channel_restart_required', 503)
      this.options!.instanceStore.delete(id, signal)
    })
  }

  private logLifecycleFailure(id: string, phase: string, error: unknown): void {
    const bot = this.options?.instanceStore.get(id)
    const context = `project=${this.options?.projectId ?? this.scope?.projectId ?? 'legacy'} bot=${id} platform=${bot?.platform ?? id} phase=${phase}`
    const detail = lifecycleErrorDetail(error, bot?.config ?? this.config.channels)
    console.error(`[channel-manager] Lifecycle failure ${context}\n${detail}`)
  }

  private async stopBot(id: string): Promise<boolean> {
    this.options?.discordIntegration?.invalidateBot(id)
    if (this.cleanupFailed.has(id)) return false
    const previous = this.channels.get(id)
    this.channels.delete(id)
    this.health.delete(id)
    if (!previous) return true
    try {
      await previous.stop()
      this.releaseIdentity(previous)
      return true
    } catch (error) {
      this.logLifecycleFailure(id, 'stop', error)
      this.channels.set(id, previous)
      this.cleanupFailed.add(id)
      previous.setStatusListener?.(() => {})
      this.health.set(id, { state: 'restart-required', message: 'The previous connection could not be stopped. Restart the backend before reconnecting.' })
      return false
    }
  }

  private bindChannel(channel: BaseChannel, key = channel.name, bot?: BotInstance): void {
    if (this.scope) channel.setProjectScope?.(this.scope)
    const scope = bot ? {
      projectId: bot.projectId, botInstanceId: bot.id, platform: bot.platform,
    } : undefined
    const integration = this.options?.discordIntegration
    if (scope) channel.setBotScope?.(scope)
    if (bot && scope) channel.setPassiveCollector?.(async message => {
      const verify = this.options!.instanceStore.accessGuard(bot.id), guard = channel.connectionGuard?.()
      const assertLive = () => {
        verify(); guard?.()
        const current = this.options!.instanceStore.get(bot.id)
        if (this.closing || this.channels.get(key) !== channel || this.cleanupFailed.has(key) || this.needsApply.has(key) || !current.enabled || message.channel !== current.platform) throw new ChannelAdmissionError('Common source unavailable', 403)
      }
      assertLive()
      // Freeze whether this received event was assigned before any asynchronous persistence/inspection.
      let discordAssignment: ReturnType<NonNullable<ChannelManagerOptions['discordIntegration']>['snapshotInputAssignment']> | undefined
      try { discordAssignment = bot.platform === 'discord' ? this.options?.discordIntegration?.snapshotInputAssignment(bot.id) : undefined } catch { /* Broken BOT configuration cannot suppress common receipt. */ }
      const arrivalAddress = { ...scope, conversationId: message.chatId }
      let generation: string | undefined, assigned = false
      try {
        if (bot.platform === 'qq' || bot.platform === 'feishu' ||
            (bot.platform === 'wechat' && message.isGroup === false && message.senderId === message.chatId)) {
          generation = this.options?.serviceGeneration?.(arrivalAddress)
          assigned = this.inboxAssigned(arrivalAddress) && generation !== undefined
        }
      } catch { /* Receipt is transport-owned, not dependent on a healthy BOT store. */ }
      let assertAssignment = () => { if (!assigned || this.options?.serviceGeneration?.(arrivalAddress) !== generation || !this.inboxAssigned(arrivalAddress)) throw new ChannelAdmissionError('Arrival assignment changed; retained in inbox only', 403) }
      let source: ChannelSource = { version: 1, projectId: scope.projectId, connectionId: bot.id, platform: bot.platform as ChannelSource['platform'], conversationId: message.chatId,
        kind: message.passiveParentId ? 'thread' : message.isGroup === false ? 'direct' : message.chatId.startsWith('channel:') ? 'channel' : 'group',
        ...(message.passiveParentId ? { parentId: message.passiveParentId } : {}),
        ...(message.chatName ? { name: message.chatName.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 100) } : {}) }
      if (bot.platform === 'discord') {
        if (!(channel instanceof DiscordChannel)) throw new ChannelAdmissionError('Discord source verification unavailable', 403)
        const inspection = await channel.inspectReceipt(message.chatId, new AbortController().signal)
        assertLive()
        const location = inspection.location
        let snapshot: ReturnType<NonNullable<typeof discordAssignment>> | undefined
        try { snapshot = discordAssignment?.(location) } catch { /* Fail closed for execution, not transport recording. */ }
        assigned = !!snapshot?.assigned
        assertAssignment = () => { if (!snapshot) throw new ChannelAdmissionError('Arrival assignment unavailable', 403); snapshot.assertCurrent() }
        // Same live platform visibility and public-thread boundaries; no binding/participant authority is inferred.
        if (!inspection.canView || ![0, 1, 5, 10, 11].includes(location.type) || location.id !== message.chatId) throw new ChannelAdmissionError('Passive Discord visibility denied', 403)
        const isThread = location.type === 10 || location.type === 11
        // Discord channel parent IDs may refer to a category. Only public
        // thread types carry receipt ancestry; discard any adapter-supplied parent.
        delete source.parentId
        source = { ...source, kind: location.type === 1 ? 'direct' : isThread ? 'thread' : 'channel', botUserId: inspection.botUserId,
          ...(isThread && location.parentId ? { parentId: location.parentId } : {}), ...(location.guildId ? { guildId: location.guildId } : {}), ...(location.recipientId ? { recipientId: location.recipientId } : {}),
          ...(location.name ? { name: location.name.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 100) } : {}),
          ...(isThread && location.parentId && location.parentName ? { parentName: location.parentName.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 100) } : {}) }
      }
      // Recording is independent of BOT admission. Persist before any business
      // allowFrom/trigger/participant check; keep the arrival assignment frozen
      // so binding an inbox later never replays old messages into execution.
      try {
        await this.options?.messageStream?.append({ connection: bot.id, platform: bot.platform, conversation: source.conversationId,
          ...(source.parentId ? { parent: source.parentId } : {}), kind: 'created', message: message.platformMessageId ?? message.messageId,
          sender: message.senderId, content: message.content.slice(0, 32000) })
      } catch (error) { markIngressFailure(error, 'stream'); throw error }
      const receipt = await this.sessionManager.recordPassiveChannel(source, message, assertLive)
      if (!assigned && message.isGroup === true && (bot.platform === 'qq' || bot.platform === 'feishu')) this.options?.serviceDiscovery?.observe({ botInstanceId: bot.id, platform: bot.platform, conversationId: message.chatId, ...(source.name ? { name: source.name } : {}) }, { id: message.messageId, sender: message.senderId, text: message.content, state: 'not_enabled' })
      return { eligible: assigned && receipt.disposition !== 'filtered', fresh: receipt.disposition !== 'filtered', assertCurrent: () => { assertLive(); assertAssignment() } }
    })
    if (bot && scope) {
      if (!channel.setReceivePolicy && this.options?.routeInputPolicy) throw new ChannelSetupError('bot_adapter_scope_unavailable', 503)
      channel.setReceivePolicy?.(async (message, runPolicy) => {
        const verify = this.options!.instanceStore.accessGuard(bot.id)
        const guard = channel.connectionGuard?.()
        const assertSource = () => {
          verify(); guard?.()
          const current = this.options!.instanceStore.get(bot.id)
          if (this.closing || this.channels.get(key) !== channel || this.cleanupFailed.has(key) || this.needsApply.has(key) ||
            !current.enabled || message.channel !== channel.name || !channel.isAllowed(message.senderId))
            throw new ChannelAdmissionError('Platform source is unavailable', 403)
        }
        assertSource()
        if (!this.options?.routeInputPolicy) throw new ChannelAdmissionError('Platform input listener unavailable', 403)
        const address = { ...scope, conversationId: message.chatId }
        if (bot.platform === 'discord' ? !integration || !message.channelAdmissionId : !message.channelInputGuard || !this.inboxAssigned(address))
          throw new ChannelAdmissionError('Explicit BOT assignment and platform proof required', 403)
        if (bot.platform === 'wechat' && (message.isGroup !== false || message.chatId !== message.senderId))
          throw new ChannelAdmissionError('WeChat requires verified direct arrival', 403)
        await this.options.routeInputPolicy({ ...message, channelAddress: address, admin: false },
          async configuration => { assertSource(); message.channelInputGuard?.(); await runPolicy(configuration); assertSource() })
      })
    }
    if (bot && scope && ['qq', 'feishu'].includes(bot.platform)) channel.setGroupPreflight?.((chatId, name, message) => {
      if (this.closing || this.channels.get(key) !== channel || this.cleanupFailed.has(key) || this.needsApply.has(key)) return false
      const current = this.options!.instanceStore.get(bot.id)
      this.options!.instanceStore.assertAccess(bot.id)
      if (!current.enabled) return false
      const address = { ...scope, conversationId: chatId }
      const enabled = this.inboxAssigned(address)
      this.options?.serviceDiscovery?.observe({ botInstanceId: current.id, platform: current.platform as 'qq' | 'feishu', conversationId: chatId,
        ...(name ? { name: name.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 160) } : {}) }, message ? { ...message, state: !enabled ? 'not_enabled' : message.triggerEligible === false ? 'not_triggered' : 'received' } : undefined)
      return enabled
    })
    if (integration && bot?.platform === 'discord') {
      if (!channel.setDiscordIntegration) throw new ChannelSetupError('bot_adapter_scope_unavailable', 503)
      channel.setDiscordIntegration({
        processorStorageId: bot.id,
        admit: (input, signal) => integration.prepareIngress(bot.id, input, signal),
        classifyObservation: (proof,data,signal) => integration.classifyObservation(bot.id,proof,data,signal),
        observationScopes: data => integration.observationScopes(bot.id, data),
        observationRevision: scopeId => integration.observationRevision(bot.id, scopeId),
        runObservationPolicy: async (scopeId, runPolicy) => {
          const verify = this.options!.instanceStore.accessGuard(bot.id), guard = channel.connectionGuard?.()
          const run = async () => {
            verify(); guard?.()
            if (this.closing || this.channels.get(key) !== channel || !this.options!.instanceStore.get(bot.id).enabled)
              throw new ChannelAdmissionError('Observation source is unavailable', 403)
            await runPolicy()
            verify(); guard?.()
          }
          if (!this.options?.routeObservation) throw new ChannelAdmissionError('Observation input listener unavailable', 403)
          await this.options.routeObservation(bot.id, scopeId, run)
        },
        observe: (data,signal,scopeId) => integration.observe(bot.id,data,signal,scopeId),
        wakeObservation: (proof,items,semantic,signal) => {
          const wake = () => integration.wakeObservation(bot.id,proof,items,semantic,signal)
          if (!this.options?.routeObservation) throw new ChannelAdmissionError('Observation input listener unavailable', 403)
          return this.options.routeObservation(bot.id,proof.scopeId,wake)
        },
        discard: id => integration.discardAdmission(id),
        confirm: async (chatId, senderId, draftId, hash, signal) => { await integration.confirmChat(bot.id, chatId, senderId, draftId, hash, signal) },
        invalidate: () => integration.invalidateBot(bot.id),
      })
    }
    if (bot && scope && this.options?.messageStream) channel.setStreamCollector?.(async event => {
      const guard = channel.connectionGuard?.()
      if (this.closing || this.channels.get(key) !== channel || this.cleanupFailed.has(key) || this.needsApply.has(key)) throw new ChannelAdmissionError('Connection changed', 503)
      this.options!.instanceStore.assertAccess(bot.id)
      const current = this.options!.instanceStore.get(bot.id)
      if (!current.enabled) throw new ChannelAdmissionError('Bot disabled', 403)
      const stream = this.options!.messageStream!
      const prior = event.message ? stream.latest(bot.id, event.conversation, event.message) : undefined
      const sender = event.sender ?? prior?.sender
      let parent = event.parent ?? prior?.parent
      if (current.platform === 'discord') {
        if (!(channel instanceof DiscordChannel)) throw new ChannelAdmissionError('Discord source verification unavailable', 403)
        const inspection = await channel.inspectReceipt(event.conversation, new AbortController().signal)
        if (!inspection.canView || ![0, 1, 5, 10, 11].includes(inspection.location.type) || inspection.location.id !== event.conversation)
          throw new ChannelAdmissionError('Common Discord visibility denied', 403)
        parent = inspection.location.type === 10 || inspection.location.type === 11 ? inspection.location.parentId ?? undefined : undefined
      }
      this.options!.instanceStore.assertAccess(bot.id)
      if (this.closing || this.channels.get(key) !== channel || !this.options!.instanceStore.get(bot.id).enabled) throw new ChannelAdmissionError('Connection changed', 503)
      guard?.()
      // Actual transport events, including unbound discoveries and deletions
      // without a cached sender, are records only. No BOT processing is invoked.
      await stream.append({...event,parent,sender,connection:bot.id,platform:bot.platform})
    })
    channel.setReceiver(async message => {
      if (this.closing || this.channels.get(key) !== channel || this.cleanupFailed.has(key) || this.needsApply.has(key)) {
        throw new ChannelAdmissionError('The source bot connection is unavailable', 503)
      }
      if (bot && ['error', 'disconnected', 'restart-required'].includes(this.health.get(key)?.state ?? '')) {
        throw new ChannelAdmissionError('The source bot connection is unavailable', 503)
      }
      if (message.channel !== channel.name) throw new ChannelAdmissionError('Channel identity mismatch', 403)
      if (bot && scope) {
        this.options!.instanceStore.assertAccess(bot.id)
        const current = this.options!.instanceStore.get(bot.id)
        const address = { ...scope, conversationId: message.chatId }
        if (!current.enabled || !channel.isAllowed(message.senderId) || !this.options?.routeInputPolicy ||
          (current.platform === 'wechat' && (message.isGroup !== false || message.chatId !== message.senderId)) ||
          (current.platform === 'discord' ? !integration || !message.channelAdmissionId : !this.inboxAssigned(address) || !message.channelInputGuard)) {
          throw new ChannelAdmissionError('Explicit BOT assignment and platform proof required', 403)
        }
        message.channelInputGuard?.()
      }
      return this.receive({
        ...message, ...(scope ? { channelAddress: { ...scope, conversationId: message.chatId } } : {}),
        ...(bot ? { admin: false } : {}),
      })
    })
  }

  private inboxAssigned(address: ChannelAddress): boolean {
    if (address.platform === 'wechat') return this.options?.personalInboxAssigned?.(address) === true
    return (address.platform === 'qq' || address.platform === 'feishu') &&
      !!(this.options?.personalInboxAssigned?.(address) || this.options?.serviceAssigned?.(address))
  }

  pendingServiceGroups(connectionId: string) {
    const bot = this.options?.instanceStore.list().find(bot => bot.id === connectionId)
    if (!bot || (bot.platform !== 'qq' && bot.platform !== 'feishu')) return []
    return (this.options?.serviceDiscovery?.list() ?? []).filter(entry => entry.botInstanceId === bot.id && entry.platform === bot.platform &&
      !this.inboxAssigned({ projectId: this.projectId!, botInstanceId: bot.id, platform: bot.platform,
        conversationId: entry.conversationId }))
  }

  private resolveKey(name: string, address?: ChannelAddress): string | undefined {
    if (!this.options) return address ? undefined : name
    if (address) {
      if (address.projectId !== this.projectId || address.platform !== name) return undefined
      const bot = this.options.instanceStore.list().find(bot => bot.id === address.botInstanceId)
      return bot?.platform === name && !address.legacySessionId ? bot.id : undefined
    }

    if (name === 'web' || name === 'virtual') return name
    return undefined
  }

  discordTransport(): DiscordIntegrationTransport {
    const channel = (connectionId: string) => {
      const value = this.availableByKey(connectionId)
      if (!(value instanceof DiscordChannel) || this.closing) throw new ChannelAdmissionError('The Discord Bot must be connected.', 503)
      return value
    }
    const run = async <T>(connectionId: string, operation: (value: DiscordChannel) => Promise<T>): Promise<T> => {
      const value = channel(connectionId), verify = value.connectionGuard()
      const result = await value.withConnection(() => operation(value))
      verify()
      if (channel(connectionId) !== value) throw new ChannelAdmissionError('The Discord connection changed.', 503)
      return result
    }
    return {
      directory: (connectionId, guildId, after, signal) => run(connectionId, value => value.directory(guildId, after, signal)),
      inspect: (connectionId, chatId, senderId, signal) => run(connectionId, value => value.inspectConversation(chatId, senderId, signal)),
      assertHistory: (connectionId, chatId, senderId, audienceId, scope, signal) => run(connectionId, value => value.assertScopedHistory(chatId, senderId, audienceId, scope, signal)),
      inspectTarget: (connectionId, target, signal) => run(connectionId, value => value.inspectTarget(target, signal)),
      members: (connectionId, guildId, query, signal) => run(connectionId, value => value.members(guildId, query, signal)),
    }
  }

  async admitStreamHistory(connectionId:string,conversation:string,sender:string,message:string,signal:AbortSignal):Promise<boolean> {
    this.assertStreamAccess(connectionId,conversation)
    const bot=this.options!.instanceStore.get(connectionId),channel=this.availableByKey(connectionId)
    if(!channel || !channel.isAllowed(sender)) return false
    if(bot.platform==='discord') {
      if(!this.options?.discordIntegration) return false
      try {
        const proof=await this.options.discordIntegration.prepareIngress(connectionId,{chatId:conversation,senderId:sender,messageId:message},signal)
        this.options.discordIntegration.discardAdmission(proof.admissionId)
        this.assertStreamAccess(connectionId,conversation)
        return true
      } catch(error) {signal.throwIfAborted();if(error instanceof IntegrationError && error.status===403)return false;throw error}
    }
    return true
  }

  assertStreamAccess(connectionId: string, conversation?: string): void {
    const bot = this.options?.instanceStore.get(connectionId)
    if (!bot || !bot.enabled || bot.projectId !== this.projectId) throw new Error('Channel connection is not available in this Project')
    this.options!.instanceStore.assertAccess(connectionId)
    if (!conversation) return
    if (bot.platform === 'discord') {
      const parent = this.options?.messageStream?.directory().find(e => e.connection === connectionId && e.conversation === conversation)?.parent
      if (!this.options?.discordIntegration?.streamAssigned(connectionId, conversation, parent)) throw new Error('Explicit Discord service assignment required')
    } else if (!this.inboxAssigned({ projectId: bot.projectId, botInstanceId: connectionId, platform: bot.platform, conversationId: conversation })) {
      throw new Error('Explicit BOT inbox assignment required')
    }
  }

  /** Strict receipt-returning SDK adapter. The caller supplies only the host-bound
   * original address, never a model-selected destination. Discord keeps its
   * existing inspected REST adapter. No message is placed on the outbound bus. */
  async sendBotText(address: ChannelAddress, content: string, signal: AbortSignal): Promise<{ id: string }> {
    signal.throwIfAborted()
    if (!this.options || this.closing || address.projectId !== this.projectId || !['qq', 'feishu'].includes(address.platform)) throw new Error('Explicit BOT send Project/platform is unavailable.')
    if (typeof content !== 'string' || !content.trim() || content.length > 2000) throw new Error('Explicit BOT text must contain 1–2000 characters.')
    const key = this.resolveKey(address.platform, address)
    const bot = key ? this.options.instanceStore.get(key) : undefined
    if (!bot || bot.projectId !== this.projectId || bot.platform !== address.platform) throw new Error('Explicit BOT send requires the original Connection.')
    if (!this.options.serviceAssigned?.(address)) throw new Error('Explicit BOT send requires an active exact Service assignment.')
    this.assertStreamAccess(bot.id, address.conversationId)
    const channel = this.availableByKey(bot.id)
    if (!(address.platform === 'qq' && channel instanceof QQChannel || address.platform === 'feishu' && channel instanceof FeishuChannel)) throw new Error('The original BOT connection must be connected.')
    const verify = channel.connectionGuard(), verifyAccess = this.options.instanceStore.accessGuard(bot.id)
    const generation = this.options.serviceGeneration?.(address)
    const guard = () => {
      signal.throwIfAborted(); verify(); verifyAccess()
      if (!generation || generation !== this.options?.serviceGeneration?.(address) || !this.options?.serviceAssigned?.(address)) throw new Error('Service assignment is no longer active')
      this.assertStreamAccess(bot.id, address.conversationId)
      if (this.closing || this.availableByKey(bot.id) !== channel) throw new Error('The original BOT connection changed.')
    }
    const result = await channel.withDeliveryGuard(async () => guard(), () => channel.withConnection(async () => {
      guard()
      const id = channel instanceof FeishuChannel
        ? await channel.sendExplicitText(address.conversationId, content, signal, guard)
        : await channel.sendExplicitText(address.conversationId, content, signal)
      guard()
      if (typeof id !== 'string' || !id) throw new Error('The platform did not return a valid message receipt.')
      return { id }
    })).catch(error => { guard(); throw error })
    guard()
    return result
  }

  async trustedDiscordRequest(connectionId: string, path: string, init: RequestInit): Promise<unknown> {
    const bot = this.options?.instanceStore.list().find(value => value.id === connectionId && value.platform === 'discord')
    if (!bot || this.closing) throw new Error('Discord Bot is not in this Project')
    this.options!.instanceStore.assertAccess(connectionId)
    const channel = this.availableByKey(connectionId)
    if (!(channel instanceof DiscordChannel)) throw new Error('Discord Bot must be connected')
    const verify = channel.connectionGuard()
    const result = await channel.withConnection(() => channel.trustedWebRequest(path, init))
    verify()
    if (this.availableByKey(connectionId) !== channel) throw new Error('Discord connection changed')
    return result
  }

  private availableByKey(name: string): BaseChannel | undefined {
    if (this.transportsStopping) return undefined
    if (isChannelId(name) || (this.options && name !== 'web')) {
      if (this.cleanupFailed.has(name) || this.needsApply.has(name)) return undefined
      const state = this.health.get(name)?.state
      if (state !== 'connected' && state !== 'running') return undefined
    }
    return this.channels.get(name)
  }

  private availableChannel(name: string, address?: ChannelAddress): BaseChannel | undefined {
    const key = this.resolveKey(name, address)
    return key ? this.availableByKey(key) : undefined
  }

  private operationChannel(context: ChannelOperationContext): BaseChannel {
    context.signal.throwIfAborted()
    if (context.remoteWorkdir) throw new ChannelAdmissionError('Channel operations do not support remote workdirs', 403)
    if (!this.options || context.projectId !== this.projectId || this.closing || this.scope?.closed) {
      throw new ChannelAdmissionError('Channel operations require the owning active Project', 403)
    }
    const address = context.channelAddress
    if (!address || address.projectId !== this.projectId || address.platform !== context.channel
      || address.conversationId !== context.chatId || channelSessionId(address) !== context.sessionId) {
      throw new ChannelAdmissionError('Channel operations require the current bot conversation', 403)
    }
    if (context.inputSource !== 'user' || !context.senderId?.trim()) {
      throw new ChannelAdmissionError('Channel operations require an authenticated channel user', 403)
    }
    const channel = this.availableChannel(context.channel, address)
    if (!channel) throw new ChannelAdmissionError('The source bot connection is unavailable', 503)
    if (!channel.isAllowed(context.senderId)) throw new ChannelAdmissionError('Sender is not authorized', 403)
    return channel
  }

  getOperations(context: ChannelOperationContext) {
    const channel = this.operationChannel(context)
    return {
      platform: channel.name, conversationId: context.chatId,
      operations: channel.executeOperation ? [...(channel.operationNames ?? [])] : [],
      authorization: 'Availability is not permission. Each invocation checks the current bot, conversation, sender and platform permissions.',
    }
  }

  async executeOperation(request: ChannelOperationRequest, context: ChannelOperationContext): Promise<unknown> {
    const channel = this.operationChannel(context)
    if (!channel.executeOperation || !channel.operationNames?.includes(request.name)) {
      throw new ChannelAdmissionError(`Operation "${request.name}" is not implemented for ${channel.name}`, 403)
    }
    const verify = channel.connectionGuard?.()
    const run = () => channel.executeOperation!(request, {
      sessionId: context.sessionId, discordAttachmentBytes: context.discordAttachmentBytes, discordReadNotBefore: context.discordReadNotBefore, discordReadScope: context.discordReadScope, chatId: context.chatId, senderId: context.senderId, platformMessageId: context.platformMessageId, signal: context.signal,
    })
    const result = await (channel.withConnection ? channel.withConnection(run) : run())
    verify?.()
    if (this.operationChannel(context) !== channel) {
      throw new ChannelAdmissionError('The source bot connection has changed', 503)
    }
    return result
  }

  isTrustedConversation(name: string, chatId: string, address?: ChannelAddress): boolean {
    if (address && address.conversationId !== chatId) return false
    const key = this.resolveKey(name, address)
    if (!key) return false
    if (this.options) return this.options.trustedConversation?.(key, chatId) === true
    const config = isChannelId(name) ? this.config.channels[name] : undefined
    return config?.trustedChats?.includes(chatId) === true
  }

  private invalidateAudienceIfChanged(previous?: string[], next?: string[]): void {
    if (JSON.stringify(previous ?? []) !== JSON.stringify(next ?? [])) {
      this.sessionManager.invalidateSystemPrompts()
    }
  }

  async getCapabilities(name: string, chatId: string, address?: ChannelAddress): Promise<ChannelCapabilities> {
    if (address && address.conversationId !== chatId) return unavailableCapabilities()
    const channel = this.availableChannel(name, address)
    if (!channel?.getCapabilities) return unavailableCapabilities()
    try {
      const verify = channel.connectionGuard?.()
      const capabilities = await (channel.withConnection
        ? channel.withConnection(() => channel.getCapabilities!(chatId))
        : channel.getCapabilities(chatId))
      verify?.()
      if (this.availableChannel(name, address) !== channel) return unavailableCapabilities()
      return {
        ...capabilities,
        threads: channel.createThread ? capabilities.threads : 'none',
        decisions: capabilities.decisions,
      }
    } catch {
      console.warn(`[channel-manager] Could not resolve capabilities for ${name}`)
      return unavailableCapabilities()
    }
  }

  private createChannel(id: ChannelId, config = this.config, bot?: BotInstance): BaseChannel {
    if (id === 'wechat') {
      if (!bot) throw new ChannelSetupError('wechat_connection_required')
      return new WeChatChannel(this.bus, {
        workspace: config.agent.workspace, allowFrom: config.channels.wechat?.allowFrom,
        storageDirectory: projectStoragePath(config.agent.workspace, 'wechat', bot.id), scoped: true,
      })
    }
    const ch = {
      discord: config.channels.discord ?? { enabled: false, triggerMode: 'mention' as const, reactionEmoji: '👀' },
      feishu: config.channels.feishu ?? { enabled: false },
      qq: config.channels.qq ?? { enabled: false, sandbox: false, markdown: true, triggerMode: 'mention' as const },
    }
    if (id === 'discord') {
      return new DiscordChannel(this.bus, {
        token: ch.discord.token ?? '',
        allowFrom: ch.discord.allowFrom,
        reactionEmoji: ch.discord.reactionEmoji,
        memberIntent: ch.discord.memberIntent,
        workspace: this.config.agent.workspace,
        adminChats: ch.discord.adminChats,
        sessionManager: this.sessionManager,
      })
    }

    if (id === 'feishu') {
      return new FeishuChannel(this.bus, {
        appId: ch.feishu.appId ?? '',
        appSecret: ch.feishu.appSecret ?? '',
        encryptKey: ch.feishu.encryptKey,
        verificationToken: ch.feishu.verificationToken,
        sessionManager: this.sessionManager,
        allowFrom: ch.feishu.allowFrom,
        workspace: this.config.agent.workspace,
        adminChats: ch.feishu.adminChats,
      })
    }

    return new QQChannel(this.bus, {
      appId: ch.qq.appId ?? '',
      secret: ch.qq.secret ?? '',
      token: ch.qq.token,
      sandbox: ch.qq.sandbox,
      intents: ch.qq.intents,
      markdown: ch.qq.markdown,
      allowFrom: ch.qq.allowFrom,
      workspace: this.config.agent.workspace,
      adminChats: ch.qq.adminChats,
    })
  }

  status(id: ChannelId): ChannelSetupStatus {
    return channelSetupStatus(id, this.config.channels, this.health.get(id))
  }

  updateConfig(config: Config): void {
    if (this.options) {
      this.config = config
      return
    }
    this.configRevision++
    const previous = this.config
    this.config = config
    for (const id of CHANNEL_IDS) {
      this.invalidateAudienceIfChanged(previous.channels[id]?.trustedChats, config.channels[id]?.trustedChats)
      if (JSON.stringify(previous.channels[id]) !== JSON.stringify(config.channels[id])) {
        this.needsApply.add(id)
        this.health.set(id, {
          state: 'restart-required',
          message: 'Configuration changed outside channel setup. Save in Channels to apply it, or restart the backend.',
        })
      }
    }
  }

  updateChannel(id: ChannelId, persist: (active: Config) => Promise<Config>): Promise<ChannelSetupStatus> {
    const operation = this.operations.then(async () => {
      if (this.closing) throw new ChannelSetupError('channels_stopping', 503)
      if (this.cleanupFailed.has(id)) throw new ChannelSetupError('channel_restart_required', 503)
      const revision = this.configRevision
      const saved = await persist(this.config)
      if (revision === this.configRevision) {
        const previous = this.config.channels[id]?.trustedChats
        this.config = saved
        this.invalidateAudienceIfChanged(previous, saved.channels[id]?.trustedChats)
      }
      const previous = this.channels.get(id)
      if (previous) {
        this.channels.delete(id)
        try {
          await previous.stop()
        } catch (error) {
          this.logLifecycleFailure(id, 'stop', error)
          this.cleanupFailed.add(id)
          this.channels.set(id, previous)
          previous.setStatusListener?.(() => {})
          this.health.set(id, { state: 'restart-required', message: 'The previous connection could not be stopped. Restart the backend before reconnecting.' })
          return this.status(id)
        }
      }
      this.health.delete(id)
      this.needsApply.delete(id)
      if (this.config.channels[id]?.enabled && !this.closing && this.app) {
        await this.startChannel(id, this.install(id))
      }
      return this.status(id)
    })
    this.operations = operation.catch(() => {})
    return operation
  }

  private async startChannel(id: string, channel: BaseChannel): Promise<void> {
    this.health.set(id, { state: 'connecting' })
    try {
      if (this.options) {
        const bot = this.options.instanceStore.get(id)
        if (bot.platform !== 'discord' && bot.platform !== 'wechat') {
          const config: Record<string, unknown> = bot.config
          this.claimIdentity(channel, `${bot.platform}:app:${config.appId}`)
        }
      }
      await channel.start(this.app!)
      if (this.closing) return
      // Only transport callbacks can claim connection readiness.
      if (!channel.setStatusListener) this.health.set(id, { state: 'running' })
    } catch (error) {
      this.logLifecycleFailure(id, 'start', error)
      try {
        await channel.stop()
        this.releaseIdentity(channel)
        this.channels.delete(id)
        this.health.set(id, { state: 'error', message: error instanceof ChannelSetupError
          ? error.code : error instanceof ChannelConnectionError ? error.message
          : 'Connection failed. Check credentials, platform permissions, and network access.' })
      } catch (cleanupError) {
        this.logLifecycleFailure(id, 'cleanup-after-start-failure', cleanupError)
        this.cleanupFailed.add(id)
        channel.setStatusListener?.(() => {})
        this.health.set(id, { state: 'restart-required', message: 'Connection cleanup failed. Restart the backend before reconnecting.' })
      }
    } finally {
      this.backgroundStarts.delete(channel)
    }
  }

  /**
   * Start all channels and the outbound dispatch loop.
   * Each channel receives the gateway Hono app to register its own routes.
   * Local readiness may omit external connections; their lifecycle remains owned here.
   */
  startAll(app: Hono, options: { waitForConnections?: boolean } = {}): Promise<void> {
    return this.inScope(() => this.startChannels(app, options.waitForConnections ?? true))
  }

  private async startChannels(app: Hono, waitForConnections: boolean): Promise<void> {
    if (this.running) return
    if (this.closing) throw new ChannelSetupError('channels_stopping', 503)
    if (this.options) {
      const owner = scopedApps.get(app)
      if (owner && owner !== this) throw new ChannelSetupError('bot_gateway_scope_already_bound', 503)
      scopedApps.set(app, this)
    }
    this.app = app
    FeishuChannel.registerRoutes(app, !!this.options)
    this.running = true
    this.unsubscribeNetwork = onBackendNetworkChanged(() => {
      void this.refreshFailedDiscordConnections().catch(() => console.error('[channel-manager] Discord network refresh failed'))
    })

    // Keep the observer alive through the outbound drain, even after the agent stops.
    if (this.options) this.failureSubscription = this.bus.on('channel.delivery.failed', fact => {
      if (fact?.channel !== 'qq') return
      const write = this.inScope(() => this.recordDeliveryFailure(fact)).catch(() => {
        console.error('[channel-manager] Could not record QQ delivery failure')
      })
      this.deliveryReceipts.add(write)
      void write.then(() => this.deliveryReceipts.delete(write))
    })

    // Start outbound dispatcher
    this.dispatchController = new AbortController()
    const unregister = this.projectId ? registerQQDispatcher(this.bus, this.projectId) : undefined
    this.dispatchTask = this.dispatchOutbound(this.dispatchController.signal).finally(unregister)

    // Start each channel
    const localStarts: Promise<void>[] = []
    const starts = Array.from(this.channels.entries()).map(([key, ch]) => {
      if (!waitForConnections && isChannelId(ch.name)) this.backgroundStarts.add(ch)
      const starting = (async () => {
        try {
          if (isChannelId(ch.name)) {
            await this.startChannel(key, ch)
            return
          }
          await ch.start(app)
          console.info(`[channel-manager] Channel started: ${ch.name}`)
        } catch (err) {
          console.error(
            `[channel-manager] Channel failed to start: ${ch.name}`,
            err,
          )
          if (!isChannelId(ch.name)) throw err
        }
      })()
      if (!isChannelId(ch.name)) localStarts.push(starting)
      return starting
    })

    this.operations = Promise.allSettled(starts)
    await (waitForConnections ? this.operations : Promise.all(localStarts))
  }

  /**
   * After producers quiesce, drain outbound work before stopping channels.
   * Cancels an idle consume wait without cancelling in-flight sends.
   */
  stopAll(): Promise<void> {
    return this.shutdownTask ??= this.inScope(() => this.stopChannels())
  }

  beginShutdown(): void {
    this.unsubscribeNetwork?.()
    this.unsubscribeNetwork = undefined
    this.closing = true
  }

  private async stopChannels(): Promise<void> {
    this.beginShutdown()
    await Promise.all(Array.from(this.backgroundStarts, async channel => {
      try { await channel.stop() }
      catch { console.error(`[channel-manager] Starting channel cleanup failed: ${channel.name}`) }
    }))
    await this.operations
    this.running = false
    this.dispatchController?.abort()
    await this.dispatchTask
    if (this.failureSubscription) this.bus.off(this.failureSubscription)
    this.failureSubscription = undefined
    await Promise.all(this.deliveryReceipts)
    this.dispatchTask = undefined
    this.dispatchController = undefined
    this.transportsStopping = true
    for (const ch of this.channels.values()) {
      try {
        await ch.stop()
        this.releaseIdentity(ch)
      } catch {
        console.error(`[channel-manager] Channel cleanup failed: ${ch.name}`)
      }
    }
    await this.options?.messageStream?.drain()
    try { this.options?.serviceDiscovery?.flush() }
    catch { console.error('[channel-manager] Service discovery metadata could not be saved') }
  }

  /**
   * Create a thread in the specified channel.
   * Returns null for unsupported threads or a missing legacy channel.
   * An explicitly addressed unavailable bot is an error, never a fallback.
   */
  async createThread(
    channelName: string,
    parentChatId: string,
    name: string,
    address?: ChannelAddress,
  ): Promise<string | null> {
    if (address && address.conversationId !== parentChatId) throw new YieldError('invalid_request', 'Invalid thread destination.')
    const ch = this.availableChannel(channelName, address)
    if (address && !ch) throw new YieldError('unavailable', 'The source bot is unavailable.')
    if (!ch || !ch.createThread) return null
    const verify = ch.connectionGuard?.()
    const capabilities = await this.getCapabilities(channelName, parentChatId, address)
    verify?.()
    if (this.availableChannel(channelName, address) !== ch) throw new YieldError('unavailable', 'The source bot connection has changed.')
    if (capabilities.threads === 'none') return null
    const thread = await (ch.withConnection ? ch.withConnection(() => ch.createThread!(parentChatId, name))
      : ch.createThread(parentChatId, name))
    verify?.()
    if (this.availableChannel(channelName, address) !== ch) throw new YieldError('unavailable', 'The source bot connection has changed.')
    return thread
  }

  private async recordDeliveryFailure(fact: BusTopics['channel.delivery.failed']): Promise<void> {
    const address = fact.channelAddress
    if (!this.projectId || fact.projectId !== this.projectId || address?.projectId !== this.projectId
      || address.platform !== 'qq' || address.conversationId !== fact.chatId) return
    const id = channelSessionId(address)
    const state = this.sessionManager.getSessionState(id)
    if (state?.projectId !== this.projectId || state.sessionId !== id) return

    // Display-only timeline receipt. Never copy error text, reply IDs or message content.
    await this.sessionManager.recordCommandResult(id, {
      id: crypto.randomUUID(), command: 'QQ', failed: true, timestamp: new Date().toISOString(),
      output: isQQDeliveryKind(fact.kind) ? fact.kind : 'unknown',
    })
    this.options?.realtime?.invalidateSessions(id, undefined, ['history'])
    this.options?.realtime?.chat(id, { event: 'conversation_history_changed' })
  }

  async deliver(msg: OutboundMessage): Promise<void> {
    if (msg.channelAddress && msg.channelAddress.conversationId !== msg.chatId) throw new YieldError('invalid_request', 'Invalid bot destination.')
    const key = this.resolveKey(msg.channel, msg.channelAddress)
    const channel = key ? this.availableByKey(key) : undefined
    if (!channel) throw new YieldError('unavailable', 'The source bot is unavailable.')
    const verify = channel.connectionGuard?.()
    const address = msg.channelAddress
    const scoped = this.options && isChannelId(msg.channel)
    const verifyAccess = scoped && key ? this.options!.instanceStore.accessGuard(key) : undefined
    const personal = !!address && this.inboxAssigned(address) && this.options?.personalInboxAssigned?.(address) === true
    const integration = scoped && msg.channel === 'discord' ? this.options?.discordIntegration : undefined
    if (scoped && !personal && msg.inferenceError) return // Web observers only.
    const guard = async () => {
      if (!scoped) return
      verify?.()
      if (!address || !key || this.availableByKey(key) !== channel)
        throw new YieldError('unavailable', 'The source bot is unavailable.')
      const store = this.options!.instanceStore
      verifyAccess?.()
      const current = store.get(key)
      if (!current.enabled || current.platform !== address.platform) throw new YieldError('unavailable', 'The source bot is unavailable.')
      if (integration) await integration.assertDelivery(msg, this.dispatchController?.signal ?? new AbortController().signal)
      else if (personal && this.options?.personalInboxAssigned?.(address)) assertPersonalOutput(msg)
      else if (!personal && (current.platform === 'qq' || current.platform === 'feishu') && this.options?.serviceAssigned?.(address)) assertServiceOutput(msg)
      else throw new YieldError('unavailable', 'BOT assignment is no longer active')
      verify?.(); verifyAccess?.()
    }
    const send = () => channel.onMessage(msg)
    const run = async () => {
      await guard()
      verify?.(); verifyAccess?.()
      if (scoped && channel.withDeliveryGuard) await channel.withDeliveryGuard(guard, send)
      else await send()
    }
    if (channel.withConnection) await channel.withConnection(run)
    else await run()
    verify?.()
  }

  /**
   * Continuously consume outbound messages and route them to the correct channel.
   */
  private async dispatchOutbound(signal: AbortSignal): Promise<void> {
    while (this.running || this.bus.hasQueued('message.outbound')) {
      let waiting = true
      let redactError = false
      try {
        const msg: OutboundMessage = await this.bus.consume(
          'message.outbound',
          this.running ? { signal } : undefined,
        )
        waiting = false
        // Fresh automation runs (including the system organizer) publish tool
        // pairs and replies for bus observers. Their chatId is a run ID, not a
        // recipient. Never discard an explicitly addressed delivery here.
        if (!msg.channelAddress && (msg.channel === 'cron' || msg.channel === 'work-organizer')) continue
        if (this.options && msg.channel !== 'virtual') {
          try {
            // MessageTool has already admitted this user envelope into the
            // target inbox. Its bus projection isn't a QQ bot reply; history
            // observers get the persisted append. Never mint a send lease for
            // the sender or bypass validation for conflicting destinations.
            const address = msg.channelAddress
            if (msg.channel === 'qq' && msg.event === 'response' && msg.done === false
              && msg.sessionMessage?.role === 'user' && !msg.boundary && !msg.finalAnswer
              && address && address.conversationId === msg.chatId && this.resolveKey(msg.channel, address)) {
              const id = channelSessionId(address)
              const target = this.sessionManager.getSessionState(id)
              if (target?.projectId === this.projectId && target?.sessionId === id) continue
            }
            await this.deliver(msg)
            settleQQDelivery(msg)
          } catch (error) {
            settleQQDelivery(msg, error instanceof QQDeliveryError ? error : undefined)
            const safeDeliveryError = error instanceof QQDeliveryError || error instanceof WeixinDeliveryError
            const reason = safeDeliveryError ? error.message : 'source_bot_unavailable'
            console.error(safeDeliveryError
              ? `[channel-manager] ${reason}`
              : `[channel-manager] Source bot delivery unavailable ${deliveryDiagnostic(msg, this.options.projectId, error)}`)
            if (msg.channel === 'qq' && (msg.event !== 'response' || !msg.done)) continue
            this.bus.emit('channel.delivery.failed', {
              projectId: this.options.projectId, channelAddress: msg.channelAddress,
              channel: msg.channel, chatId: msg.chatId, error: reason,
              ...(msg.channel === 'qq' ? {
                kind: error instanceof QQDeliveryError ? error.kind : 'unknown',
                outcome: error instanceof QQDeliveryError ? error.outcome : 'unknown',
              } : {}),
            })
          }
          continue
        }
        redactError = isChannelId(msg.channel)
        if (isChannelId(msg.channel) && this.cleanupFailed.has(msg.channel)) {
          console.error(`[channel-manager] Channel requires restart before delivery: ${msg.channel}`)
          continue
        }
        // Once dequeued, finish delivery before stopping the channels. Do not
        // discard an in-flight message if stopAll() races with consume().
        const ch = this.channels.get(msg.channel)
        if (!ch) {
          // virtual channels are handled via bus.on('message.outbound')
          if (msg.channel !== 'virtual') {
            console.warn(
              `[channel-manager] No channel found for outbound message: ${msg.channel}`,
            )
          }
          continue
        }

        await ch.onMessage(msg)
      } catch (err) {
        if (waiting && (
          (signal.aborted && err === signal.reason) ||
          (err instanceof DOMException && err.name === 'AbortError')
        )) {
          if (this.running) break
          continue
        }
        console.error(
          '[channel-manager] Error dispatching outbound message',
          redactError ? new Error('Channel delivery failed') : err,
        )
      }
    }
  }
}
