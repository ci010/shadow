import { t } from './i18n.ts'
import { isRecord, type SidebarSession } from './folders-sidebar.ts'
import { executionDisplayStage, isExecutionStatus } from './subagent-executions.ts'
import { pairToolResults, parseToolCall, type ToolActivityMessage } from './tool-activity.ts'
import type { SessionStage } from './session-activity.ts'

export interface InlineExecution {
  mode: 'task' | 'call'
  label: string
  agentType?: string
  model?: string
  effort?: string
  sessionId?: string
  stage?: SessionStage
  blocked: boolean
  deferred?: boolean
  collection?: boolean
  arguments: string
  receipt?: string
  output?: string
  partialWork?: string
}

function parseRecord(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return
  try {
    const value: unknown = JSON.parse(text)
    if (isRecord(value)) return value
  } catch { /* Legacy errors stay visible as raw tool results. */ }
}

function receipt(value: Record<string, unknown> | undefined, nativeCall: boolean) {
  if (!value || typeof value.sessionId !== 'string' || !value.sessionId.trim()) return
  if (nativeCall && value.status === 'deferred' && (value.mode === undefined || value.mode === 'call')) return value
  if (['session', 'task', 'call'].includes(String(value.mode))
    && (isExecutionStatus(value.status) || value.status === 'blocked')) return value
}

function executionOutput(result: Record<string, unknown> | undefined, raw: string | undefined) {
  if (result?.status === 'deferred') return
  if (typeof result?.error === 'string' && result.error) return result.error
  if (typeof result?.blockedReason === 'string' && result.blockedReason) return result.blockedReason
  return typeof result?.result === 'string' ? result.result : raw
}

// A wait is a join, not another child. Only consume results we can display
// on an earlier launch; paged histories may not include every launch.
function collectResult(value: unknown, launches: Map<string, InlineExecution>): boolean {
  if (!isRecord(value) || typeof value.sessionId !== 'string'
    || (value.mode !== undefined && value.mode !== 'call')) return false
  const entry = launches.get(value.sessionId)
  const status = value.status
  if (!entry || (status !== 'completed' && status !== 'failed' && status !== 'blocked' && status !== 'cancelled')) return false
  const receipt = JSON.stringify(value)
  // Replayed joins may repeat a result. Keep conflicting payloads visible.
  if (entry.output !== undefined) return entry.receipt === receipt
  entry.blocked = status === 'blocked'
  entry.stage = status === 'blocked' ? 'failed' : status
  entry.receipt = receipt
  entry.output = executionOutput(value, entry.receipt)
  entry.partialWork = typeof value.partialWork === 'string' ? value.partialWork : undefined
  return true
}

export function inlineExecutionMessages(
  messages: readonly ToolActivityMessage[], sessions: readonly SidebarSession[],
  ownerId: string, stages: Record<string, string>, live: boolean,
): { entries: Map<number, InlineExecution>; excluded: Set<number> } {
  const entries = new Map<number, InlineExecution>()
  const excluded = new Set<number>()
  const launches = new Map<string, InlineExecution>()
  const pairs = pairToolResults(messages)
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (message.event !== 'tool_call') continue
    const call = parseToolCall(message)
    if (call.name !== 'delegate' && call.name !== 'subagent' && call.name !== 'call') continue
    // Persistent members are ordinary conversations, not one-shot task traces.
    if (call.name === 'delegate' && (call.args.persistent === true || typeof call.args.sessionId === 'string')) continue
    const resultIndex = pairs.get(index)
    const raw = resultIndex === undefined ? undefined : messages[resultIndex].content
    const parsed = parseRecord(raw)
    if (call.name === 'call' && call.args.wait === true) {
      excluded.add(index)
      if (resultIndex !== undefined) excluded.add(resultIndex)
      const remaining = Array.isArray(parsed?.results) && !parsed.error
        ? parsed.results.filter(value => !collectResult(value, launches)) : undefined
      if (remaining?.length === 0) continue
      const output = remaining ? JSON.stringify({ results: remaining }) : raw
      entries.set(index, {
        mode: 'call', collection: true, blocked: false, label: t('Collect parallel calls'),
        arguments: call.raw, receipt: output, output,
        stage: raw === undefined ? (live ? 'running' : undefined) : !remaining ? 'failed' : undefined,
      })
      continue
    }
    const result = receipt(parsed, call.name === 'call')
    const candidates = sessions.filter(session => session.parentSessionId === ownerId && (
      typeof result?.sessionId === 'string' ? session.sessionId === result.sessionId
        : !!message.toolCallId && session.parentToolCallId === message.toolCallId))
    const session = candidates.length === 1 ? candidates[0] : undefined
    const mode = result?.mode ?? session?.mode ?? (call.name === 'call' ? 'call' : call.args.mode ?? 'task')
    if (mode !== 'task' && mode !== 'call') continue
    const status = isExecutionStatus(result?.status) ? result.status : undefined
    const blocked = result?.status === 'blocked'
    const failed = raw !== undefined && (!result || result.status === 'failed' || blocked)
    const entry: InlineExecution = {
      mode,
      deferred: call.name === 'call' && (call.args.defer === true || result?.status === 'deferred'),
      label: mode === 'task' && typeof call.args.title === 'string' ? call.args.title
        : typeof call.args.description === 'string' ? call.args.description
        : call.name === 'call' && typeof call.args.task === 'string' && call.args.task.trim()
          ? call.args.task.trim().replace(/\s+/g, ' ').slice(0, 120)
          : session?.label ?? (mode === 'task' ? t('Delegated task') : t('Context call')),
      agentType: session?.agentType ?? (typeof call.args.agent_type === 'string' ? call.args.agent_type : undefined),
      model: session?.config?.model ?? session?.inferenceDefaults?.model
        ?? (mode === 'task' && typeof call.args.model === 'string' ? call.args.model : undefined),
      effort: session?.config?.reasoningEffort ?? session?.inferenceDefaults?.reasoningEffort
        ?? (mode === 'task' && typeof call.args.effort === 'string' ? call.args.effort : undefined),
      sessionId: session?.sessionId ?? (typeof result?.sessionId === 'string' && result.sessionId ? result.sessionId : undefined),
      stage: failed ? 'failed' : (session && executionDisplayStage(session, stages[session.sessionId]))
        ?? status ?? (live ? 'running' : undefined),
      blocked,
      arguments: call.raw,
      receipt: raw,
      output: mode === 'call' || failed ? executionOutput(result, raw) : undefined,
      partialWork: typeof result?.partialWork === 'string' ? result.partialWork : undefined,
    }
    entries.set(index, entry)
    if (entry.deferred && entry.sessionId && (raw === undefined || result?.status === 'deferred')) {
      launches.set(entry.sessionId, entry)
    }
    excluded.add(index)
    if (resultIndex !== undefined) excluded.add(resultIndex)
  }
  return { entries, excluded }
}
