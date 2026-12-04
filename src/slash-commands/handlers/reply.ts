import type { SlashCommandHandler } from '../index.ts'
import type { SessionManager } from '../../sessions/session-manager.ts'
import { YieldError } from '../../sessions/input-request.ts'

export function createReplyCommand(sessions: SessionManager): SlashCommandHandler {
  return {
    name: 'reply',
    description: 'Answer or cancel a pending input request: /reply <request-id> cancel, or /reply <request-id> text <your response>.',
    adminOnly: false,
    async execute(ctx, args) {
      const match = /^(\S+)\s+(?:(cancel)|(text)(?:\s+([\s\S]*))?)$/.exec(args.trim())
      if (!match) return 'Error: use /reply <request-id> cancel, or /reply <request-id> text <your response>.'
      const input = sessions.inputs.get(ctx.sessionId)
      if (!input || input.id !== match[1]) return 'Error: this question is no longer pending. Use the current request ID.'
      try {
        const channel = ctx.msg.channel === 'web' ? undefined : ctx.msg.channel
        if (match[2] === 'cancel') {
          await sessions.inputs.cancelUser(ctx.sessionId, input.id, channel, ctx.msg.senderId)
          sessions.getActiveSession(ctx.sessionId)?.cancel()
          return 'Question cancelled.'
        }
        const answer = await sessions.inputs.replyUser(ctx.sessionId, input.id, match[4] ?? '', channel, ctx.msg.senderId)
        return `Answered: ${answer.text}`
      } catch (error) {
        if (!(error instanceof YieldError)) throw error
        return `Error: ${error.message}`
      }
    },
  }
}
