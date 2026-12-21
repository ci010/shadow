import type { SessionManager } from '../sessions/session-manager.ts'
import { ScheduleExecutionFailure } from '../workflows/contracts.ts'
import { automationFailureKind, type CronDispatcher } from './dispatch.ts'
import { dispatchWithResultNotification, type ResultNotificationOutcome } from './result-notifications.ts'
import type { CronJobHandler } from './service.ts'

/** Only for ordinary user schedules. Host programs and managed learning have their own receipts. */
export function userScheduleHandler(sessions: SessionManager, dispatcher: CronDispatcher): CronJobHandler {
  return async (job, signal, context) => {
    let accepted: string | undefined
    let notification: ResultNotificationOutcome | undefined
    // Retain the admitted Workflow definition but never grant a trial session attention.
    const execution = context?.trial && job.attention ? { ...job, attention: undefined } : job
    const dispatch = () => dispatcher.dispatch(execution, signal, job.task, id => { accepted = id })
    try {
      if (job.session !== 'fresh') return {
        sessionId: await dispatcher.dispatchExisting(execution, signal, context?.trial ? undefined : context?.scheduledTick),
        execution: job.event?.delivery?.urgency === 'debounce' ? 'buffered' : 'delivered',
      }
      const sessionId = context?.trial ? await dispatch()
        : await dispatchWithResultNotification(sessions, job, signal, dispatch, outcome => { notification = outcome })
      return { sessionId, execution: 'completed', notification }
    } catch (cause) {
      // Preserve the Workflow's existing blocked/uncertain-effect boundary. Never retry a model to retry a notification.
      throw new ScheduleExecutionFailure({ sessionId: accepted, execution: automationFailureKind(cause), notification }, cause)
    }
  }
}
