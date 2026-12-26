import { correctionRequest, type CorrectionRequest } from '../../agent/learning/recovery.ts'
import type { SessionManager } from '../../sessions/session-manager.ts'
import type { SlashCommandContext, SlashCommandHandler } from '../index.ts'
import { canRate, feedbackUnavailable, feedbackUsage, parseFeedback, type FeedbackRating } from '../../agent/learning/audit-feedback.ts'
import type { LEARNING_AUTOMATIONS } from '../../cron/contracts.ts'

export function createLearnCommand(
  sessions: SessionManager,
  trigger?: (pipeline: keyof typeof LEARNING_AUTOMATIONS) => Promise<unknown>,
  recover?: (request: CorrectionRequest) => void,
  recoveryStatus?: (batchId: string) => unknown,
  retryDiscordReflection?: () => Promise<unknown>,
  feedback?: (ctx: SlashCommandContext, id: string, rating: FeedbackRating) => string,
): SlashCommandHandler {
  const names = ['dreaming', 'encapsulator', 'soul-reflector', 'discord-reflector']
  const usage = `Usage: /learn <${names.join('|')}>`
  const outcome = (name: string, result: unknown) => result === false ? `No new activity for ${name}.`
    : `Triggered ${name}.${typeof result === 'string' ? ` Session: ${result}` : ''}`

  return {
    name: 'learn',
    description: `Trigger a learning pipeline. ${usage}; /learn recover for bounded correction queue help`,
    adminOnly: true,
    async execute(ctx, args): Promise<string> {
      if (/^feedback(?:\s|$)/i.test(args.trim())) {
        const action = parseFeedback(args)
        if (!action) return `Usage: ${feedbackUsage}`
        if (!feedback || !canRate(ctx, action.id, action.rating, sessions.getSessionState(ctx.sessionId), sessions.projectId)) {
          return feedbackUnavailable
        }
        return feedback(ctx, action.id, action.rating)
      }
      if (args.trim().startsWith('recover-status ')) {
        if (!recoveryStatus) throw new Error('Project correction recovery status is unavailable')
        return JSON.stringify(recoveryStatus(args.trim().slice(15)))
      }
      if (args.trim() === 'recover') return 'Usage: /learn recover <JSON>\nQueue one bounded correction on a parked encapsulator batch (no immediate execution). Fields: batchId, target, revision (current learned_skill read revision), correction, evidence (exact original assigned v: refs), changed (new evidence or deployed fix). Once admitted this slot cannot refill; failures stay parked for review. Query /learn recover-status <batchId> for request/state/error. Example: /learn recover {"batchId":"<parked UUID>","target":"existing-lesson","revision":"<current SHA256>","correction":"Replace obsolete requirement, preserve constraints","evidence":["v:<exact assigned ref>"],"changed":"Deployed exact patch support; evidence date/ref"}. No production queue is implied by this help.'
      if (args.trim().startsWith('recover ')) {
        if (!recover) throw new Error('Project correction recovery is unavailable')
        const request = correctionRequest.parse(JSON.parse(args.trim().slice(8)))
        recover(request)
        return `Queued correction recovery for ${request.batchId}; not executed. Normal encapsulator scheduling and enablement apply.`
      }
      const name = args.trim().toLowerCase()

      if (name === 'reflector') return 'Self reflection is context-driven; manual session scans are retired.'
      if (!name || name === 'help') {
        return `${usage}\n/learn dreaming (alias: encapsulator) or /learn soul-reflector.\n` +
          '/learn discord-reflector retries isolated Discord reflection only.\n' +
          (feedback ? `${feedbackUsage} (private owner Web only; replaces or clears your rating, no comments).\n` : '') +
          'Use /learn recover for bounded correction queue help; /learn recover-status <batchId> for status.'
      }
      if (name === 'discord-reflector') {
        if (!retryDiscordReflection) throw new Error('Discord reflection recovery is unavailable')
        return outcome(name, await retryDiscordReflection())
      }
      const pipeline = name === 'dreaming' || name === 'encapsulator' ? 'encapsulator'
        : name === 'soul-reflector' ? 'soulReflector' : undefined
      if (!pipeline) return `Unknown pipeline "${name}". Available: ${names.join(', ')}`
      if (!trigger) throw new Error('Project learning service is unavailable. Restart Main before retrying.')
      return outcome(pipeline === 'encapsulator' ? 'dreaming' : name, await trigger(pipeline))
    },
  }
}
