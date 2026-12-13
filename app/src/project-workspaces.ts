import type { FolderRecord } from './folders-client.ts'
import type { SessionRef } from './api-url.ts'
import type { OtioDraftReference } from './otio-draft.ts'
import {
  createWorkbenchConversationTabs,
  type ChatDraftTab,
  type ChatSessionTab,
  type ConversationTab,
  type DraftOpenOptions,
} from './workbench-tabs.ts'

export type ConversationResource = ConversationTab
export type { ChatDraftTab, ChatSessionTab, ConversationTab, DraftOpenOptions }

/**
 * Compatibility adapter over `createWorkbenchConversationTabs`.
 * A resource keeps its stable `key` while the first send promotes its draft
 * from `chat-draft` to `chat-session`, and each Project keeps at most one
 * reusable empty draft slot.
 */
export function createConversationResources() {
  const store = createWorkbenchConversationTabs()
  return {
    resources: store.tabs,
    get(key: string): ConversationResource | undefined {
      return store.get(key)
    },
    removeKey(key: string): boolean {
      return store.removeByKey(key)
    },
    removeSession(ref: SessionRef): void {
      store.removeSession(ref)
    },
    removeProject(projectId: string): void {
      store.removeProject(projectId)
    },
    session(ref: SessionRef): ChatSessionTab {
      return store.openSession(ref)
    },
    draft(
      projectId: string,
      folder?: FolderRecord,
      openRemote = false,
      options?: Pick<DraftOpenOptions, 'isOpen' | 'isEmpty'>,
    ): ChatDraftTab {
      return store.openDraft(projectId, { folder, openRemote, ...options })
    },
    freshOtioDraft(
      projectId: string,
      folder: FolderRecord | undefined,
      takeOtioReference: () => OtioDraftReference | undefined,
    ): ChatDraftTab {
      return store.openIsolatedOtioDraft(projectId, folder, takeOtioReference)
    },
    prepared(key: string, sessionId: string): ChatSessionTab {
      return store.promoteDraft(key, sessionId)
    },
    workbenchFallback(projectId: string, isOpen?: (tab: ConversationTab) => boolean): ConversationResource {
      return store.workbenchFallback(projectId, isOpen)
    },
  }
}
