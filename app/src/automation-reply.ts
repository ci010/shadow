import { inject, nextTick, type InjectionKey } from 'vue'
import { useRouter } from 'vue-router'
import { automationChatLocation } from './automations.ts'
import { EditorGroupsKey, EditorOwnerKey } from './editor-groups.ts'
import { projectChatLocation } from './projects.ts'
import { closePreviousSidebarConversation } from './sidebar-conversation-tabs.ts'

/** A host-owned link, not fields in automation_publish or an editable run. */
export interface ResultDiscussion {
  projectId: string
  runSessionId: string
  jobId: string
  jobName: string
  publishedAt: string
  excerpt: string
  sessionId: string
  title: string
  sourceMissing?: true
}

export interface ResultPublication {
  runId: string
  jobId: string
  startedAt: string
  publishedAt: string
  status: 'completed' | 'failed'
  timedOut: boolean
}

export interface ReplyState {
  publication?: ResultPublication
  deliveryUnknown?: boolean
  lookup: 'initial' | 'loading' | 'ready' | 'failed'
  link?: ResultDiscussion
  closed?: 'deleted' | 'archived'
  draft: string
  sending: boolean
  failure?: 'send' | 'unknown' | 'workspace'
}

/** Never fall back to sending a chat message to a one-shot worker. Hosts
 * with synchronous lookups can supply find instead of state/load. */
export interface AutomationReplies {
  find?(projectId: string, sessionId: string): ResultDiscussion | undefined
  send(projectId: string, runSessionId: string, message: string, recreate?: boolean): Promise<ResultDiscussion>
  state?(projectId: string, runSessionId: string): ReplyState
  load?(projectId: string, runSessionId: string, sessionId: string): Promise<ResultDiscussion | undefined>
}
export const AutomationRepliesKey: InjectionKey<AutomationReplies> = Symbol('AutomationReplies')

export function useDiscussionNavigation(canReplace: () => boolean) {
  const router = useRouter()
  const groups = inject(EditorGroupsKey, undefined)
  const owner = inject(EditorOwnerKey, '')
  return async (link: ResultDiscussion, original = false) => {
    const { projectId, runSessionId, jobId } = link
    const sessionId = original ? runSessionId : link.sessionId
    if (!groups) return
    const previous = groups.active(projectId)
    if (!previous?.conversation || previous.owner !== owner) return
    const replace = canReplace()
    const run = automationChatLocation(projectId, jobId, runSessionId)
    const target = original ? { ...run, query: { ...run.query, attentionRun: '1' } }
      : projectChatLocation({ projectId, sessionId })
    if (await router.push(target)) return
    await nextTick()
    const route = router.currentRoute.value
    if (route.params.projectId !== projectId || route.params.sessionId !== sessionId) return
    const active = groups.active(projectId)
    if (active?.conversation?.sessionId === sessionId && active.owner !== owner) {
      closePreviousSidebarConversation(groups, previous.id, active.owner, () => replace)
    }
  }
}
