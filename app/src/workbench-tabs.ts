import { t } from './i18n.ts'
import { projectResourceKey } from './projects.ts'
import { createUuid } from './uuid.ts'
import type { FolderRecord } from './folders-client.ts'
import type { SessionRef } from './api-url.ts'
import type { KnowledgeTabRequest, OpenFile, ProjectTab } from './file-workbench.ts'
import type { OtioDraftReference } from './otio-draft.ts'
import type { APP_EDITOR_SCOPE } from './editor-groups.ts'

export type AppWorkbenchTabDoc = 'usage' | 'settings'

/**
 * Discriminated union describing every top-level workbench tab identity.
 * Conversation tabs (`chat-draft` and `chat-session`) keep a stable `key`
 * across first-send promotion so Vue component state, composer focus and split
 * placement survive the transition from unsent draft to persisted session.
 */
export interface ChatDraftTab {
  kind: 'chat-draft'
  /** Stable tab / controller key (matches EditorDescriptor.owner). */
  key: string
  projectId: string
  sessionId: ''
  /** Whether this draft is dedicated (e.g. OTIO review) and never reused as the project's general empty draft slot. */
  isolated?: boolean
  folder?: FolderRecord
  openRemote?: boolean
  /** Monotonically incremented whenever a reused empty draft is retargeted to a new folder/remote destination. */
  draftRevision?: number
  takeOtioReference?: () => OtioDraftReference | undefined
  inspection?: boolean
  childSessionId?: string
  knowledgeRequest?: KnowledgeTabRequest
}

export interface ChatSessionTab {
  kind: 'chat-session'
  key: string
  projectId: string
  sessionId: string
  folder?: FolderRecord
  openRemote?: boolean
  draftRevision?: number
  takeOtioReference?: () => OtioDraftReference | undefined
  inspection?: boolean
  childSessionId?: string
  knowledgeRequest?: KnowledgeTabRequest
}

export type ConversationTab = ChatDraftTab | ChatSessionTab

export type WorkbenchTab =
  | ConversationTab
  | { kind: 'project-doc'; key: string; projectId: string; doc: ProjectTab }
  | { kind: 'knowledge'; key: string; projectId: string; entryId?: string }
  | { kind: 'file'; key: string; projectId: string; file: OpenFile }
  | { kind: 'app-doc'; key: string; projectId: typeof APP_EDITOR_SCOPE; doc: AppWorkbenchTabDoc }

export function isChatDraftTab(tab: ConversationTab | undefined): tab is ChatDraftTab {
  return !!tab && tab.kind === 'chat-draft' && !tab.sessionId
}

export function isChatSessionTab(tab: ConversationTab | undefined): tab is ChatSessionTab {
  return !!tab && tab.kind === 'chat-session' && !!tab.sessionId
}

export function isReusableEmptyDraftTab(
  tab: ConversationTab,
  projectId: string,
  options?: {
    isOpen?: (tab: ConversationTab) => boolean
    isEmpty?: (tab: ConversationTab) => boolean
  },
): tab is ChatDraftTab {
  if (!isChatDraftTab(tab) || tab.projectId !== projectId || tab.isolated) return false
  if (options?.isOpen && !options.isOpen(tab)) return false
  if (options?.isEmpty && !options.isEmpty(tab)) return false
  return true
}

export interface DraftOpenOptions {
  folder?: FolderRecord
  openRemote?: boolean
  /** Optional predicate identifying whether a tab currently has an open editor tab in EditorGroups. */
  isOpen?: (tab: ConversationTab) => boolean
  /** Optional predicate identifying whether a draft tab is still empty / reusable. */
  isEmpty?: (tab: ConversationTab) => boolean
}

/**
 * Single source of truth for conversation tabs (`chat-draft` and `chat-session`).
 *
 * Option A policy (single reusable empty draft per Project):
 * - At most one reusable empty draft tab exists per Project.
 * - Opening a new draft reuses that Project's existing empty draft (retargeting
 *   its folder/remote location when requested) instead of multiplying "New conversation" tabs.
 * - Sending a draft promotes it in-place from `chat-draft` to `chat-session`
 *   while preserving its stable `key`.
 * - Closing a draft tab removes it from the store so closed drafts never linger
 *   as hidden mounted controllers or resurface as duplicates.
 */
