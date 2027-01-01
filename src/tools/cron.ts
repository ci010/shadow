import type { WorkflowAuthorAdapters } from '../workflows/management.ts'
import { isReasoningEffort, REASONING_EFFORTS, type InferenceSettings } from '../agent/llm-config.ts'
import { isAutomationAttention } from '../cron/contracts.ts'
import { validTimingFields } from '../cron/timing.ts'
import { canManageSchedule, independentScheduleLocality, resolveScheduleWorkspace, scheduleOwnerProject } from '../cron/schedule-owner.ts'
import { assertResultNotification, isResultNotification } from '../cron/result-notifications.ts'
import type { Tool, ToolParameters } from './tool.ts'
import { cronContextMode, type CronJobDef } from '../cron/job.ts'
import type { CronService } from '../cron/service.ts'
import type { EventDelivery, EventUrgency } from '../events/types.ts'
import type { ExecutionContext } from './context.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import type { ImportTool } from './load-tool.ts'

const URGENCIES: EventUrgency[] = ['steering', 'next-step', 'queue', 'debounce', 'silent']

export type ScheduleAgentResolver = (name: string) => boolean | InferenceSettings | undefined

export class CronAddTool implements Tool {
  readonly name = 'cron_add'
  readonly description =
    'Schedule via Workflow. Cron (default): send a timed message or heartbeat to the current session or targetSessionId. Automation: set session="fresh" for independent work in a new session each run. Requires direct user input and a Project owner. Inspect v:workflows for run and retry state.'
  readonly parameters: ToolParameters = {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Useful job name (defaults to the task)' },
      agentType: { type: 'string', description: 'Agent type for fresh executions (default general)' },
      model: { type: 'string', description: 'Fresh only: exact model ID from v:models. Omit to inherit agent and Project defaults.' },
      effort: { type: 'string', enum: [...REASONING_EFFORTS], description: 'Fresh only: reasoning effort supported by the selected model.' },
      timezone: { type: 'string', description: 'Calendar cron only: IANA time zone (e.g. Asia/Shanghai). Omit for scheduler default.' },
      workspace: { type: 'string', description: 'Fresh only. Registered local or Child Project workspace selector, never a path. Omit to inherit.' },
      timeoutMs: { type: 'integer', description: 'Fresh only. Wall-clock execution timeout in milliseconds, 1..2147483647.' },
      maxInferenceRequests: { type: 'integer', description: 'Fresh only. Positive maximum number of inference requests per execution.' },
      maxToolCalls: { type: 'integer', description: 'Fresh only. Positive maximum number of tool calls per execution.' },
      attention: { type: 'object', description: 'Fresh only. Unread results in Pick up a conversation, independent of notification: {mode:always} for requested reports, {mode:auto,criteria?:string} for conditional alerts, {mode:on-failure} for failures only, {mode:never} for quiet jobs (default). Criteria: nonblank, max 2000 UTF-16 units. Trials stay quiet.' },
      notification: { type: 'object', description: 'Fresh result: {mode:always|on-success|on-failure|on-change|silent, sessionId?:authorized ordinary conversation}. Default silent; omit destination to notify origin.' },
      schedule: {
        type: 'string',
        description: 'Calendar cron (0=Sunday, 1=Monday; SUN-SAT accepted) or elapsed interval from creation, e.g. "every 30s", "every 90m", "every 2h". Or one time: at 2030-01-01T09:00:00+08:00. Only calendar expressions accept timezone.',
      },
      task: { type: 'string', description: 'Cron: message delivered as a session event. Automation: self-contained instructions; no conversation history.' },
      session: {
        type: 'string',
        description: 'existing (default): Cron continues the current or targeted conversation. fresh: Automation starts independently each run; omit targetSessionId and urgency.',
        enum: ['existing', 'fresh'],
      },
      targetSessionId: {
        type: 'string',
        description: 'existing only: an existing durable session in this Project; defaults to the current session. Scheduling a peer requires messaging permission. The target keeps its own agent, tools and workdir.',
      },
      once: { type: 'boolean', description: 'Delete job after first successful run.' },
      urgency: {
        type: 'string',
        description: 'existing only: steering (interrupt), next-step (next inference without aborting work), queue (default, after current turn), debounce (coalesce burst), silent (record only).',
        enum: URGENCIES,
      },
      debounce_ms: {
        type: 'number',
        description: 'Positive trailing debounce window in ms when urgency=debounce (default 30000).',
      },
    },
    required: ['schedule', 'task'],
    additionalProperties: false,
  }

  constructor(
    private cronService: CronService,
    private sessions?: SessionManager,
    private resolveAgentType?: ScheduleAgentResolver,
    private authoring?: WorkflowAuthorAdapters['schedule'],
  ) {}

  getChatTextDisplay(args: Record<string, unknown>): string {
    return `Schedule "${String(args.task ?? '')}" @ ${String(args.schedule ?? '')}`
  }

  async execute(args: Record<string, unknown>, context: ExecutionContext): Promise<string> {
    if (!this.authoring) throw new Error('Schedule authoring adapter required')
    return JSON.stringify(await this.authoring('schedule-create', args, context))
  }

  async save(args: Record<string, unknown>, context: ExecutionContext, updateId?: string): Promise<string> {
    const result = await this.saveDetailed(args, context, updateId)
    return typeof result === 'string' ? result : result.receipt
  }

  async saveDetailed(args: Record<string, unknown>, context: ExecutionContext, updateId?: string, recheck?: () => void, previewOnly = false) {
    context.signal?.throwIfAborted()
    if ('isolated' in args) return 'Error: isolated is not supported; create a topic and schedule it with targetSessionId.'
    if (Object.keys(args).some(key => !Object.hasOwn(this.parameters.properties, key))) return 'Error: Unknown schedule field'
    const previous = updateId === undefined ? undefined : this.cronService.listJobs().find(job => job.id === updateId)
    if (updateId !== undefined && !canManageSchedule(this.sessions, context, previous)) return 'Error: Only owned user schedules can be revised'
    const schedule = args.schedule === undefined ? previous?.schedule : args.schedule
    const task = args.task === undefined ? previous?.task : args.task
    if (typeof schedule !== 'string' || !schedule.trim() || typeof task !== 'string' || !task.trim()) {
      return 'Error: schedule and task are required'
    }
    const mode = args.session === undefined ? previous?.session ?? 'existing' : args.session
    if (mode !== 'existing' && mode !== 'fresh') return 'Error: session must be existing or fresh'
    const at = schedule.startsWith('at ')
    if (at && args.once !== undefined && args.once !== true) return 'Error: at schedules must be one-shot'
    const once = at || (args.once === undefined ? previous?.deleteAfterRun ?? false : args.once)
    if (typeof once !== 'boolean') return 'Error: once must be a boolean'
    const incompatible = mode === 'fresh' ? ['targetSessionId', 'urgency', 'debounce_ms'] : ['agentType', 'model', 'effort', 'workspace', 'notification', 'attention', 'timeoutMs', 'maxInferenceRequests', 'maxToolCalls']
    for (const key of incompatible) {
      if (args[key] !== undefined) return `Error: ${key} is supported only for ${mode === 'fresh' ? 'existing' : 'fresh'} jobs`
    }
    // Only patch omissions inherit. Null resets an optional field to its creation default.
    const field = (key: string, prior?: unknown) => args[key] === undefined ? prior : previous && args[key] === null ? undefined : args[key]
    for (const key of ['name', 'agentType', 'targetSessionId', 'model', 'timezone', 'workspace']) {
      const value = field(key)
      if (value !== undefined && (typeof value !== 'string' || !value.trim())) return `Error: ${key} must be a nonempty string`
    }
    const text = (key: string, prior?: string) => (field(key, prior) as string | undefined)?.trim()
    const interval = /^every\s+\d+[smh]$/i.test(schedule)
    const timezone = text('timezone', interval || at ? undefined : previous?.timezone)
    if (!validTimingFields({ schedule, timezone, deleteAfterRun: once })) return 'Error: expected calendar cron with IANA timezone, every Ns/m/h, or at <ISO timestamp with offset>'
    const name = text('name', previous?.name) ?? task.slice(0, 120)
    const originSessionId = previous?.originSessionId ?? previous?.target?.sessionId ?? context.sessionId
    const ownerProjectId = previous?.ownerProjectId ?? scheduleOwnerProject(this.sessions, context)
    const definition: CronJobDef = {
      name, schedule, task, session: mode, deleteAfterRun: once, originSessionId,
      ...(ownerProjectId ? { ownerProjectId } : {}),
      ...(timezone ? { timezone } : {}),
    }
    const origin = this.sessions?.getSessionState(context.sessionId)
    if (this.sessions && context.projectId !== undefined && origin?.projectId !== context.projectId) return 'Error: cron context belongs to another Project'
    let delivery
    if (mode === 'fresh') {
      const prior = previous?.session === 'fresh' ? previous : undefined
      const agentType = text('agentType', prior?.agentType) ?? 'general'
      const agent = this.resolveAgentType?.(agentType)
      if (!agent || !this.sessions) return 'Error: unknown agent type or fresh execution unavailable'
      if (!origin) return 'Error: originating session is unavailable'
      const model = text('model', prior?.model)
      const effort = field('effort', prior?.reasoningEffort)
      if (effort !== undefined && !isReasoningEffort(effort)) return 'Error: invalid reasoning effort'
      const overrides = { ...(model ? { model } : {}), ...(effort ? { reasoningEffort: effort } : {}) }
      const defaults = typeof agent === 'object' ? agent : {}
      const settings = {
        ...(defaults.model ? { model: defaults.model } : {}),
        ...(defaults.reasoningEffort ? { reasoningEffort: defaults.reasoningEffort } : {}), ...overrides,
      }
      if (model || effort) {
        await this.sessions.validateExecutionInference(settings)
        context.signal?.throwIfAborted()
        recheck?.()
      }
      const resolved = this.sessions.getAutomationInference?.(agentType, overrides) ?? settings
      const attention = field('attention', prior?.attention)
      if (attention !== undefined) {
        if (!isAutomationAttention(attention)) throw new Error('Invalid schedule attention')
        definition.attention = structuredClone(attention)
      }
      delivery = { agentType, model: resolved.model, effort: resolved.reasoningEffort, attention: definition.attention ?? { mode: 'never' } }
      if (origin.workPolicy?.mode === 'required') throw new Error('Fresh executions cannot preserve required Work bindings')
      const workspace = text('workspace')
      const inherited = prior && args.workspace === undefined ? prior : origin
      const independent = ownerProjectId && (!prior || prior.independent || args.workspace !== undefined)
      if (workspace && !independent) throw new Error('Selecting a workspace requires a private Web owner')
      const locality = workspace ? await resolveScheduleWorkspace(context, workspace) : independent
        ? independentScheduleLocality(inherited)
        : { workspaceRoot: prior ? prior.workspaceRoot : origin.workspaceRoot ?? context.sessionId,
            workdir: inherited.workdir, folderId: inherited.folderId, initiativeId: inherited.initiativeId }
      if (workspace) recheck?.()
      Object.assign(definition, overrides, locality, { agentType }, independent ? { independent: true } : {})
      for (const key of ['timeoutMs', 'maxInferenceRequests', 'maxToolCalls'] as const) {
        const value = field(key, prior?.[key])
        if (value === undefined) continue
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > 2147483647) throw new Error(key + ' must be an integer in 1..2147483647')
        definition[key] = value
      }
      const notification = field('notification', prior?.notification)
      if (notification !== undefined) {
        if (!isResultNotification(notification)) throw new Error('Invalid result notification')
        if (args.notification !== undefined || this.sessions.getSessionState(originSessionId)) {
          assertResultNotification(this.sessions, originSessionId, notification)
          if (originSessionId !== context.sessionId && notification.mode !== 'silent') this.sessions.assertCanScheduleSession(context.sessionId, notification.sessionId ?? originSessionId)
        }
        definition.notification = notification
      }
      if (independent || definition.notification || definition.timeoutMs || definition.maxInferenceRequests || definition.maxToolCalls) {
        Object.assign(delivery, { workspace: definition.folderId, independent: !!independent, notification: definition.notification,
          timeoutMs: definition.timeoutMs, maxInferenceRequests: definition.maxInferenceRequests, maxToolCalls: definition.maxToolCalls })
      }
    } else {
      const targetSessionId = text('targetSessionId', previous?.target?.sessionId) ?? context.sessionId
      const prior = previous?.event?.delivery
      const urgency = field('urgency', prior?.urgency)
      if (urgency !== undefined && !URGENCIES.includes(urgency as EventUrgency)) return 'Error: invalid urgency'
      const debounceMs = field('debounce_ms', urgency === 'debounce' ? prior?.debounceMs : undefined)
      if (debounceMs !== undefined && (urgency !== 'debounce' || typeof debounceMs !== 'number' || !Number.isFinite(debounceMs) || debounceMs <= 0)) {
        return 'Error: debounce_ms requires urgency=debounce and a positive finite duration'
      }
      if (!this.sessions) return 'Error: session scheduling is unavailable'
      this.sessions.assertCanScheduleSession(context.sessionId, targetSessionId)
      if (originSessionId !== context.sessionId) this.sessions.assertCanScheduleSession(originSessionId, targetSessionId)
      definition.target = { sessionId: targetSessionId }
      if (urgency) {
        const policy: EventDelivery = { urgency: urgency as EventUrgency }
        if (typeof debounceMs === 'number') policy.debounceMs = debounceMs
        definition.event = { type: 'cron-tick', source: 'cron', content: task, delivery: policy }
      }
      delivery = { targetSessionId, inference: 'target-owned', urgency: urgency ?? 'queue',
        ...(urgency === 'debounce' ? { debounce_ms: debounceMs ?? 30000 } : {}) }
    }
    context.signal?.throwIfAborted()
    if (interval) {
      if (previous?.schedule !== schedule) definition.intervalAnchor = new Date().toISOString()
      else if (previous.intervalAnchor) definition.intervalAnchor = previous.intervalAnchor
    }
    if (previewOnly) {
      const preview = this.cronService.previewSchedule(definition)
      return { receipt: 'Validated only; no schedule saved or executed', preview, saved: false,
        effective: { name, schedule, task, session: mode, once, timezone: preview.timezone, intervalAnchor: definition.intervalAnchor, ...delivery } }
    }
    const id = updateId ? await this.cronService.updateJob(updateId, definition) : this.cronService.addJob(definition)
    await this.cronService.flush()
    const receipt = `${updateId ? 'Updated' : 'Created'} job ${id} with schedule "${schedule}" (${
      mode === 'fresh' ? 'fresh session per run' : `existing session: ${definition.target!.sessionId}`
    })`
    const preview = this.cronService.schedulePreview(id)
    const effective = { name, schedule, task, session: mode, once, timezone: preview.timezone, intervalAnchor: definition.intervalAnchor, ...delivery }
    return { receipt, id, effective, preview }
  }
}

