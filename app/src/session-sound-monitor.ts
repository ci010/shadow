import { t } from './i18n.ts'
import { ref, watch } from 'vue'
import { projectBase } from './api-url.ts'
import { projectJson } from './projects.ts'
import { parseYieldResponse } from './yield-requests.ts'
import type { NotificationSound } from './notification-sounds.ts'
import { isOneShot } from './subagent-executions.ts'
import type { LiveClient } from './live-client.ts'
import type { ProjectLiveState } from './project-live-state.ts'
import { isRecord, type SidebarSession } from './folders-sidebar.ts'

export interface SessionCompletion {
  projectId: string
  projectName: string
  sessionId: string
  name: string
  turnId: string
}

/** Only app-owned conversations participate; arbitrary legacy channel prefixes are bots too. */
function isNotificationSession(session: SidebarSession): boolean {
  return !isOneShot(session) && !session.channelAddress
    && /^(web|sub|cron):/.test(session.sessionId)
}

function isMainConversation(session: SidebarSession) {
  return isNotificationSession(session) && session.sessionId.startsWith('web:')
    && !session.parentSessionId && !session.createdBySessionId && !session.automation
}

/** App-owned observation keeps notifications independent of mounted chat panes. */
export function startSessionSoundMonitor(options: {
  base: string
  live: Partial<Pick<LiveClient, 'isLive'>>
  state: ProjectLiveState
  notify: (kind: NotificationSound) => void
  request?: typeof fetch
  completed?: (completion: SessionCompletion) => void
  error: (message: string) => void
}) {
  const projects = new Map<string, { close: () => void }>()
  const errors = new Map<string, string>()
  function report(id: string, message: string) {
    if (message) errors.set(id, message)
    else errors.delete(id)
    options.error([...new Set(errors.values())].join(' '))
  }
  function monitor(projectId: string) {
    const finished = new Map<string, { turnId: string; finalReply: boolean; revision: number }>()
    const recent = new Set<string>()
    const questions = new Map<string, string>()
    const reads = new Map<string, { controller: AbortController; dirty: boolean }>()
    const questionErrors = new Map<string, string>()
    const questionKey = 'questions:' + projectId
    let baseline = true
    function resetQuestions() {
      for (const read of reads.values()) read.controller.abort()
      reads.clear()
      questions.clear()
      questionErrors.clear()
      baseline = true
    }
    function reset() { finished.clear(); resetQuestions() }
    // A fast reply may not change the projected stage (idle -> idle).
    const incoming = ref(0)
    const isLive = () => options.live.isLive?.() ?? true
    const lease = options.state.acquireProject(options.base, projectId, {
      event: ({ payload }) => {
        if (!isLive()) { reset(); return }
        if (!isRecord(payload) || payload.event !== 'invalidate') return
        const { sessionId, completedTurnId: turnId } = payload
        if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 512
          || typeof turnId !== 'string' || !turnId.trim() || turnId.length > 512) return
        // A live completion may precede the first summary. Snapshots themselves never enqueue sounds.
        const { sessions } = lease
        if (sessions.state.error) return
        const key = JSON.stringify([sessionId, turnId])
        if (recent.has(key)) return
        recent.add(key)
        if (recent.size > 256) recent.delete(recent.values().next().value!)
        finished.set(sessionId, { turnId, finalReply: payload.finalReply === true, revision: sessions.state.revision })
        incoming.value++
      },
      reset,
    })
    const { sessions, activity } = lease
    const stopWatching = watch(() => [
      incoming.value, sessions.state.revision, sessions.state.loading, sessions.state.error,
      activity.state.revision, activity.state.loading, activity.state.error,
    ], () => {
      const error = sessions.state.error || activity.state.error
      if (sessions.state.error || !isLive()) finished.clear()
      report(`project:${projectId}`, error ? t('Some conversation notifications are unavailable. {value1}', { value1: error }) : '')
      if (!finished.size || sessions.state.loading || !sessions.state.value) return
      for (const [sessionId, turn] of finished) {
        const session = sessions.state.value.find(row => row.sessionId === sessionId)
        // A brand-new conversation's row can arrive after the turn event.
        if (!session && sessions.state.revision === turn.revision) continue
        if (!session || !isNotificationSession(session)) { finished.delete(sessionId); continue }
        if (turn.finalReply && isMainConversation(session)) {
          turn.finalReply = false
          options.notify('reply')
        }
        // Silent system toasts retain their independent completion/idle policy.
        if (activity.state.error || !options.completed) { finished.delete(sessionId); continue }
        if (activity.state.loading || activity.state.value?.stages[sessionId] !== 'idle') continue
        finished.delete(sessionId)
        options.completed({
          projectId, projectName: catalog.state.value?.find(project => project.id === projectId)?.name || projectId,
          sessionId, name: session.label, turnId: turn.turnId,
        })
      }
    }, { immediate: true })
    // Coalesce refreshes per waiting session. Other activity must not starve a slow /ask.
    async function checkQuestion(sessionId: string, silent: boolean) {
      const active = reads.get(sessionId)
      if (active) { active.dirty = true; return }
      const read = { controller: new AbortController(), dirty: false }
      reads.set(sessionId, read)
      const { signal } = read.controller
      try {
        const value = await projectJson(projectBase(options.base, projectId),
          '/api/sessions/' + encodeURIComponent(sessionId) + '/ask', { signal }, options.request ?? fetch)
        if (signal.aborted || !isLive()) return
        const question = parseYieldResponse(value, sessionId)
        questionErrors.delete(sessionId)
        if (question?.recipient.kind === 'user' && questions.get(sessionId) !== question.id) {
          questions.set(sessionId, question.id)
          if (!silent) options.notify('yield')
        }
      } catch (cause) {
        if (!signal.aborted) questionErrors.set(sessionId, t('Some conversation notifications are unavailable. {value1}', {
          value1: cause instanceof Error ? cause.message : t('Could not read session activity.'),
        }))
      } finally {
        if (!signal.aborted) {
          reads.delete(sessionId)
          report(questionKey, [...questionErrors.values()].join(' '))
          if (read.dirty && isLive()) void checkQuestion(sessionId, false)
        }
      }
    }
    const stopQuestions = watch(() => [
      sessions.state.revision, sessions.state.loading, sessions.state.error,
      activity.state.revision, activity.state.loading, activity.state.error,
    ], () => {
      if (sessions.state.error || activity.state.error || !isLive()) { resetQuestions(); return }
      if (sessions.state.loading || activity.state.loading || !sessions.state.value || !activity.state.value) return
      const stages = activity.state.value.stages
      const waiting = new Set(sessions.state.value.filter(row => stages[row.sessionId] === 'waiting' && isNotificationSession(row))
        .map(row => row.sessionId))
      for (const [id, read] of reads) if (!waiting.has(id)) { read.controller.abort(); reads.delete(id) }
      for (const id of questions.keys()) if (!Object.hasOwn(stages, id)) questions.delete(id)
      for (const id of questionErrors.keys()) if (!waiting.has(id)) questionErrors.delete(id)
      report(questionKey, [...questionErrors.values()].join(' '))
      for (const id of waiting) void checkQuestion(id, baseline)
      baseline = false
    }, { immediate: true })
    return { close() {
      reset(); stopWatching(); stopQuestions(); lease.release()
      errors.delete(questionKey); errors.delete('project:' + projectId)
    } }
  }
  const catalog = options.state.acquireCatalog(options.base)
  const stopCatalog = watch(() => [catalog.state.revision, catalog.state.error], () => {
    if (catalog.state.error) { report('catalog', t('Conversation notifications are unavailable. {error}', { error: catalog.state.error })); return }
    if (!catalog.state.value) return
    const ids = new Set(catalog.state.value.map(project => project.id))
    for (const [id, project] of projects) if (!ids.has(id)) { project.close(); projects.delete(id) }
    for (const id of ids) if (!projects.has(id)) projects.set(id, monitor(id))
    report('catalog', '')
  }, { immediate: true })
  return () => {
    stopCatalog()
    catalog.release()
    for (const project of projects.values()) project.close()
    projects.clear()
    options.error('')
  }
}
