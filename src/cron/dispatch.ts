import type { SessionManager } from '../sessions/session-manager.ts'
import { cronContextMode, type CronJob } from './service.ts'
import type { ReasoningEffort } from '../agent/llm-config.ts'
import { isAutomationAttention, type AutomationSessionRef } from './contracts.ts'
import { isUserFreshSchedule, supportsScheduleAttention } from './delivery.ts'

class AutomationFailure extends Error {
  constructor(readonly kind: 'timeout' | 'budget' | 'cancelled', message: string) { super(message) }
}

export function automationFailureKind(error: unknown): 'failed' | 'timeout' | 'budget' | 'cancelled' {
  if (error instanceof AutomationFailure) return error.kind
  return error instanceof Error && error.name === 'AbortError' ? 'cancelled' : 'failed'
}

// Keep cancellation cooperative: wait for the session's completion barrier before archiving.
function withDeadline(parent: AbortSignal, timeoutMs: number) {
  const controller = new AbortController()
  const signal = AbortSignal.any([parent, controller.signal])
  const started = performance.now()
  let timer: ReturnType<typeof setTimeout>
  function arm() {
    if (parent.aborted) return
    const remaining = timeoutMs - (performance.now() - started)
    if (remaining <= 0) controller.abort(new AutomationFailure('timeout', `Automation timed out after ${timeoutMs} ms`))
    else timer = setTimeout(arm, Math.min(Math.ceil(remaining), 2_147_483_647))
  }
  arm()
  return {
    signal,
    check: () => controller.signal.throwIfAborted(),
    get timedOut() { return controller.signal.aborted },
    clear: () => clearTimeout(timer),
  }
}

/** All fresh executions, including learning, enter the normal SessionManager lifecycle. */
export class CronDispatcher {
  constructor(
    private sessions: SessionManager,
    private deliverEvent: (job: CronJob, targetSessionId: string, signal: AbortSignal, scheduledTick?: true) => Promise<void>,
    private changed: (sessionId?: string) => void = () => {},
  ) {}

  async dispatchExisting(job: CronJob, signal: AbortSignal, scheduledTick?: true): Promise<string> {
    signal.throwIfAborted()
    if (job.program || job.botWake || job.attention !== undefined || cronContextMode(job) !== 'existing') throw new Error('Invalid existing-session cron delivery')
    const target = job.target?.sessionId
    if (!target) throw new Error('Existing-session cron requires a target session.')
    this.sessions.assertCanScheduleSession(job.originSessionId ?? target, target)
    await this.deliverEvent(job, target, signal, scheduledTick)
    return target
  }

  async dispatch(job: CronJob, signal: AbortSignal, task = job.task ?? '', onAccepted?: (sessionId: string) => void, executionLimits?: NonNullable<Parameters<SessionManager['startSession']>[0]['executionLimits']>, inference?: { model?: string; reasoningEffort?: ReasoningEffort }): Promise<string> {
    signal.throwIfAborted()
    if (job.program) throw new Error('Program automation requires its host handler; agent dispatch is forbidden.')
    if (job.attention !== undefined && (executionLimits || !supportsScheduleAttention(job) || !isAutomationAttention(job.attention))) {
      throw new TypeError('Invalid schedule attention')
    }
    const mode = cronContextMode(job)
    if (mode === 'existing') return this.dispatchExisting(job, signal)
    // Revalidate the owning session and folder/capability through SessionManager.
    if (job.independent !== true && job.originSessionId && !this.sessions.getSessionState(job.originSessionId)) {
      throw new Error('Automation origin session is no longer available')
    }
    const runId = crypto.randomUUID()
    const automation: AutomationSessionRef = {
      jobId: job.id, name: job.name ?? job.task ?? job.id, runId,
      startedAt: new Date().toISOString(), contextMode: 'fresh',
      config: {
        source: job.source ?? 'cron', schedule: job.schedule, task,
        ...(job.attention && { attention: structuredClone(job.attention) }),
        agentType: job.agentType ?? 'general', originSessionId: job.originSessionId,
      },
    }
    const sessionId = `cron:${runId}`
    const deadline = job.timeoutMs === undefined ? undefined : withDeadline(signal, job.timeoutMs)
    const { maxInferenceRequests, maxToolCalls } = job
    let exhausted: 'inference request' | 'tool' | undefined
    const budget = maxInferenceRequests !== undefined || maxToolCalls !== undefined
      ? { maxInferenceRequests, maxToolCalls, onExhausted: (kind: 'inference request' | 'tool') => { exhausted = kind } } : undefined
    try {
      const started = await this.sessions.startSession({
        channel: 'cron', chatId: runId, agentType: job.agentType ?? 'general',
        task, signal: deadline?.signal ?? signal, mode: 'task', automation, waitForCompletion: true,
        ...(budget && { automationBudget: budget }),
        model: inference?.model ?? job.model, reasoningEffort: inference?.reasoningEffort ?? job.reasoningEffort,
        ...(job.source !== 'learning' ? { statePersistence: { version: 1 as const, kind: 'fresh-automation' as const, jobId: job.id } } : {}),
        onAccepted, executionLimits: executionLimits ?? job.executionLimits,
        // Only an independent private Web schedule has a durable Project owner.
        ...(job.independent && job.ownerProjectId && job.ownerProjectId === this.sessions.projectId
          && job.originSessionId?.startsWith('web:') && !executionLimits && isUserFreshSchedule(job)
          ? { automationWorkRead: true } : {}),
        locality: {
          folderId: job.folderId, initiativeId: job.initiativeId,
          workspaceRoot: job.workspaceRoot, workdir: job.workdir,
        },
      })
      deadline?.check()
      if (!started) throw new Error(`Automation session was not accepted (agent type: ${job.agentType})`)
      const status = this.sessions.getSessionState(started)?.executionStatus
      if (status === 'cancelled') throw new AutomationFailure('cancelled', `Automation execution cancelled: ${started}`)
      if (status === 'failed' && exhausted) throw new AutomationFailure('budget', `Automation ${exhausted} budget exhausted: ${started}`)
      if (status === 'failed') throw new Error(`Automation execution failed: ${started}`)
      return started
    } catch (error) {
      deadline?.check()
      throw error
    } finally {
      deadline?.clear()
      try { if (job.source !== 'learning') await this.sessions.finalizeAutomation(sessionId, deadline?.timedOut ? 'timeout' : undefined) }
      finally { this.changed(sessionId) }
    }
  }
}
