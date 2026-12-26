import { scheduleNodeDelivery } from '../../src/cron/delivery.ts'
import { parseBotProjection, type BotProjection } from './bot-workflows.ts'
import { t, type MessageKey } from './i18n.ts'
import { formatWorkflowSchedule } from './workflow-schedule.ts'
import { isRecord } from './folders-sidebar.ts'
import { projectJson } from './projects.ts'
import { automationChatLocation, type AutomationSummary } from './automations.ts'
import { retiredLearningWorkflow, workflowAutomation } from './workflow-automation.ts'

export type WorkflowStatus = 'queued' | 'running' | 'retry' | 'blocked' | 'completed' | 'cancelled'
export interface WorkflowNode { kind: string; [key: string]: unknown }
export interface WorkflowDefinition {
  id: string; name?: string; owner?: string; revision: number; enabled: boolean
  source: { kind: 'external' | 'schedule' | 'internal' | 'github-resource' | 'bot'; id: string }
  binding?: { demand?: unknown }; gate?: { kind: string; first: 'baseline' | 'emit' }; nodes: WorkflowNode[]
}
export interface WorkflowRun {
  id: string; workflow: string; definition: WorkflowDefinition; timestamp: string; status: WorkflowStatus
  cursor: number; attempts: number; nextAt: number; started: boolean; error?: string
  observation?: unknown
  output?: {
    sessionId?: string; workKey?: string; stale?: boolean
    execution?: 'delivered' | 'buffered' | 'completed' | 'failed' | 'timeout' | 'budget' | 'cancelled'
    notification?: { status: 'delivered' | 'skipped' | 'failed'; reason?: string; sessionId?: string }
  }
}
export interface WorkflowSourceStatus { kind: string; id: string; enabled: boolean; error?: string; nextAt?: number; timezone?: string; timingKind?: string }
export interface WorkflowSnapshot { bots?: BotProjection; botsUnavailable?: boolean; sources?: WorkflowSourceStatus[]; projectId: string; definitions: WorkflowDefinition[]; runs: WorkflowRun[]; runtimeError?: string; blockedCount?: number }
const statuses = ['queued', 'running', 'retry', 'blocked', 'completed', 'cancelled'] as const
function invalid(): never { throw new Error(t('Workflow state is invalid. Refresh or check Main.')) }
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0
export function parseWorkflowDefinition(raw: unknown): WorkflowDefinition {
  if (!isRecord(raw) || !text(raw.id) || !Number.isSafeInteger(raw.revision) || Number(raw.revision) < 1 || typeof raw.enabled !== 'boolean'
    || !isRecord(raw.source) || !text(raw.source.id) || !['external', 'schedule', 'internal', 'github-resource', 'bot'].includes(String(raw.source.kind))
    || raw.gate !== undefined && (!isRecord(raw.gate) || raw.gate.kind !== 'revision-dedupe' || !['baseline', 'emit'].includes(String(raw.gate.first)))
    || !Array.isArray(raw.nodes) || !raw.nodes.length || raw.nodes.length > 8 || raw.nodes.some(n => !isRecord(n) || !text(n.kind))
    || raw.name !== undefined && !text(raw.name) || raw.owner !== undefined && !text(raw.owner)) return invalid()
  if (raw.source.kind === 'bot') {
    // A reference carries identity only; BOT.md remains the subscription authority.
    const node = raw.nodes[0]
    if (raw.binding !== undefined || raw.gate !== undefined || raw.nodes.length !== 1 || node.kind !== 'bot-reference' || node.botId !== raw.source.id
      || Object.keys(raw.source).some(key => !['kind', 'id'].includes(key))
      || Object.keys(node).some(key => !['kind', 'botId'].includes(key))
      || Object.keys(raw).some(key => !['id', 'name', 'owner', 'revision', 'enabled', 'source', 'nodes', 'binding', 'gate'].includes(key))) return invalid()
  } else if (raw.nodes.some(node => node.kind === 'bot-reference')) return invalid()
  if (raw.nodes.some(node => node.kind === 'schedule-action' && node.delivery !== undefined && !scheduleNodeDelivery(node))) return invalid()
  return raw as unknown as WorkflowDefinition
}
export function parseWorkflows(raw: unknown, projectId: string): WorkflowSnapshot {
  if (!isRecord(raw) || raw.projectId !== projectId || !Array.isArray(raw.definitions) || !Array.isArray(raw.runs)) return invalid()
  const definitions = raw.definitions.map(parseWorkflowDefinition)
  const runs = raw.runs.map((r): WorkflowRun => {
    if (!isRecord(r) || !text(r.id) || !text(r.workflow) || !text(r.timestamp) || !Number.isFinite(Date.parse(r.timestamp))
      || !statuses.includes(r.status as WorkflowStatus) || !Number.isSafeInteger(r.cursor) || Number(r.cursor) < 0
      || !Number.isSafeInteger(r.attempts) || Number(r.attempts) < 0 || typeof r.nextAt !== 'number' || !Number.isFinite(r.nextAt)
      || typeof r.started !== 'boolean' || r.error !== undefined && !text(r.error)) return invalid()
    const definition = parseWorkflowDefinition(r.definition)
    if (definition.id !== r.workflow || Number(r.cursor) > definition.nodes.length) return invalid()
    if (r.output !== undefined && (!isRecord(r.output) || r.output.sessionId !== undefined && !text(r.output.sessionId)
      || r.output.workKey !== undefined && !text(r.output.workKey) || r.output.stale !== undefined && typeof r.output.stale !== 'boolean')) return invalid()
    if (isRecord(r.output)) {
      const { execution, notification } = r.output
      if (execution !== undefined && (!text(execution) || !['delivered', 'buffered', 'completed', 'failed', 'timeout', 'budget', 'cancelled'].includes(execution))) return invalid()
      if (notification !== undefined && (!isRecord(notification) || !text(notification.status) || !['delivered', 'skipped', 'failed'].includes(notification.status)
        || notification.reason !== undefined && !text(notification.reason) || notification.sessionId !== undefined && !text(notification.sessionId))) return invalid()
    }
    return { ...r, definition } as unknown as WorkflowRun
  })
  if (new Set(definitions.map(d => d.id)).size !== definitions.length || new Set(runs.map(r => r.id)).size !== runs.length) return invalid()
  const sources = raw.sources === undefined ? [] : raw.sources
  if (!Array.isArray(sources) || sources.some(s => !isRecord(s) || !text(s.kind) || !text(s.id) || typeof s.enabled !== 'boolean' || s.error !== undefined && !text(s.error)
    || s.timezone !== undefined && !text(s.timezone) || s.timingKind !== undefined && !text(s.timingKind) || s.nextAt !== undefined && (typeof s.nextAt !== 'number' || !Number.isFinite(s.nextAt)))) return invalid()
  const blockedCount = typeof raw.blockedCount === 'number' && Number.isSafeInteger(raw.blockedCount) && raw.blockedCount >= 0 ? raw.blockedCount : undefined
  return { projectId, definitions, runs, bots: raw.bots === undefined ? undefined : parseBotProjection(raw.bots, projectId), botsUnavailable: raw.botsUnavailable === true, sources: sources as WorkflowSourceStatus[], runtimeError: typeof raw.runtimeError === 'string' ? raw.runtimeError : undefined, blockedCount }
}
export function workflowStatus(status: WorkflowStatus | 'unknown' | 'paused' | 'ready' | 'waiting' | 'received' | 'accepted') {
  const labels: Record<typeof status, MessageKey> = { unknown: 'Unknown', queued: 'Queued', running: 'Running', retry: 'Retry pending', blocked: 'Blocked', completed: 'Completed', cancelled: 'Cancelled', paused: 'Paused', ready: 'Ready', waiting: 'Waiting', received: 'Received', accepted: 'Accepted' }
  return t(labels[status])
}
export function workflowHint(error?: string): string {
  if (error === 'interrupted_effect') return t('The effect may have happened. Inspect its destination before confirming a retry; duplicate effects are possible.')
  if (error === 'authority_unavailable') return t('Source or owner authorization is unavailable. Restore the exact authorized binding in chat before retrying.')
  if (error === 'mapping_conflict') return t('A Work field or mapping conflicts with local changes. Reconcile ownership in chat before retrying.')
  return t('The action failed. Inspect the source and node configuration in chat. Safe retries use bounded backoff.')
}
export function nodeLabel(kind: string): string {
  const labels: Record<string, MessageKey> = { 'bot-reference': 'BOT reference', 'github-notify': 'GitHub → Session inbox', transform: 'Transform', inbox: 'Session inbox', record: 'Record', 'work-map': 'Map to Work', 'schedule-action': 'Schedule action', 'host-action': 'Host action', 'revision-dedupe': 'Deduplicate observations' }
  return labels[kind] ? t(labels[kind]) : kind
}
const recordedText = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined
function actionPresentation(node: WorkflowNode, definition: WorkflowDefinition) {
  if (node.kind === 'bot-reference') return { label: t('BOT reference'), detail: String(node.botId), description: t('BOT.md controls subscriptions; this reference does not add listeners.') }
  const job = isRecord(node.job) ? node.job : undefined
  if (node.kind === 'schedule-action') {
    const task = recordedText(job?.task) ?? recordedText(job?.name)
    const delivery = scheduleNodeDelivery(node)
    if (delivery?.kind === 'session') return { label: t('Deliver to fixed session'), detail: `${t('Reuse context')} · ${delivery.sessionId}`, description: task }
    if (delivery?.kind === 'automation') {
      const strategy = isRecord(job?.program) ? recordedText(job.program.kind) : job?.source === 'learning' ? t('Learning program') : recordedText(job?.agentType)
      return { label: t('Deliver to automation'), detail: t('Fresh context each run'), description: [task, strategy].filter(Boolean).join(' · ') }
    }
    return { label: t('Schedule action'), detail: t('Session policy not recorded'), description: task }
  }
  if (node.kind === 'github-notify' && isRecord(node.subscription)) return { label: nodeLabel(node.kind), detail: recordedText(node.subscription.sessionId) ?? t('Target not recorded'), description: recordedText(node.subscription.workKey) }
  if (node.kind === 'inbox') return { label: t('Deliver to owner inbox'), detail: definition.owner ?? t('Target not recorded') }
  if (node.kind === 'host-action') return { label: t('Host action'), detail: recordedText(node.handler) ?? t('Handler not recorded') }
  if (node.kind === 'work-map') return { label: nodeLabel(node.kind), detail: t('Project Work records'), description: recordedText(node.objective) }
  if (node.kind === 'record') return { label: nodeLabel(node.kind), detail: t('Workflow records') }
  if (node.kind === 'transform') return { label: nodeLabel(node.kind), detail: t('Transform observations without I/O') }
  return { label: nodeLabel(node.kind), detail: node.kind }
}
export function workflowTargetSession(node: WorkflowNode, definition: WorkflowDefinition): string | undefined {
  if (node.kind === 'inbox') return recordedText(definition.owner)
  if (node.kind === 'github-notify' && isRecord(node.subscription)) return recordedText(node.subscription.sessionId)
  const delivery = scheduleNodeDelivery(node)
  if (delivery?.kind === 'session') return delivery.sessionId
  return undefined
}
export type WorkflowConversation = { sessionId: string; kind: 'fixed' | 'latest' } | { automationId: string; kind: 'automation' }
export function workflowConversationLocation(projectId: string, conversation: WorkflowConversation) {
  return conversation.kind === 'automation' ? automationChatLocation(projectId, conversation.automationId)
    : { name: 'chat', params: { projectId, sessionId: conversation.sessionId } }
}
/** Fixed delivery stays ordinary chat; fresh/managed runs reuse sidebar latest-run navigation. */
export function workflowConversation(definition: WorkflowDefinition, runs: WorkflowRun[], jobs: readonly AutomationSummary[] = []): WorkflowConversation | undefined {
  if (retiredLearningWorkflow(definition.id) || definition.source.kind === 'bot') return undefined
  const fixed = definition.nodes.map(node => workflowTargetSession(node, definition)).find(Boolean)
  if (fixed) return { sessionId: fixed, kind: 'fixed' as const }
  const automation = workflowAutomation(jobs, definition.id)
  if (automation) return { automationId: automation.id, kind: 'automation' }
  if (definition.source.kind === 'schedule' || definition.source.kind === 'internal') return undefined
  const latest = runs.filter(run => run.workflow === definition.id && recordedText(run.output?.sessionId))
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp) || b.id.localeCompare(a.id))[0]
  return latest ? { sessionId: latest.output!.sessionId!, kind: 'latest' as const } : undefined
}
export function workflowGraph(definition: WorkflowDefinition, run?: WorkflowRun) {
  const status = (index: number) => !run ? 'ready' as const : index < run.cursor ? 'completed' as const
    : index > run.cursor ? 'waiting' as const : run.status
  const scheduleNode = definition.nodes.find(node => node.kind === 'schedule-action')
  const job = isRecord(scheduleNode?.job) ? scheduleNode.job : undefined
  const source = definition.source.kind === 'schedule'
    ? { label: t('Time signal'), detail: recordedText(job?.schedule) ? formatWorkflowSchedule(String(job!.schedule)) : t('Schedule not recorded'), description: recordedText(job?.timezone) ? t('Timezone: {zone}', { zone: String(job?.timezone) }) : undefined }
    : { label: t('Signal source'), detail: `${definition.source.kind} · ${definition.source.id}`, description: undefined }
  return [
    { id: 'source', nodeType: 'source' as const, ...source, status: run ? 'received' as const : 'ready' as const, config: definition.source },
    ...(definition.gate ? [{ id: 'gate', nodeType: 'gate' as const, label: nodeLabel(definition.gate.kind), detail: definition.gate.first === 'baseline' ? t('First collection: baseline only') : t('First collection: emit unseen revisions'), description: t('Skip observations already seen'), status: run ? 'accepted' as const : 'ready' as const, config: definition.gate }] : []),
    ...definition.nodes.map((node, i) => ({ id: `node-${i}`, nodeType: 'action' as const, ...actionPresentation(node, definition), status: status(i), config: node, targetSessionId: workflowTargetSession(node, definition) })),
  ].map(node => ({ targetSessionId: undefined as string | undefined, ...node }))
}
export const recentWorkflowRuns = (snapshot: WorkflowSnapshot, id: string) => snapshot.runs.filter(r => r.workflow === id).sort((a, b) => b.timestamp.localeCompare(a.timestamp) || b.id.localeCompare(a.id)).slice(0, 30)
export function createWorkflowClient(base: string, projectId: string, request: typeof fetch = fetch, scope?: 'overview' | { workflow: string; run?: string }) {
  const query = scope === 'overview' ? '&runs=0' : scope ? `&workflow=${encodeURIComponent(scope.workflow)}${scope.run ? `&run=${encodeURIComponent(scope.run)}` : ''}` : ''
  let cursor: string | undefined, current: WorkflowSnapshot | undefined
  function apply(raw: unknown): WorkflowSnapshot {
    if (!isRecord(raw) || raw.version !== 1 || !text(raw.cursor) || raw.cursor.length > 128 || /[\u0000-\u001f\u007f]/.test(raw.cursor)) return invalid()
    if (raw.kind === 'noop') {
      if (!current || raw.projectId !== projectId || raw.cursor !== cursor) return invalid()
      return current
    }
    let candidate: unknown = raw.snapshot
    if (raw.kind === 'delta') {
      if (!current || raw.projectId !== projectId || raw.base !== cursor) return invalid()
      const merge = (key: 'definitions' | 'runs') => {
        const patch = raw[key]
        if (patch === undefined) return current![key]
        if (!isRecord(patch) || !Array.isArray(patch.upsert) || !Array.isArray(patch.remove) || !Array.isArray(patch.order)
          || !patch.remove.every(id => typeof id === 'string') || !patch.order.every(id => typeof id === 'string')
          || new Set(patch.order).size !== patch.order.length) return invalid()
        const items = new Map<string, unknown>(current![key].map(item => [item.id, item]))
        for (const id of patch.remove) items.delete(id)
        for (const item of patch.upsert) { if (!isRecord(item) || !text(item.id)) return invalid(); items.set(item.id, item) }
        if (items.size !== patch.order.length || patch.order.some(id => !items.has(id))) return invalid()
        return patch.order.map(id => items.get(id))
      }
      if (raw.metadata !== undefined && (!isRecord(raw.metadata) || raw.metadata.projectId !== projectId)) return invalid()
      candidate = { ...(raw.metadata ?? current), definitions: merge('definitions'), runs: merge('runs') }
    } else if (raw.kind !== 'full') return invalid()
    const parsed = parseWorkflows(candidate, projectId)
    // Parsing verifies the entire candidate. Structural sharing prevents unchanged
    // definitions/runs (including selected inspector references) from churning.
    if (current) {
      for (const key of ['definitions', 'runs', 'sources', 'bots'] as const) {
        if (JSON.stringify(parsed[key]) === JSON.stringify(current[key])) Object.assign(parsed, { [key]: current[key] })
        else if (key === 'definitions' || key === 'runs') {
          const before = new Map(current[key].map(item => [item.id, item]))
          Object.assign(parsed, { [key]: parsed[key].map(item => JSON.stringify(item) === JSON.stringify(before.get(item.id)) ? before.get(item.id) : item) })
        }
      }
      if (JSON.stringify(parsed) === JSON.stringify(current)) { cursor = raw.cursor; return current }
    }
    cursor = raw.cursor; current = parsed
    return parsed
  }
  return {
    async read(signal: AbortSignal) {
      const read = (since?: string) => projectJson(base, `/api/workflows?sync=1${query}${since ? `&since=${encodeURIComponent(since)}` : ''}`, { signal }, request)
      const raw = await read(cursor)
      signal.throwIfAborted()
      try { return apply(raw) } catch {
        // Invalid/unsupported envelope or lost version: one full retry, never
        // recursive. A second invalid response remains a visible read failure.
        const full = await read(); signal.throwIfAborted()
        if (!isRecord(full) || full.kind !== 'full') return invalid()
        return apply(full)
      }
    },
    async control(id: string, action: 'pause' | 'resume' | 'retry' | 'cancel', acknowledgeReplay: boolean, signal: AbortSignal) {
      if ((action === 'pause' || action === 'resume') && retiredLearningWorkflow(id)) throw new Error(t('Read-only'))
      await projectJson(base, '/api/workflows/control', { method: 'POST', signal, body: JSON.stringify({ id, action, acknowledgeReplay }) }, request)
    },
  }
}
