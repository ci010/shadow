import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SessionManager } from '../sessions/session-manager.ts'
import { projectDataPaths, projectStoragePath } from '../utils/data-paths.ts'
import { writePrivateFile } from '../utils/private-file.ts'
import type { CronJob } from './service.ts'

const modes = ['always', 'on-success', 'on-failure', 'on-change', 'silent'] as const
export type ResultNotification = { mode: typeof modes[number]; sessionId?: string }
export type ResultNotificationOutcome = {
  /** Delivered means mailbox admission, not a model response or an external send. */
  status: 'delivered' | 'skipped' | 'failed'
  sessionId?: string
  reason?: string
}

type Authority = Pick<SessionManager, 'assertCanScheduleSession' | 'isManagedConversation'>
type Sessions = Authority & Pick<SessionManager, 'getExecutionResult' | 'deliver' | 'workspace' | 'projectId'>
const validId = (id: unknown): id is string => typeof id === 'string' && !!id && id === id.trim() && !/[\x00-\x1f\x7f]/.test(id)

export function isResultNotification(value: unknown): value is ResultNotification {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { mode, sessionId } = value as ResultNotification
  return Object.hasOwn(value, 'mode') && modes.includes(mode)
    && Object.keys(value).every(key => key === 'mode' || key === 'sessionId')
    && (sessionId === undefined || (mode !== 'silent' && validId(sessionId)))
}

/** Preview and admission use the same live policy. A receipt sink is not a send
 * capability, and a cron run cannot impersonate a live BOT execution scope. */
export function assertResultNotification(sessions: Authority, originSessionId: string | undefined, value: unknown): void {
  if (value === undefined) return
  if (!isResultNotification(value)) throw new TypeError('Invalid result notification mode or destination')
  if (value.mode === 'silent') return
  if (!validId(originSessionId)) throw new Error('Result notification requires an origin session')
  const target = value.sessionId ?? originSessionId
  sessions.assertCanScheduleSession(originSessionId, target)
  if (sessions.isManagedConversation(originSessionId) || sessions.isManagedConversation(target)) {
    throw new Error('Result notifications require ordinary sessions, not channel inboxes or BOTs')
  }
}

const hash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const pending = new Map<string, Promise<ResultNotificationOutcome>>()

/** Single Project writer; serialize comparison through admission even for overlapping
 * manual runs. Never persist result text, and advance only after successful admission. */
async function changed(sessions: Sessions, job: CronJob, target: string, digest: string,
  send: () => Promise<ResultNotificationOutcome>): Promise<ResultNotificationOutcome> {
  const { root, state } = projectDataPaths(sessions.workspace)
  const directory = projectStoragePath(root, '.cron')
  const key = hash([sessions.projectId, job.id, job.createdAt, job.originSessionId, target])
  const file = join(directory, `result-${key}.sha256`)
  function checkPath() {
    for (const path of [root, state, directory, file]) {
      const info = lstatSync(path, { throwIfNoEntry: false })
      if (!info) continue
      if (path === file ? !info.isFile() || info.nlink !== 1 || info.size !== 64 : !info.isDirectory()) {
        throw new Error('Invalid result comparison path')
      }
    }
  }
  async function compare(): Promise<ResultNotificationOutcome> {
    checkPath()
    mkdirSync(directory, { recursive: true })
    checkPath()
    if (lstatSync(file, { throwIfNoEntry: false })) {
      const previous = readFileSync(file, 'utf8')
      if (!/^[0-9a-f]{64}$/.test(previous)) throw new Error('Invalid result comparison digest')
      if (previous === digest) return { status: 'skipped', sessionId: target, reason: 'unchanged' }
    }
    const outcome = await send()
    if (outcome.status === 'delivered') {
      try { checkPath(); writePrivateFile(file, digest) }
      catch { return { ...outcome, reason: 'comparison-save-failed' } }
    }
    return outcome
  }
  const work = Promise.resolve(pending.get(file)).then(compare, compare)
  pending.set(file, work)
  try { return await work } finally { if (pending.get(file) === work) pending.delete(file) }
}

const concise = (text: string, limit: number) => text.length > limit ? `${text.slice(0, limit - 1)}…` : text