export class CronListTool implements Tool {
  readonly name = 'cron_list'
  readonly description = 'List Project schedules: Cron (existing session) and Automation (fresh per run), with job IDs and targets.'
  readonly parameters: ToolParameters = { type: 'object', properties: {}, additionalProperties: false }

  constructor(private cronService: CronService) {}

  async execute(_args: Record<string, unknown>, context: ExecutionContext): Promise<string> {
    context.signal?.throwIfAborted()
    const jobs = this.cronService.listJobs()
    if (jobs.length === 0) return 'No scheduled jobs.'
    return jobs.map(job => {
      const target = cronContextMode(job) === 'fresh' ? 'Automation: new session per run (fresh)'
        : `Cron: ${job.target!.sessionId} (existing)`
      const detail = job.event
        ? `${job.event.type} (${job.event.source ?? 'cron'})`
        : `"${job.task ?? ''}"`
      const workflow = this.cronService.workflowStatus(job.id)
      return `- ${job.id}: ${detail} @ ${job.schedule} -> ${target}${workflow ? ` [Workflow ${workflow.id}: ${workflow.pending} pending, ${workflow.blocked} blocked; v:workflows]` : ''}`
    }).join('\n')
  }
}

export class CronRemoveTool implements Tool {
  readonly name = 'cron_remove'
  readonly description = 'Remove a Cron or Automation by job ID and current Workflow revision. Session history is retained.'
  readonly parameters: ToolParameters = {
    type: 'object',
    properties: { id: { type: 'string', description: 'Job ID returned by cron_add or cron_list.' }, expectedRevision: { type: 'number', description: 'Current Workflow revision; inspect v:workflows.' } },
    required: ['id', 'expectedRevision'],
    additionalProperties: false,
  }

