import { createHash } from 'node:crypto'
import { z } from 'zod'
import { channelSessionId } from '../bus/events.ts'
import type { CronJob, CronService } from '../cron/service.ts'
import type { DeliverInput } from '../sessions/input.ts'
import { conversationBindingKey } from './contracts.ts'
import { BotWakeSchema, type BotHostScope, type BotWake } from './host-contract.ts'
import { bindingSubscribed, type BotDefinition } from './sdk.ts'

const request = z.discriminatedUnion('action', [
  z.object({ action: z.literal('inspect') }).strict(),
  z.object({ action: z.literal('stop') }).strict(),
  z.object({ action: z.literal('set'), intervalMinutes: z.number().int().min(1).max(10080) }).strict(),
])
export const botWakeJobId = (scope: BotHostScope) => 'bot-wake:' + createHash('sha256').update(JSON.stringify([scope.projectId, scope.botId, scope.bindingKey, scope.sessionId])).digest('hex')

/** Derive the declarative wake schedules declared on enabled, subscribed bindings of deployed BOTs. */
export function declarativeBotWakes(
  projectId: string,
  deployments: ReadonlyArray<{ bot: BotDefinition; revision: string; enabled: boolean }>,
): Array<{ id: string; wake: BotWake }> {
  const desired: Array<{ id: string; wake: BotWake }> = []
  for (const { bot, revision, enabled } of deployments) {
    if (!enabled) continue
    for (const binding of bot.bindings) {
      if (!binding.wake || !binding.enabled || !bindingSubscribed(bot, binding)) continue
      if (binding.platform === 'wechat') continue
      let conversationId: string
      let bindingKey: string
      if (binding.platform === 'discord') {
        if (binding.observation || binding.target.kind !== 'channel') continue
        conversationId = binding.target.channelId
        bindingKey = binding.id
      } else {
        conversationId = binding.conversationId
        bindingKey = conversationBindingKey(binding)
      }
      const address = { projectId, botInstanceId: binding.botInstanceId, platform: binding.platform, conversationId } as const
      const sessionId = channelSessionId(address)
      const wake = BotWakeSchema.parse({
        projectId,
        botId: bot.id,
        revision,
        bindingKey,
        sessionId,
        address,
        intervalMinutes: binding.wake.intervalMinutes,
        ...(binding.wake.prompt ? { prompt: binding.wake.prompt } : {}),
        declarative: true,
      })
      desired.push({ id: botWakeJobId(wake), wake })
    }
  }
  return desired
}

/** Uses the existing durable CronService inventory and Session admission queue.
 * Ticks carry no source cursor. Source progress is explicitly acked through the
 * existing watermark SDK only after successful consumption, never on admission.
 */
export class BotWakes {
  constructor(private cron: CronService, private deliver: DeliverInput,
    private authorize: (scope: BotHostScope) => void) {}
  async execute(scope: BotHostScope, input: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted(); this.authorize(scope)
    const args = request.parse(input), id = botWakeJobId(scope)
    const old = this.cron.listJobs().find(job => job.id === id)
    if (args.action === 'inspect') return { enabled: !!old && old.enabled !== false && old.botWake?.revision === scope.revision, intervalMinutes: old?.botWake?.intervalMinutes }
    if (args.action === 'stop') { this.cron.removeJob(id); await this.cron.flush(); return { enabled: false } }
    const wake = BotWakeSchema.parse({ ...scope, intervalMinutes: args.intervalMinutes })
    if (old && JSON.stringify(old.botWake) === JSON.stringify(wake) && old.enabled !== false) { await this.cron.flush(); return { enabled: true, intervalMinutes: args.intervalMinutes } }
    if (!old && this.cron.listJobs().filter(job => job.botWake?.botId === scope.botId).length >= 1000) throw new Error('BOT wake quota exceeded.')
    // Update in-place when replacing an existing wake job so its Workflow schedule ID is not retired.
    await this.cron.upsertBotWakeJob(id, { name: `BOT ${scope.botId} wake`, session: 'existing', schedule: `every ${args.intervalMinutes}m`, target: { sessionId: scope.sessionId }, botWake: wake })
    await this.cron.flush()
    signal.throwIfAborted(); this.authorize(scope)
    return { enabled: true, intervalMinutes: args.intervalMinutes }
  }
  /** Reconcile declarative `binding.wake` entries from deployed BOT packages against CronService.
   * Only manages declarative wake jobs; imperative `ctx.wake` jobs stay untouched unless superseded. */
  async syncDeclared(
    projectId: string,
    deployments: ReadonlyArray<{ bot: BotDefinition; revision: string; enabled: boolean }>,
  ): Promise<void> {
    const desired = declarativeBotWakes(projectId, deployments)
    const desiredMap = new Map(desired.map(item => [item.id, item.wake]))
    let changed = false
    for (const job of this.cron.listJobs()) {
      if (!job.botWake?.declarative || job.botWake.projectId !== projectId) continue
      const next = desiredMap.get(job.id)
      if (!next) {
        this.cron.removeJob(job.id)
        changed = true
      } else if (JSON.stringify(job.botWake) !== JSON.stringify(next) || job.enabled === false) {
        await this.cron.upsertBotWakeJob(job.id, {
          name: `BOT ${next.botId} wake`,
          session: 'existing',
          schedule: `every ${next.intervalMinutes}m`,
          target: { sessionId: next.sessionId },
          botWake: next,
        })
        changed = true
      }
      desiredMap.delete(job.id)
    }
    for (const [id, next] of desiredMap) {
      await this.cron.upsertBotWakeJob(id, {
        name: `BOT ${next.botId} wake`,
        session: 'existing',
        schedule: `every ${next.intervalMinutes}m`,
        target: { sessionId: next.sessionId },
        botWake: next,
      })
      changed = true
    }
    if (changed) await this.cron.flush()
  }
  async dispatch(job: CronJob, signal: AbortSignal, now = Date.now()): Promise<void> {
    signal.throwIfAborted()
    const wake = BotWakeSchema.parse(job.botWake)
    if (job.id !== botWakeJobId(wake) || job.target?.sessionId !== wake.sessionId) throw new Error('Invalid BOT wake target.')
    const current = this.cron.listJobs().find(value => value.id === job.id)
    if (!current || current.enabled === false || JSON.stringify(current.botWake) !== JSON.stringify(wake)) return
    const { intervalMinutes: _interval, prompt, declarative: _declarative, ...scope } = wake
    this.authorize(scope)
    // Stable per schedule slot: retried tick admission is idempotent in the existing Session inbox.
    const id = `${job.id}:${wake.revision}:${wake.intervalMinutes}:${Math.floor(now / (wake.intervalMinutes * 60_000))}`
    const basePrompt = 'Scheduled BOT wake. Inspect incremental conversation updates using your authorized tools (`watermark`, `discord_history`, `feishu_history`, or custom tools backed by `ctx.messages` / `ctx.watermark`). Resume unfinished watermark batches before preparing new ranges, and ack only after processing succeeds. This turn is host-enforced silent: assistant text, tool chatter and failures are not sent to the conversation. Only an explicit approved send tool (`ctx.send.call`) may message the original conversation. No unassigned Work is automatically accepted.'
    const content = prompt ? `${basePrompt}\n\n${prompt}` : basePrompt
    await this.deliver(wake.sessionId, { kind: 'message', id, timestamp: new Date(now).toISOString(), policy: 'queue',
      source: { kind: 'event', eventId: id, type: 'bot-wake', source: 'bot-wake', isGroup: true },
      replyTo: { channel: wake.address.platform, chatId: wake.address.conversationId, channelAddress: wake.address },
      content })
  }
}