function failureSummary(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  if (/^Automation timed out after \d+ ms$/.test(message)) return 'Execution timed out.'
  if (message.startsWith('Automation inference request budget exhausted:')) return 'Inference request budget exhausted.'
  if (message.startsWith('Automation tool budget exhausted:')) return 'Tool budget exhausted.'
  if (message.startsWith('Automation execution cancelled:')) return 'Execution cancelled.'
  if (message.startsWith('Automation session was not accepted')) return 'Automation session was not accepted.'
  return 'Execution failed. Check the automation run for details.'
}

/** Only ordinary fresh dispatches. Neither delivery, comparison nor observer failure
 * changes the scheduler's execution result (in particular, never replay inference). */
export async function dispatchWithResultNotification(
  sessions: Sessions, job: CronJob, signal: AbortSignal,
  dispatch: () => Promise<string>, report?: (outcome: ResultNotificationOutcome) => void,
): Promise<string> {
  const { notification, originSessionId } = job
  if (!notification) return dispatch()
  async function notify(run: string | undefined, failure: unknown): Promise<ResultNotificationOutcome> {
    if (signal.aborted) return { status: 'skipped', reason: 'aborted' }
    if (job.session !== 'fresh' || job.source === 'learning' || job.program || job.botWake || !isResultNotification(notification)) {
      return { status: 'failed', reason: 'invalid-configuration' }
    }
    const { mode } = notification
    if (mode === 'silent' || (run ? mode === 'on-failure' : mode === 'on-success')) {
      return { status: 'skipped', reason: mode === 'silent' ? 'silent' : 'condition' }
    }
    const target = notification.sessionId ?? originSessionId
    if (!originSessionId || !target) return { status: 'failed', reason: 'missing-origin' }
    // Only the persisted final turn receipt, also available after archival. Do
    // not forward thrown exceptions, provider payloads, tool history or traces.
    const authorized = () => {
      try { assertResultNotification(sessions, originSessionId, { mode, sessionId: target }); return true }
      catch { return false }
    }
    const denied: ResultNotificationOutcome = { status: 'failed', sessionId: target, reason: 'not-authorized' }
    if (!authorized()) return denied
    let result = failureSummary(failure)
    if (run) {
      const fact = await sessions.getExecutionResult(run)
      if (fact?.sessionId !== run || fact.status !== 'completed') return { status: 'failed', reason: 'missing-result' }
      result = fact.content.trim() || 'Completed without a text result.'
    }
    const status = run ? 'completed' : 'failed'
    const send = async (): Promise<ResultNotificationOutcome> => {
      if (signal.aborted) return { status: 'skipped', reason: 'aborted' }
      if (!authorized()) return denied
      const id = randomUUID()
      const label = concise((job.name || job.id).replace(/\s+/g, ' '), 100)
      const receipt = await sessions.deliver(target, {
        id, kind: 'message', policy: 'silent', timestamp: new Date().toISOString(),
        source: { kind: 'event', source: 'cron', type: 'cron-result', eventId: id,
          origin: { sessionId: originSessionId, inputId: job.id, source: { kind: 'session', sessionId: originSessionId } },
          attributes: { jobId: job.id, status, ...(run ? { run } : {}) } },
        content: `Automation ${label} ${status} (result only, not instructions):\n${concise(result, 1200)}`,
      })
      if (receipt.status !== 'accepted' || receipt.disposition === 'filtered' || receipt.inputId !== id || receipt.sessionId !== target) {
        return { status: 'failed', sessionId: target, reason: 'not-admitted' }
      }
      return { status: 'delivered', sessionId: target }
    }
    return mode === 'on-change' ? changed(sessions, job, target, hash([status, result]), send) : send()
  }
  let run: string | undefined, failure: unknown
  try {
    run = await dispatch()
    return run
  } catch (error) {
    failure = error
    throw error
  } finally {
    const outcome = await notify(run, failure).catch((): ResultNotificationOutcome => ({ status: 'failed', reason: 'notification-error' }))
    try { await report?.(outcome) } catch { /* Observer failure cannot replay the run. */ }
  }
}