  constructor(private authoring: WorkflowAuthorAdapters['schedule']) {}

  getChatTextDisplay(args: Record<string, unknown>): string {
    return `Remove scheduled job ${String(args.id ?? '')}`
  }

  async execute(args: Record<string, unknown>, context: ExecutionContext): Promise<string> {
    context.signal?.throwIfAborted()
    if (typeof args.id !== 'string' || !args.id.trim()) return 'Error: id is required'
    return JSON.stringify(await this.authoring('schedule-remove', args, context))
  }
}

export function registerCronTools(
  importer: Pick<ImportTool, 'registerBuiltin'>,
  cron: CronService,
  sessions: SessionManager,
  resolveAgentType: ScheduleAgentResolver,
  authoring: WorkflowAuthorAdapters['schedule'],
  canManage?: (id: string) => boolean,
): void {
  const tools = [new CronAddTool(cron, sessions, resolveAgentType, authoring), new CronListTool(cron), new CronRemoveTool(authoring)]
  if (canManage) for (const tool of tools) {
    const execute = tool.execute.bind(tool)
    tool.execute = async (args, context) => {
      if (!canManage(context.sessionId) || tool.name !== 'cron_list' && context.inputSource !== 'user') throw new Error('Schedule management requires direct user input and a Project owner')
      return execute(args, context)
    }
  }
  for (const tool of tools) importer.registerBuiltin(tool.name, tool)
  importer.registerBuiltin('cron', { contracts: tools, factory: async () => tools })
}