export function createWorkbenchConversationTabs() {
  const tabs: ConversationTab[] = []

  function findReusableDraft(projectId: string, options?: DraftOpenOptions): ChatDraftTab | undefined {
    const candidates = tabs.filter((tab): tab is ChatDraftTab =>
      isChatDraftTab(tab) && tab.projectId === projectId && !tab.isolated)
    // Prefer an already-open empty draft so we never leave a duplicate open tab behind.
    if (options?.isOpen) {
      const openEmpty = candidates.find(tab => options.isOpen!(tab) && (!options.isEmpty || options.isEmpty(tab)))
      if (openEmpty) return openEmpty
    }
    // Otherwise reuse any remaining empty draft (e.g. before EditorViewHost has mounted or in headless tests).
    return candidates.find(tab => (!options?.isOpen || options.isOpen(tab)) && (!options?.isEmpty || options.isEmpty(tab)))
  }

  function allocateDraftKey(projectId: string, baseId: string): string {
    const base = projectResourceKey(projectId, 'draft', baseId)
    return tabs.some(item => item.key === base) ? `${base}:${createUuid()}` : base
  }

  return {
    tabs,

    get(key: string): ConversationTab | undefined {
      return tabs.find(item => item.key === key)
    },

    findBySession(ref: SessionRef): ChatSessionTab | undefined {
      return tabs.find((item): item is ChatSessionTab =>
        item.projectId === ref.projectId && item.sessionId === ref.sessionId && !!item.sessionId)
    },

    removeByKey(key: string): boolean {
      const index = tabs.findIndex(item => item.key === key)
      if (index < 0) return false
      tabs.splice(index, 1)
      return true
    },

    removeSession(ref: SessionRef): void {
      for (let index = tabs.length - 1; index >= 0; index--) {
        if (tabs[index]!.projectId === ref.projectId && tabs[index]!.sessionId === ref.sessionId) {
          tabs.splice(index, 1)
        }
      }
    },

    removeProject(projectId: string): void {
      for (let index = tabs.length - 1; index >= 0; index--) {
        if (tabs[index]!.projectId === projectId) tabs.splice(index, 1)
      }
    },

    openSession(ref: SessionRef): ChatSessionTab {
      const existing = this.findBySession(ref)
      if (existing) return existing
      const item: ChatSessionTab = {
        kind: 'chat-session',
        key: projectResourceKey(ref.projectId, 'session', ref.sessionId),
        projectId: ref.projectId,
        sessionId: ref.sessionId,
      }
      tabs.push(item)
      return item
    },

    /**
     * Open or reuse the Project's single empty draft slot.
     * When an existing empty draft is reused, its target `folder` and `openRemote`
     * are updated in place and `draftRevision` is bumped so the mounted ChatTab
     * updates its execution location without creating a second tab.
     */
    openDraft(projectId: string, options: DraftOpenOptions = {}): ChatDraftTab {
      const folder = options.folder
      const openRemote = options.openRemote ?? false
      const reusable = findReusableDraft(projectId, options)
      if (reusable) {
        const folderChanged = reusable.folder?.id !== folder?.id || reusable.folder !== folder
        const remoteChanged = !!reusable.openRemote !== openRemote
        if (folderChanged || remoteChanged || openRemote) {
          reusable.folder = folder
          reusable.openRemote = openRemote
          reusable.draftRevision = (reusable.draftRevision ?? 0) + 1
        }
        return reusable
      }
      const baseId = openRemote ? 'remote' : folder?.id ?? 'scratch'
      const item: ChatDraftTab = {
        kind: 'chat-draft',
        key: allocateDraftKey(projectId, baseId),
        projectId,
        sessionId: '',
        folder,
        openRemote,
        draftRevision: 0,
      }
      tabs.push(item)
      return item
    },

    /**
     * Open an isolated draft with a pre-attached OTIO review reference.
     * Isolated drafts do not share the general empty draft slot or its composer key.
     */
    openIsolatedOtioDraft(
      projectId: string,
      folder: FolderRecord | undefined,
      takeOtioReference: () => OtioDraftReference | undefined,
    ): ChatDraftTab {
      const item: ChatDraftTab = {
        kind: 'chat-draft',
        key: `${projectResourceKey(projectId, 'draft', folder?.id ?? 'scratch')}:${createUuid()}`,
        projectId,
        sessionId: '',
        isolated: true,
        folder,
        draftRevision: 0,
        takeOtioReference,
      }
      tabs.push(item)
      return item
    },

    /** Promote an unsent draft tab into a persisted session tab while keeping its stable `key`. */
    promoteDraft(key: string, sessionId: string): ChatSessionTab {
      const item = tabs.find(entry => entry.key === key)
      if (!item) throw new Error(t('The owning conversation draft is unavailable.'))
      if (item.sessionId && item.sessionId !== sessionId) {
        throw new Error(t('A draft cannot change session identity.'))
      }
      const promoted = item as unknown as ChatSessionTab
      promoted.kind = 'chat-session'
      promoted.sessionId = sessionId
      return promoted
    },

    /** Pick an existing conversation tab in `projectId` (preferring open ones) or create a draft. */
    workbenchFallback(projectId: string, isOpen?: (tab: ConversationTab) => boolean): ConversationTab {
      if (isOpen) {
        const openTab = tabs.findLast(item => item.projectId === projectId && isOpen(item))
        if (openTab) return openTab
      }
      return tabs.findLast(item => item.projectId === projectId) ?? this.openDraft(projectId, { isOpen })
    },
  }
}

export type WorkbenchConversationTabs = ReturnType<typeof createWorkbenchConversationTabs>
