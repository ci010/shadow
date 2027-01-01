import { t } from './i18n.ts'
import type { SessionMessageSource } from './message-author.ts'
import type { SessionDetails } from './session-details.ts'
import type { ResponseContext } from '../../src/sessions/response-context-contract.ts'

// Display projection only. Do not remove text from stored messages, model input or diagnostics.
// Older delegations also carry the host instructions inline before the actual assignment.
const assignmentPrefix = /^Delegation team:[a-f0-9]{64}\. (?:Use call for leaf work, not asynchronous delegation during this assignment\. Finish with report|Submit this assignment with report)\(\{content, success\}\); no duplicate message\.\r?\n/

interface Row {
  role: string
  content: string
  sessionSource?: SessionMessageSource
  responseContext?: ResponseContext
  event?: string
  toolName?: string
  toolCallId?: string
  toolCall?: { name: string; arguments: Record<string, unknown> }
}

export function teamAssignment(row: Row, coordinator?: string): string | undefined {
  if (!coordinator || row.role !== 'user' || row.sessionSource?.id !== coordinator) return
  const prefix = assignmentPrefix.exec(row.content)
  if (!prefix) return
  return row.content.slice(prefix[0].length)
    .replace(/\nReview criteria: /, () => `\n\n**${t('Review criteria')}**\n\n`)
    .replace(/\nRequested changes: /, () => `\n\n**${t('Requested changes')}**\n\n`)
}

// An accepted report is not a PASS. Only persisted reviewer outcomes can upgrade the label.
export function memberReport(rows: readonly Row[], index: number, coordinator?: string, reviews?: SessionDetails['teamReviews']) {
  if (!coordinator) return
  const row = rows[index], receipt = rows[index - 1], call = rows[index - 2]
  if (row?.role !== 'assistant' || row.event || receipt?.event !== 'tool_result' || receipt.content !== 'Final result accepted.'
    || call?.event !== 'tool_call' || call.toolCall?.name !== 'report' || !call.toolCallId || receipt.toolCallId !== call.toolCallId) return
  const context = row.responseContext
  if (context && (context.source.kind !== 'session' || context.source.sessionId !== coordinator)) return
  if (call.toolCall.arguments.success === false) return 'failed'
  return (context && reviews?.[context.turnId]) ?? 'submitted'
}

export function memberReportLabel(result: NonNullable<ReturnType<typeof memberReport>>) {
  switch (result) {
    case 'failed': return t('Reported failure')
    case 'passed': return t('Review passed')
    case 'changes': return t('Changes requested')
    case 'blocked': return t('Review blocked')
    case 'submitted': return t('Result submitted')
  }
}
