<template>
  <div ref="root" class="file-workbench" :class="{ 'explorer-docked': expanded && wide, 'mobile-workbench': mobileLayout }" :style="{ '--explorer-width': `${explorerWidth}px` }">
    <Teleport v-if="mobileHeader.visible.value && mobileHeader.chrome?.headerTarget.value" :to="mobileHeader.chrome.headerTarget.value">
      <button ref="mobileTitleButton" class="mobile-document-title" type="button" :aria-label="t('Switch view')" aria-haspopup="dialog" :aria-expanded="viewsOpen" @click="viewsOpen = true">
        <span>{{ selectedTitle }}</span><span class="i-lucide-chevron-down" aria-hidden="true" />
      </button>
      <button ref="mobileActionsButton" class="mobile-document-more" type="button" :aria-label="t('Conversation and document actions')" aria-haspopup="dialog" :aria-expanded="actionsOpen" @click="actionsOpen = true">
        <span class="i-lucide-ellipsis w-5 h-5" aria-hidden="true" />
      </button>
    </Teleport>
    <MobileSheet v-if="mobileLayout" :open="viewsOpen" :label="t('Open views')" :return-focus="mobileTitleButton" @update:open="viewsOpen = $event">
      <div v-for="entry in otherEditors" :key="entry.id" class="mobile-view-row"><button @click="groups?.activate(entry.id); viewsOpen = false">{{ entry.label }}</button><HoverInfo v-if="entry.closable" :text="t('Close {value1}', { value1: entry.label })" v-slot="{ triggerProps }"><button class="mobile-view-close" v-bind="triggerProps" :aria-label="t('Close {value1}', { value1: entry.label })" @click="groups?.close(entry.id)"><span class="i-lucide-x" aria-hidden="true" /></button></HoverInfo></div>
      <div class="mobile-view-row"><button :aria-current="tabs.selected === '' ? 'page' : undefined" @click="chooseMobileView('')"><span :class="primaryIcon" aria-hidden="true" /><span>{{ primaryLabel || conversationTitle || t('Conversation') }}</span></button></div>
      <div v-if="knowledgeEnabled" class="mobile-view-row">
        <button :aria-current="tabs.selected === KNOWLEDGE_TAB_KEY ? 'page' : undefined" @click="chooseMobileKnowledge"><span class="i-lucide-book-open" aria-hidden="true" /><span>{{ t('Knowledge') }}</span></button>
        <button v-if="tabs.knowledge" class="mobile-view-close" :aria-label="t('Close Knowledge')" @click="closeFile(KNOWLEDGE_TAB_KEY, false)"><span class="i-lucide-x" aria-hidden="true" /></button>
      </div>
      <div v-for="entryId in tabs.knowledgeEntries ?? []" :key="entryId" class="mobile-view-row">
        <button :aria-current="tabs.selected === knowledgeEntryTabKey(entryId) ? 'page' : undefined" @click="chooseMobileView(knowledgeEntryTabKey(entryId))"><span class="i-lucide-book-open" aria-hidden="true" /><span>{{ knowledgeLabel(entryId) }}</span></button>
        <button class="mobile-view-close" :aria-label="t('Close {value1}', { value1: knowledgeLabel(entryId) })" @click="closeFile(knowledgeEntryTabKey(entryId), false)"><span class="i-lucide-x" aria-hidden="true" /></button>
      </div>
      <div v-for="tab in tabs.projectTabs ?? []" :key="tab" class="mobile-view-row">
        <button :aria-current="tabs.selected === projectTabKey(tab) ? 'page' : undefined" @click="chooseMobileView(projectTabKey(tab))"><span :class="projectTabIcon(tab)" aria-hidden="true" /><span>{{ projectTabLabel(tab) }}</span></button>
        <button class="mobile-view-close" :aria-label="t('Close {value1}', { value1: projectTabLabel(tab) })" @click="closeFile(projectTabKey(tab), false)"><span class="i-lucide-x" aria-hidden="true" /></button>
      </div>
      <div v-for="file in tabs.files" :key="fileTabKey(file)" class="mobile-view-row">
        <button :aria-current="tabs.selected === fileTabKey(file) ? 'page' : undefined" @click="chooseMobileView(fileTabKey(file))"><span :class="file.view === 'diff' ? 'i-lucide-file-diff' : fileIcon(file.entry.name)" aria-hidden="true" /><span>{{ file.path }}{{ file.view === 'diff' ? t(' (changes)') : '' }}</span></button>
        <button class="mobile-view-close" :aria-label="t('Close {path}', { path: file.path })" @click="closeFile(fileTabKey(file), false)"><span class="i-lucide-x" aria-hidden="true" /></button>
      </div>
    </MobileSheet>
    <MobileSheet v-if="mobileLayout" :open="actionsOpen" :label="t('Conversation and document actions')" :return-focus="mobileActionsButton" @update:open="actionsOpen = $event">
      <div class="mobile-workbench-actions">
        <slot name="actions" />
        <button v-if="explorerAvailable || knowledgeSelected" @click="showMobileFiles"><span class="i-lucide-folder-open" aria-hidden="true" />{{ knowledgeSelected ? t('Knowledge explorer') : t('Browse files') }}</button>
        <button v-if="!isPermanentDocumentTab(tabs.selected)" @click="closeFile(tabs.selected); actionsOpen = false"><span class="i-lucide-x" aria-hidden="true" />{{ t('Close current document') }}</button>
        <button v-if="tabs.files.length > 1 || tabs.knowledge || tabs.projectTabs?.length" @click="closeAllTabs(); actionsOpen = false">{{ t('Close all documents') }}</button>
        <slot name="mobile-actions" :close="closeMobileActions" :trigger="mobileActionsButton" />
      </div>
    </MobileSheet>
    <div class="workbench-editor">
      <div v-show="!mobileLayout && !groups" class="document-toolbar">
        <HoverInfo v-if="explorerAvailable || knowledgeSelected" :text="knowledgeSelected ? t('Toggle Knowledge navigation (Ctrl+Shift+E)') : t('Toggle files (Ctrl+Shift+E)')" v-slot="{ triggerProps }">
        <button v-bind="triggerProps" ref="explorerButton" class="workbench-button explorer-toggle" :aria-label="knowledgeSelected ? t('Toggle Knowledge navigation') : t('Toggle files')" aria-keyshortcuts="Control+Shift+E" :aria-controls="`${id}-explorer`" :aria-expanded="expanded" @click="toggleExplorer">
          <span class="i-lucide-panel-left" aria-hidden="true" />
        </button>
        </HoverInfo>
        <div class="document-tablist" role="tablist" :aria-label="t('Open documents')" @wheel="scrollTabs">
          <div class="document-tab conversation-tab fixed-tab" :class="{ selected: tabs.selected === '' }" @mousedown="preventMiddleScroll" @auxclick="middleClickTab($event, '')">
            <button :id="tabId('')" role="tab" :aria-selected="tabs.selected === ''" :tabindex="tabs.selected === '' ? 0 : -1" :aria-controls="panelId('')" @click="selectTab('')" @keydown="tabKey($event, '')">
              <SessionActivity v-if="primaryActivity" v-bind="primaryActivity" compact icon-only status-icons /><span v-else class="document-icon" :class="primaryIcon" aria-hidden="true" /><span>{{ primaryLabel || t('Conversation') }}</span>
            </button>
          </div>
          <div ref="documentTabs" class="document-tabs">
          <div v-if="tabs.knowledge" class="document-tab" :class="{ selected: tabs.selected === KNOWLEDGE_TAB_KEY }"
            @mousedown="preventMiddleScroll" @auxclick="middleClickTab($event, KNOWLEDGE_TAB_KEY)" @contextmenu.prevent.stop="openTabMenu($event, KNOWLEDGE_TAB_KEY)">
            <button :id="tabId(KNOWLEDGE_TAB_KEY)" role="tab" :aria-selected="tabs.selected === KNOWLEDGE_TAB_KEY"
              :tabindex="tabs.selected === KNOWLEDGE_TAB_KEY ? 0 : -1" :aria-controls="panelId(KNOWLEDGE_TAB_KEY)"
              @click="selectTab(KNOWLEDGE_TAB_KEY)" @keydown="tabKey($event, KNOWLEDGE_TAB_KEY)">
              <span class="document-icon i-lucide-book-open" aria-hidden="true" /><span>{{ t('Knowledge') }}</span>
            </button>
            <button class="document-close" :aria-label="t('Close Knowledge')" @click="closeFile(KNOWLEDGE_TAB_KEY)"><span class="i-lucide-x" aria-hidden="true" /></button>
          </div>
          <div v-for="entryId in tabs.knowledgeEntries ?? []" :key="knowledgeEntryTabKey(entryId)" class="document-tab" :class="{ selected: tabs.selected === knowledgeEntryTabKey(entryId) }"
            @mousedown="preventMiddleScroll" @auxclick="middleClickTab($event, knowledgeEntryTabKey(entryId))" @contextmenu.prevent.stop="openTabMenu($event, knowledgeEntryTabKey(entryId))">
            <button :id="tabId(knowledgeEntryTabKey(entryId))" role="tab" :aria-selected="tabs.selected === knowledgeEntryTabKey(entryId)"
              :tabindex="tabs.selected === knowledgeEntryTabKey(entryId) ? 0 : -1" :aria-controls="panelId(knowledgeEntryTabKey(entryId))"
              :title="entryId" @click="selectTab(knowledgeEntryTabKey(entryId))" @keydown="tabKey($event, knowledgeEntryTabKey(entryId))">
              <span class="document-icon i-lucide-book-open" aria-hidden="true" /><span class="document-name">{{ knowledgeLabel(entryId) }}</span>
            </button>
            <button class="document-close" :aria-label="t('Close {value1}', { value1: knowledgeLabel(entryId) })" @click="closeFile(knowledgeEntryTabKey(entryId))"><span class="i-lucide-x" aria-hidden="true" /></button>
          </div>
          <div v-for="tab in tabs.projectTabs ?? []" :key="tab" class="document-tab" :class="{ selected: tabs.selected === projectTabKey(tab) }"
            @mousedown="preventMiddleScroll" @auxclick="middleClickTab($event, projectTabKey(tab))" @contextmenu.prevent.stop="openTabMenu($event, projectTabKey(tab))">
            <button :id="tabId(projectTabKey(tab))" role="tab" :aria-selected="tabs.selected === projectTabKey(tab)"
              :tabindex="tabs.selected === projectTabKey(tab) ? 0 : -1" :aria-controls="panelId(projectTabKey(tab))"
              @click="selectTab(projectTabKey(tab))" @keydown="tabKey($event, projectTabKey(tab))">
              <span class="document-icon" :class="projectTabIcon(tab)" aria-hidden="true" /><span class="document-name">{{ projectTabLabel(tab) }}</span>
            </button>
            <button class="document-close" :aria-label="t('Close {value1}', { value1: projectTabLabel(tab) })" @click="closeFile(projectTabKey(tab))"><span class="i-lucide-x" aria-hidden="true" /></button>
          </div>
          <div v-for="file in tabs.files" :key="fileTabKey(file)" class="document-tab" :class="{ selected: tabs.selected === fileTabKey(file) }" @mousedown="preventMiddleScroll" @auxclick="middleClickTab($event, fileTabKey(file))" @contextmenu.prevent.stop="openTabMenu($event, fileTabKey(file))">
            <HoverInfo :text="`${file.path}${file.view === 'diff' ? t('\nChanges from HEAD') : ''}`" v-slot="{ triggerProps }">
            <button v-bind="triggerProps" :id="tabId(fileTabKey(file))" role="tab" :aria-selected="tabs.selected === fileTabKey(file)" :tabindex="tabs.selected === fileTabKey(file) ? 0 : -1" :aria-controls="panelId(fileTabKey(file))" :aria-label="`${file.path}${file.view === 'diff' ? t(' changes') : ''}`" @click="selectTab(fileTabKey(file))" @keydown="tabKey($event, fileTabKey(file))">
              <span class="document-icon" :class="file.view === 'diff' ? 'i-lucide-file-diff' : fileIcon(file.entry.name)" aria-hidden="true" /><span class="document-name">{{ file.entry.name }}{{ file.view === 'diff' ? t(' (changes)') : '' }}</span>
            </button>
            </HoverInfo>
            <HoverInfo :text="t('Close {name}{value2}', { name: file.entry.name, value2: file.view === 'diff' ? t(' changes') : '' })" v-slot="{ triggerProps }">
            <button v-bind="triggerProps" class="document-close" :aria-label="t('Close {path}{value2}', { path: file.path, value2: file.view === 'diff' ? t(' changes') : '' })" @click="closeFile(fileTabKey(file))"><span class="i-lucide-x" aria-hidden="true" /></button>
            </HoverInfo>
          </div>
          <Teleport to="body">
            <OverlayTransition>
            <div v-if="tabMenu" class="document-menu-backdrop" @pointerdown.self="dismissTabMenu(true)" @contextmenu.prevent.self="dismissTabMenu(true)">
              <div ref="menuElement" class="document-menu" role="menu" :aria-label="t('Document tab actions')" :style="menuPosition" @keydown="menuKey">
                <button type="button" role="menuitem" @click="runTabAction('close')">{{ t('Close') }}</button>
                <button type="button" role="menuitem" :disabled="tabs.files.length + (tabs.knowledgeEntries?.length ?? 0) + (tabs.projectTabs?.length ?? 0) + Number(!!tabs.knowledge) < 2" @click="runTabAction('others')">{{ t('Close others') }}</button>
                <button type="button" role="menuitem" @click="runTabAction('all')"><span>{{ t('Close all') }}</span><span class="document-menu-shortcut">Ctrl+Shift+W</span></button>
              </div>
            </div>
            </OverlayTransition>
          </Teleport>
          </div>
        </div>
        <slot name="actions" />
      </div>
      <div class="workbench-content" :class="{ 'draft-document': draft && tabs.selected === '' }">
        <EditorViewHost :descriptor="descriptor('', primaryLabel || conversationTitle || t('Conversation'), primaryIcon)" :initially-parked="!!knowledgeRequest" :selected="primarySelected" :active="active">
        <div ref="viewRoot" class="workbench-view-layout">
    <button v-if="expanded && !wide" class="explorer-backdrop" :aria-label="t('Dismiss files')" @click="collapseExplorer" />
    <aside v-if="!groups && (explorerAvailable || (tabs.knowledge && knowledgeEnabled))" v-show="expanded" :id="`${id}-explorer`" class="workbench-explorer" :class="{ drawer: !wide }" :aria-label="knowledgeSelected ? t('Knowledge explorer') : t('File explorer')" @keydown.esc.stop.prevent="collapseExplorer">
      <div v-if="!groups && explorerAvailable" v-show="!knowledgeSelected" class="file-spaces">
      <button v-if="folderId" class="file-space-root" :aria-expanded="fileSpace === 'project'" @click="fileSpace = fileSpace === 'project' ? undefined : 'project'"><span class="i-lucide-folder" aria-hidden="true" />{{ t('Project files') }}</button>
      <FileTree v-if="fileSpace === 'project' && folderId" v-show="!knowledgeSelected" :api-base="apiBase" :session-id="sessionId" :folder-id="folderId" tree-only :active="active && expanded && !knowledgeSelected"
        :remote="remote" :selected-path="!selectedSource?.sessionWorkspace ? selectedFilePath : undefined" :reveal-version="revealVersion"
        :git-status="gitStatus" :git-loading="gitLoading" :git-error="gitError" :git-offline="gitOffline" @refresh-git="refreshGit" @open="openFile({ ...$event, source: { folderId } })">
        <template #actions>
          <HoverInfo text="Collapse files" v-slot="{ triggerProps }"><button v-bind="triggerProps" class="workbench-button" :aria-label="t('Collapse files')" @click="collapseExplorer"><span class="i-lucide-panel-left-close" aria-hidden="true" /></button></HoverInfo>
        </template>
      </FileTree>
      <button v-if="sessionId" class="file-space-root" :aria-expanded="fileSpace === 'session'" @click="fileSpace = fileSpace === 'session' ? undefined : 'session'"><span class="i-lucide-folder" aria-hidden="true" />{{ t('Session files') }}</button>
      <FileTree v-if="sessionId && fileSpace === 'session'" :api-base="apiBase" :session-id="sessionId" session-workspace tree-only :active="active && expanded && !knowledgeSelected"
        :remote="false" :selected-path="selectedSource?.sessionWorkspace ? selectedFilePath : undefined" :reveal-version="revealVersion"
        :git-status="gitStatus" :git-loading="gitLoading" :git-error="gitError" :git-offline="gitOffline" @refresh-git="refreshGit" @open="openFile({ ...$event, source: { sessionWorkspace: true } })">
        <template #actions><button class="workbench-button" :aria-label="t('Collapse files')" @click="collapseExplorer"><span class="i-lucide-panel-left-close" aria-hidden="true" /></button></template>
      </FileTree>
      </div>
      <div v-if="tabs.knowledge && knowledgeEnabled" :id="`${id}-knowledge-sidebar`" v-show="knowledgeSelected" class="knowledge-explorer" />
      <SidebarResizer v-if="expanded && wide && active" class="files-resizer" :model-value="explorerWidth" :bounds="resizeBounds"
        :label="knowledgeSelected ? t('Resize Knowledge navigation') : t('Resize files')" :controls="`${id}-explorer`" @update:model-value="preferredWidth = $event" />
    </aside>
        <div class="workbench-view-content" :style="{ '--composer-height': `${composerHeight ?? 0}px` }" :class="{ 'draft-view': draft }">
        <div :id="panelId('')" class="conversation-document" role="tabpanel" :aria-labelledby="tabId('')">
          <slot :active="shown('')" />
        </div>
        <slot name="composer" />
        </div></div></EditorViewHost>
        <EditorViewHost v-for="key in knowledgeKeys" :key="key" :descriptor="descriptor(key, key === KNOWLEDGE_TAB_KEY ? t('Knowledge') : knowledgeLabel(knowledgeEntryId(key)!), 'i-lucide-book-open')" :selected="tabs.selected === key" :active="active">
          <div class="knowledge-document" role="tabpanel" :id="panelId(key)" :aria-labelledby="tabId(key)">
            <AgentsTab v-if="agentDefinitionName(knowledgeEntryId(key) ?? '')" :api-base="apiBase" :agent-name="agentDefinitionName(knowledgeEntryId(key) ?? '')" :active="!!shown(key)" />
            <BotKnowledgeDocument v-else-if="botDocumentTarget(knowledgeEntryId(key) ?? '')" :api-base="apiBase" :project-id="projectId ?? ''" :active="!!shown(key)"
              v-bind="botDocumentTarget(knowledgeEntryId(key) ?? '')!" />
            <KnowledgeView v-else :api-base="apiBase" :project-id="projectId ?? ''" :entry-id="knowledgeEntryId(key) ?? ''" :active="shown(key)" :shared-explorer="!!groups"
              @select="selectKnowledgeEntry" @home="openKnowledgeHome" @catalog="updateKnowledgeLabels" />
          </div>
        </EditorViewHost>
        <EditorViewHost v-if="!projectDocuments && tabs.projectTabs?.includes('settings')" :descriptor="descriptor(projectTabKey('settings'), projectTabLabel('settings'), projectTabIcon('settings'))" :selected="tabs.selected === projectTabKey('settings')" :active="active">
        <div
          :id="panelId(projectTabKey('settings'))" class="project-document" role="tabpanel" :aria-labelledby="tabId(projectTabKey('settings'))">
          <ProjectSettings :api-base="apiBase" :host-api-base="installation.apiBase" :project-id="projectId ?? ''" />
        </div></EditorViewHost>

        <EditorViewHost v-if="!projectDocuments && tabs.projectTabs?.includes('workflows')" :descriptor="descriptor(projectTabKey('workflows'), projectTabLabel('workflows'), projectTabIcon('workflows'))" :selected="tabs.selected === projectTabKey('workflows')" :active="active">
        <div
          :id="panelId(projectTabKey('workflows'))" class="project-document" role="tabpanel" :aria-labelledby="tabId(projectTabKey('workflows'))">
          <WorkflowManager :api-base="apiBase" :project-id="projectId ?? ''" :active="shown(projectTabKey('workflows'))" />
        </div></EditorViewHost>

        <EditorViewHost v-for="file in tabs.files" :key="`${contextKey}:${fileTabKey(file)}`" :descriptor="descriptor(fileTabKey(file), file.entry.name, fileIcon(file.entry.name))" :initial-side="initialFileSide(file)" :selected="tabs.selected === fileTabKey(file)" :active="active">
        <div :id="panelId(fileTabKey(file))" class="file-document" role="tabpanel" :aria-labelledby="tabId(fileTabKey(file))">
          <FileDiffPreview v-if="(sessionId || folderId) && file.view === 'diff'" :api-base="apiBase" :session-id="file.source?.sessionId ?? sessionId" :folder-id="file.source ? file.source.folderId : folderId" :session-workspace="file.source?.sessionWorkspace"
            :path="file.path" :active="shown(fileTabKey(file))" :selection-active="focused(fileTabKey(file))"
            :can-quote="canQuote" :revision="diffGitRevision" @quote="emit('quote', $event)" @open-source="openFile({ path: file.path, entry: file.entry, source: file.source })" />
          <FilePreviewModal v-else-if="sessionId || folderId" :ref="value => setFilePreview(fileTabKey(file), value)" inline :api-base="apiBase" :session-id="file.source?.sessionId ?? sessionId" :folder-id="file.source ? file.source.folderId : folderId" :session-workspace="file.source?.sessionWorkspace"
            :attachment-url="file.attachmentPath ? buildMediaUrl(apiBase, file.source?.sessionId ?? sessionId, file.attachmentPath) ?? undefined : undefined"
            :remote="file.attachmentPath || file.source?.sessionWorkspace ? false : (file.source?.remote ?? remote)"
            :context-key="contextKey" @image-context="emit('image-context', $event)" @image-busy="emit('image-busy', $event)"
            :active="shown(fileTabKey(file))" :selection-active="focused(fileTabKey(file))" :can-quote="canQuote"
            :entry="file.entry" :dir="file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : ''"
            @quote="quoteFile(file, $event)" @close="closeFile(fileTabKey(file))" />
        </div></EditorViewHost>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import SessionActivity from '../SessionActivity.vue'
import { t } from '../../i18n.ts'
import EditorViewHost from '../EditorViewHost.vue'
import { APP_EDITOR_SCOPE, EditorGroupsKey, EditorOwnerKey, type EditorDescriptor } from '../../editor-groups.ts'
import { shallowReactive, computed, nextTick, onMounted, onUnmounted, ref, useId, watch, inject } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import FileTree from './FileTree.vue'
import FilePreviewModal from './FilePreviewModal.vue'
import FileDiffPreview from './FileDiffPreview.vue'
import { isPermanentDocumentTab } from '../../file-workbench.ts'
import { fileIcon } from '../../file-icons.ts'
import { buildMediaUrl } from '../../media-url.ts'
import HoverInfo from '../HoverInfo.vue'
import OverlayTransition from '../OverlayTransition.vue'
import KnowledgeView from '../KnowledgeView.vue'
import AgentsTab from '../AgentsTab.vue'
import BotKnowledgeDocument from '../BotKnowledgeDocument.vue'
import { agentDefinitionName, botDocumentTarget } from '../../knowledge-definitions.ts'
import { ProjectDocumentsKey } from '../../project-documents.ts'
import WorkflowManager from '../WorkflowManager.vue'
import ProjectSettings from '../ProjectSettings.vue'
import MobileSheet from '../MobileSheet.vue'
import { useMobileHeader } from '../../composables/useMobileChrome.ts'
import { useWorkdirGit } from '../../composables/useWorkdirGit.ts'
import SidebarResizer from '../SidebarResizer.vue'
import type { ImageContextBusy, ImageContextUpdate } from '../../image-context.ts'
import { clampSidebarWidth, sidebarWidthBounds } from '../../sidebar-resize.ts'
import { canCloseAllDocuments, canHandleDocumentShortcut, closeAllFileTabs, closeOtherFileTabs, closeFileTab, cycleDocumentTab, documentTabDirection, documentTabKeys, documentTabScrollLeft, fileTabKey, isCloseAllDocumentsKey, isCloseDocumentKey, isToggleExplorerKey, knowledgeHistoryDirection, KNOWLEDGE_TAB_KEY, nextDocumentTab, openFileTab, openKnowledgeTab, knowledgeEntryTabKey, knowledgeEntryId, projectTabKey, projectTabFromKey, projectTabLabel, projectTabIcon, openProjectTab, selectedFileToClose, type DocumentTabDirection, type FileTabs, type KnowledgeTabRequest, type OpenFile, type ProjectTab } from '../../file-workbench.ts'
import { isFileHistory, type KnowledgeEntry } from '../../knowledge.ts'
import { useInstallationContext } from '../../composables/useInstallationContext.ts'

const props = withDefaults(defineProps<{ apiBase: string; sessionId: string; routeSessionId?: string; primarySelectedOwner?: boolean; composerHeight?: number; conversationTitle?: string; primaryLabel?: string; primaryIcon?: string; primaryActivity?: import('../../session-activity.ts').ConversationActivity; inspection?: boolean; initialExplorerOpen?: boolean; projectNavigationEnabled?: boolean; folderId?: string; touchedFolderIds?: readonly string[]; contextKey: string; active: boolean; keyboardActive?: boolean; explorerEnabled?: boolean; draft?: boolean; canQuote?: boolean; remote?: boolean; projectId?: string; knowledgeEnabled?: boolean; knowledgeRequest?: KnowledgeTabRequest; editableConversation?: boolean }>(), { primaryIcon: 'i-lucide-messages-square', primarySelectedOwner: true, initialExplorerOpen: undefined, projectNavigationEnabled: true, keyboardActive: true, explorerEnabled: true, draft: false, canQuote: false, remote: false, knowledgeEnabled: false })
const groups = inject(EditorGroupsKey, undefined)
const owner = inject(EditorOwnerKey, '')
const router = useRouter()
const route = useRoute()
const installation = useInstallationContext()
const emit = defineEmits<{ 'conversation-visible': [visible: boolean]; 'conversation-closed': []; 'knowledge-navigation': [active: boolean, entryId?: string]; 'project-navigation': [tab?: ProjectTab, documentKey?: string]; quote: [text: string]; 'image-context': [update: ImageContextUpdate]; 'image-busy': [update: ImageContextBusy] }>()
const id = `documents-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
const root = ref<HTMLElement>()
const viewRoot = ref<HTMLElement>()
// Only the focused resource owns phone chrome; background conversations stay mounted.
const mobileHeader = useMobileHeader(() => props.active && (!groups || groups.active(props.projectId ?? '')?.owner === (owner || id)))
const mobileLayout = computed(() => !!mobileHeader.chrome?.enabled.value)
const mobileTitleButton = ref<HTMLButtonElement>()
const mobileActionsButton = ref<HTMLButtonElement>()
const viewsOpen = ref(false)
const actionsOpen = ref(false)
const documentTabs = ref<HTMLElement>()
const explorerButton = ref<HTMLButtonElement>()
const width = ref(0)
const preferredWidth = ref(220)
const resizeBounds = computed(() => sidebarWidthBounds(width.value, 180, 360))
const explorerWidth = computed(() => clampSidebarWidth(preferredWidth.value, resizeBounds.value))
const wide = computed(() => width.value >= 760)
const preference = ref<boolean | undefined>(props.initialExplorerOpen)
const remoteExpanded = ref(props.initialExplorerOpen ?? false)
const fileSpace = ref<'project' | 'session' | undefined>(props.folderId ? 'project' : 'session')
const explorerAvailable = computed(() => props.explorerEnabled && !!(props.sessionId || props.folderId))
const knowledgeSelected = computed(() => props.knowledgeEnabled && (tabs.value.selected === KNOWLEDGE_TAB_KEY || !!knowledgeEntryId(tabs.value.selected)))
const explorerOpen = computed(() => props.remote ? remoteExpanded.value : (preference.value ?? false))
const expanded = computed(() => !groups && explorerOpen.value && (knowledgeSelected.value ? wide.value : explorerAvailable.value))
const documents = inject(ProjectDocumentsKey, undefined)
const projectDocuments = computed(() => props.projectNavigationEnabled && props.projectId ? documents?.get(props.projectId) : undefined)
const localTabs = ref<FileTabs>({ files: [], selected: '' })
const tabs = computed<FileTabs>({
  get: () => projectDocuments.value ? { ...localTabs.value, projectTabs: projectDocuments.value.tabs } : localTabs.value,
  set(value) {
    if (projectDocuments.value) projectDocuments.value.tabs = value.projectTabs ?? []
    localTabs.value = value
  },
})
// An automation route without a session ID belongs to the pending editor, not a draft.
// Only the authoritative selected owner may claim an empty-session draft route.
const primarySelected = computed(() => {
  const expectedSessionId = props.routeSessionId ?? props.sessionId
  const pendingAutomation = !expectedSessionId && typeof route?.query.automation === 'string' && !!route.query.automation.trim()
  return tabs.value.selected === '' && (!groups || (props.primarySelectedOwner && route.name === 'chat' && !route.query.panel
    && !pendingAutomation && (route.params.sessionId || '') === expectedSessionId))
})
function editorId(key: string) {
  if (key === KNOWLEDGE_TAB_KEY || knowledgeEntryId(key)) return JSON.stringify([props.projectId, 'knowledge', key])
  const file = tabs.value.files.find(file => fileTabKey(file) === key)
  if (file) {
    const source = file.source?.sessionWorkspace ? ['session', file.source.sessionId ?? props.sessionId ?? props.contextKey] : ['folder', file.source?.folderId ?? props.folderId ?? props.sessionId]
    // A Canvas has a live document and a quote destination. Two conversations
    // about one folder file must not share a frame or write to each other's draft.
    if (isHtml(file)) return JSON.stringify([props.projectId, 'canvas', props.sessionId || props.contextKey, source, key])
    return JSON.stringify([props.projectId, 'file', source, key])
  }
  return `${owner || id}:${key}`
}
const otherEditors = computed(() => {
  if (!groups) return []
  const state = groups.state(props.projectId ?? '')
  const app = groups.state(APP_EDITOR_SCOPE)
  return [...state.left, ...state.right, ...app.left, ...app.right].flatMap(editorKey => {
    const entry = groups.descriptors.get(editorKey)
    return entry && entry.owner !== (owner || id) ? [entry] : []
  })
})
const filePreviews = shallowReactive(new Map<string, InstanceType<typeof FilePreviewModal>>())
function setFilePreview(key: string, value: unknown) {
  if (value) filePreviews.set(key, value as InstanceType<typeof FilePreviewModal>)
  else filePreviews.delete(key)
}
function confirmFileClose(key: string) { return filePreviews.get(key)?.confirmSourceClose() ?? true }
function confirmFileCloses(except?: string) {
  return tabs.value.files.every(file => fileTabKey(file) === except || confirmFileClose(fileTabKey(file)))
}
function closeAllTabs() {
  if (!confirmFileCloses()) return false
  tabs.value = closeAllFileTabs(tabs.value)
  return true
}
const descriptorCache = new Map<string, EditorDescriptor>()
function sameStringList(a?: readonly string[], b?: readonly string[]) {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  return a.every((item, index) => item === b[index])
}
function descriptor(key: string, label: string, icon: string): EditorDescriptor {
  const previous = descriptorCache.get(key)
  if (previous && previous.id === editorId(key) && previous.label === label && previous.icon === icon && previous.activity === (key === '' ? props.primaryActivity : undefined) && previous.conversation?.sessionId === (key === '' ? props.sessionId : undefined) && previous.conversation?.editable === (key === '' ? !!props.editableConversation : undefined) && previous.conversation?.folderId === (key === '' ? props.folderId : undefined) && sameStringList(previous.conversation?.touchedFolderIds, key === '' ? props.touchedFolderIds : undefined)) return previous
  const value: EditorDescriptor = { id: editorId(key), projectId: props.projectId ?? '', owner: owner || id, label, icon,
    ...(key === '' && props.primaryActivity ? { activity: props.primaryActivity } : {}),
    ...(key === KNOWLEDGE_TAB_KEY || knowledgeEntryId(key) ? { explorer: { kind: 'knowledge' as const, entryId: knowledgeEntryId(key), select: selectKnowledgeEntry } } : {}),
    get closable() { return !filePreviews.get(key)?.sourceCloseBlocked && (key === '' || !isPermanentDocumentTab(key)) },
    select: () => { if (tabs.value.selected !== key) tabs.value = { ...tabs.value, selected: key } },
    close: () => {
      if (!groups) { closeFile(key, false); return }
      if (key === '') {
        emit('conversation-closed')
        return
      }
      // The group chooses its survivor. The source owner's fallback order may
      // belong to a different split; publishing it would steal focus on close.
      const selected = tabs.value.selected
      const remaining = closeFileTab(tabs.value, key)
      tabs.value = { ...remaining, ...(key === KNOWLEDGE_TAB_KEY ? { knowledgeEntries: tabs.value.knowledgeEntries } : {}), selected }
    },
    commands: { toggleExplorer: () => { if (groups || explorerAvailable.value) toggleExplorer() } },
    ...(key === '' ? { conversation: { sessionId: props.sessionId, editable: !!props.editableConversation, folderId: props.folderId, touchedFolderIds: props.touchedFolderIds } } : {}),
  }
  descriptorCache.set(key, value)
  return value
}
const shown = (key: string) => props.active && (groups ? groups.visible(editorId(key)) : tabs.value.selected === key)
const focused = (key: string) => props.keyboardActive && (groups ? groups.focused(editorId(key)) : tabs.value.selected === key)
const knowledgeKeys = computed(() => props.knowledgeEnabled ? [...(tabs.value.knowledge ? [KNOWLEDGE_TAB_KEY] : []), ...(tabs.value.knowledgeEntries ?? []).map(knowledgeEntryTabKey)] : [])
const knowledgeLabels = ref<Record<string, string>>({})
const knowledgeLabel = (entryId: string) => isFileHistory(entryId) ? t('Not a knowledge document.') : knowledgeLabels.value[entryId] ?? agentDefinitionName(entryId) ?? botDocumentTarget(entryId)?.path.split('/').at(-1) ?? entryId.split('/').at(-1) ?? entryId
function updateKnowledgeLabels(entries: KnowledgeEntry[]) {
  knowledgeLabels.value = Object.fromEntries(entries.map(entry => [entry.id, entry.title]))
}
const selectedSource = computed(() => tabs.value.files.find(file => fileTabKey(file) === tabs.value.selected)?.source)
const selectedFilePath = computed(() => tabs.value.files.find(file => fileTabKey(file) === tabs.value.selected)?.path)
const revealVersion = ref(0)
const selectedTitle = computed(() => tabs.value.selected === KNOWLEDGE_TAB_KEY ? t('Knowledge')
  : projectTabFromKey(tabs.value.selected) ? projectTabLabel(projectTabFromKey(tabs.value.selected)!)
  : knowledgeEntryId(tabs.value.selected) ? knowledgeLabel(knowledgeEntryId(tabs.value.selected)!)
  : tabs.value.files.find(file => fileTabKey(file) === tabs.value.selected)?.entry.name
    ?? props.primaryLabel ?? props.conversationTitle ?? t('Conversation'))
function closeMobileActions() { actionsOpen.value = false }
function chooseMobileView(key: string) { selectTab(key); viewsOpen.value = false }
function chooseMobileKnowledge() {
  tabs.value = openKnowledgeTab(tabs.value)
  viewsOpen.value = false
}
async function showMobileFiles() {
  actionsOpen.value = false
  if (groups) groups.setExplorerOpen(props.projectId ?? '', true)
  else if (props.remote) remoteExpanded.value = true
  else preference.value = true
  await nextTick()
  ;(groups ? viewRoot.value : root.value)?.querySelector<HTMLElement>('.workbench-explorer button')?.focus()
}
watch(() => [mobileHeader.visible.value, props.contextKey], () => {
  viewsOpen.value = false
  actionsOpen.value = false
})
const gitActive = computed(() => explorerAvailable.value && props.active && !knowledgeSelected.value && expanded.value && !!(fileSpace.value === 'project' ? props.folderId : fileSpace.value === 'session' && props.sessionId))
const { status: gitStatus, loading: gitLoading, error: gitError, offline: gitOffline, revision: gitRevision, refresh: refreshGit } = useWorkdirGit(
  () => ({ apiBase: props.apiBase, sessionId: props.sessionId, folderId: fileSpace.value === 'project' ? props.folderId : undefined, sessionWorkspace: fileSpace.value === 'session' }), gitActive)
const diffActive = computed(() => props.active && tabs.value.files.some(file => file.view === 'diff' && fileTabKey(file) === tabs.value.selected))
const { revision: diffGitRevision } = useWorkdirGit(() => ({ apiBase: props.apiBase, sessionId: selectedSource.value?.sessionId ?? props.sessionId, folderId: selectedSource.value ? selectedSource.value.folderId : props.folderId, sessionWorkspace: selectedSource.value?.sessionWorkspace }), diffActive)
watch(() => [props.contextKey, props.folderId], () => { fileSpace.value = props.folderId ? 'project' : props.sessionId ? 'session' : undefined })
const cachedTabs = new Map<string, FileTabs>()
const tabMenu = ref<{ key: string }>()
const menuElement = ref<HTMLElement>()
const menuPosition = ref({ left: '0px', top: '0px' })
let observer: ResizeObserver | undefined
let composing = false
const tabId = (path: string) => `${id}-tab-${encodeURIComponent(path)}`
const panelId = (path: string) => `${id}-panel-${encodeURIComponent(path)}`
function reopen(key: string) { void nextTick(() => { const descriptor = groups?.descriptors.get(editorId(key)); if (descriptor) groups?.open(descriptor, descriptor.explorer ? groups.state(descriptor.projectId).active : undefined) }) }
function selectTab(path: string) {
  if (groups?.side(editorId(path))) groups.activate(editorId(path))
  if (tabs.value.selected === path) return
  tabs.value = { ...tabs.value, selected: path }
}
defineExpose({
  showConversation: () => selectTab(''),
  openLinkedFile,
})
function isHtml(file: OpenFile) { return !file.view && !file.entry.archive && /^\.html?$/i.test(file.entry.ext) }
function initialFileSide(file: OpenFile) {
  if (!groups || !isHtml(file)) return 'left'
  const conversation = groups.side(editorId('')) ?? 'left'
  const other = conversation === 'left' ? 'right' : 'left'
  const split = groups.state(props.projectId ?? '')[other].length > 0
  return !mobileLayout.value && (split || width.value >= 900) ? other : conversation
}
async function quoteFile(file: OpenFile, text: string) {
  if (isHtml(file) && !shown('')) {
    selectTab('')
    await nextTick()
  }
  emit('quote', text)
}
function openLinkedFile(file: OpenFile) {
  openFile(file.source ? file : { ...file, source: props.folderId ? { folderId: props.folderId } : { sessionWorkspace: true } })
  // Do not pull the explorer open over the conversation or the rendered page.
  if (isHtml(file)) return
  fileSpace.value = file.source?.sessionWorkspace ? 'session' : props.folderId ? 'project' : 'session'
  revealVersion.value++
  if (wide.value && explorerAvailable.value) {
    if (props.remote) remoteExpanded.value = true
    else preference.value = true
  }
}
function openKnowledgeHome() {
  tabs.value = openKnowledgeTab(tabs.value)
  reopen(KNOWLEDGE_TAB_KEY)
}
function selectKnowledgeEntry(entryId: string) {
  tabs.value = openKnowledgeTab(tabs.value, entryId)
  reopen(knowledgeEntryTabKey(entryId))
}
function openFile(file: OpenFile) {
  tabs.value = openFileTab(tabs.value, file)
  reopen(fileTabKey(file))
  if (!wide.value) { preference.value = false; remoteExpanded.value = false }
  void nextTick(() => {
    const tab = document.getElementById(tabId(fileTabKey(file)))
    ;(mobileLayout.value ? mobileTitleButton.value : tab)?.focus({ preventScroll: true })
    tab?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  })
}
function closeFile(path: string, focusSelected = true) {
  if (!confirmFileClose(path)) return
  tabs.value = closeFileTab(tabs.value, path)
  if (focusSelected) void nextTick(() => (mobileLayout.value ? mobileTitleButton.value : document.getElementById(tabId(tabs.value.selected)))?.focus({ preventScroll: true }))
}
function dismissTabMenu(restoreFocus = false) {
  const key = tabMenu.value?.key
  tabMenu.value = undefined
  if (restoreFocus && key !== undefined) document.getElementById(tabId(key))?.focus({ preventScroll: true })
}
async function openTabMenu(event: MouseEvent | KeyboardEvent, key: string) {
  if (!props.active || !props.keyboardActive || isPermanentDocumentTab(key) || !documentTabKeys(tabs.value).includes(key)) return
  const anchor = document.getElementById(tabId(key))?.getBoundingClientRect()
  if (!anchor) return
  const x = event instanceof MouseEvent && event.button === 2 ? event.clientX : anchor.left
  const y = event instanceof MouseEvent && event.button === 2 ? event.clientY : anchor.bottom
  tabMenu.value = { key }
  const menu = tabMenu.value
  menuPosition.value = { left: `${x}px`, top: `${y}px` }
  await nextTick()
  if (tabMenu.value !== menu || !menuElement.value) return
  const bounds = menuElement.value.getBoundingClientRect()
  menuPosition.value = {
    left: `${Math.max(8, Math.min(x, window.innerWidth - bounds.width - 8))}px`,
    top: `${Math.max(8, Math.min(y, window.innerHeight - bounds.height - 8))}px`,
  }
  menuElement.value.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
}
function runTabAction(action: 'close' | 'others' | 'all') {
  const key = tabMenu.value?.key
  if (key === undefined) return
  dismissTabMenu()
  if (action === 'close') return closeFile(key)
  if (action === 'all' ? !closeAllTabs() : !confirmFileCloses(key)) return
  if (action === 'others') tabs.value = closeOtherFileTabs(tabs.value, key)
  void nextTick(() => document.getElementById(tabId(tabs.value.selected))?.focus({ preventScroll: true }))
}
function menuKey(event: KeyboardEvent) {
  if (event.key === 'Escape' || event.key === 'Tab') {
    event.preventDefault()
    event.stopPropagation()
    dismissTabMenu(true)
    return
  }
  const buttons = Array.from(menuElement.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])
  const index = buttons.findIndex(button => button === document.activeElement)
  const next = nextDocumentTab(buttons.map((_, i) => String(i)), String(index),
    event.key === 'ArrowDown' ? 'ArrowRight' : event.key === 'ArrowUp' ? 'ArrowLeft' : event.key)
  if (next === undefined) return
  event.preventDefault()
  buttons[Number(next)]?.focus()
}
function dismissMenuOnWindowChange() { dismissTabMenu() }
function preventMiddleScroll(event: MouseEvent) {
  if (event.button === 1) event.preventDefault()
}
function middleClickTab(event: MouseEvent, path: string) {
  if (event.button !== 1) return
  event.preventDefault()
  if (!isPermanentDocumentTab(path)) closeFile(path, tabs.value.selected === path)
}
function scrollTabs(event: WheelEvent) {
  const strip = documentTabs.value
  if (!strip) return
  const next = documentTabScrollLeft(event, strip)
  if (next === undefined) return
  event.preventDefault()
  strip.scrollLeft = next
}
function tabKey(event: KeyboardEvent, path: string) {
  if (!isPermanentDocumentTab(path) && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
    event.preventDefault()
    void openTabMenu(event, path)
    return
  }
  if (event.key === 'Delete' && !isPermanentDocumentTab(path)) { event.preventDefault(); closeFile(path); return }
  const next = nextDocumentTab(documentTabKeys(tabs.value), path, event.key)
  if (next === undefined) return
  event.preventDefault()
  selectTab(next)
  void nextTick(() => {
    const tab = document.getElementById(tabId(next))
    tab?.focus({ preventScroll: true })
    tab?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  })
}
function shortcutContext() {
  const overlayOpen = !!document.querySelector('[data-fly-mode="true"]')
    || Array.from(document.querySelectorAll<HTMLElement>(
      '[role="dialog"], [role="menu"], dialog[open], [popover]:popover-open, .folder-dialog-backdrop, .folder-menu-backdrop, .composer-popover-backdrop',
    )).some(element => element.getClientRects().length > 0
      && (!element.classList.contains('hover-info-popup') || element.contains(document.activeElement)))
  return {
    active: props.active,
    keyboardActive: props.keyboardActive,
    visible: !!root.value?.getClientRects().length,
    explorerEnabled: props.explorerEnabled || !!tabs.value.knowledge,
    overlayOpen,
    composing,
  }
}
function closeCurrentFile(): boolean {
  const key = selectedFileToClose(tabs.value, shortcutContext())
  if (key === undefined) return false
  closeFile(key)
  return true
}
function closeAllDocuments(): boolean {
  if (!canCloseAllDocuments(tabs.value, shortcutContext())) return false
  if (!closeAllTabs()) return true
  void nextTick(() => document.getElementById(tabId(tabs.value.selected))?.focus({ preventScroll: true }))
  return true
}
function cycleTab(direction: DocumentTabDirection): boolean {
  const next = cycleDocumentTab(tabs.value, direction, shortcutContext())
  if (next === undefined) return false
  selectTab(next)
  void nextTick(() => {
    const tab = document.getElementById(tabId(next))
    tab?.focus({ preventScroll: true })
    tab?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  })
  return true
}
function toggleExplorerShortcut(): boolean {
  if (!(explorerAvailable.value || knowledgeSelected.value) || !canHandleDocumentShortcut(shortcutContext())) return false
  if (expanded.value && root.value?.querySelector('.workbench-explorer')?.contains(document.activeElement)) collapseExplorer()
  else toggleExplorer()
  return true
}
function documentKey(event: KeyboardEvent) {
  if (groups) return
  const historyDirection = knowledgeHistoryDirection(event)
  if (historyDirection !== undefined && knowledgeSelected.value && canHandleDocumentShortcut(shortcutContext())) {
    event.preventDefault()
    router.go(historyDirection)
    return
  }
  if (isToggleExplorerKey(event) && toggleExplorerShortcut()) {
    event.preventDefault()
    event.stopPropagation()
    return
  }
  if (isCloseAllDocumentsKey(event) && closeAllDocuments()) {
    event.preventDefault()
    event.stopPropagation()
    return
  }
  if (isCloseDocumentKey(event) && closeCurrentFile()) {
    event.preventDefault()
    event.stopPropagation()
    return
  }
  const direction = documentTabDirection(event)
  if (direction === undefined || !cycleTab(direction)) return
  event.preventDefault()
  event.stopPropagation()
}
function nativeDocumentKey(event: Event) {
  if (groups) return
  const direction: unknown = (event as CustomEvent).detail
  if (direction === 'close') closeCurrentFile()
  else if (direction === 'close-all') closeAllDocuments()
  else if (direction === 'toggle-explorer') toggleExplorerShortcut()
  else if (direction === -1 || direction === 1) cycleTab(direction)
}
function compositionStart() { composing = true }
function compositionEnd() { composing = false }
function collapseExplorer() {
  if (props.remote) remoteExpanded.value = false
  else preference.value = false
  ;(mobileLayout.value ? mobileActionsButton.value : explorerButton.value)?.focus({ preventScroll: true })
}
function toggleExplorer() {
  if (groups) { groups.toggleExplorer(props.projectId ?? ''); return }
  if (props.remote) remoteExpanded.value = !explorerOpen.value
  else preference.value = !explorerOpen.value
}
watch(viewRoot, (element, previous) => { if (!groups) return; if (previous) observer?.unobserve(previous); if (element) observer?.observe(element); measureWidth() }, { flush: 'post' })
function measureWidth() {
  const element = groups ? viewRoot.value : root.value
  if (element?.getClientRects().length) width.value = element.getBoundingClientRect().width
}
watch(() => props.contextKey, (key, previous) => {
  dismissTabMenu()
  remoteExpanded.value = false
  if (key !== previous) {
    cachedTabs.set(previous, tabs.value)
    tabs.value = { ...(cachedTabs.get(key) ?? { files: [], selected: '' }), projectTabs: tabs.value.projectTabs }
  }
})
watch(() => [props.knowledgeRequest, props.contextKey, props.knowledgeEnabled], () => {
  if (!props.knowledgeEnabled) {
    tabs.value = closeFileTab(tabs.value, KNOWLEDGE_TAB_KEY)
  } else if (props.knowledgeRequest) {
    tabs.value = openKnowledgeTab(tabs.value, props.knowledgeRequest.entryId)
    reopen(props.knowledgeRequest.entryId ? knowledgeEntryTabKey(props.knowledgeRequest.entryId) : KNOWLEDGE_TAB_KEY)
  } else if (knowledgeSelected.value) {
    selectTab('')
  }
}, { immediate: true })
watch(() => [route?.fullPath, props.active] as const, (value, previous) => {
  if (groups || !props.projectNavigationEnabled || !props.active || !props.projectId || route?.params?.projectId !== props.projectId) return
  const tab = route?.name === 'project-workflows' ? 'workflows' : route?.name === 'project-settings' ? 'settings' : undefined
  if (tab && (!previous || value[0] !== previous[0] || tabs.value.projectTabs?.includes(tab))) tabs.value = openProjectTab(tabs.value, tab)
  else if (projectTabFromKey(tabs.value.selected)) selectTab('')
}, { immediate: true })
watch(() => [props.apiBase, props.contextKey], () => { knowledgeLabels.value = {} })
watch(() => props.active && props.keyboardActive, active => { if (!active) dismissTabMenu() })
watch(() => shown(''), value => emit('conversation-visible', value), { immediate: true, flush: 'sync' })
watch(() => [knowledgeSelected.value, knowledgeEntryId(tabs.value.selected)] as const,
  ([active, entryId]) => emit('knowledge-navigation', active, entryId), { immediate: true })
watch(() => [tabs.value.selected, props.active] as const, ([selected]) => {
  if (!groups && props.projectNavigationEnabled && props.active && props.projectId && route?.params?.projectId === props.projectId && !knowledgeSelected.value) {
    emit('project-navigation', projectTabFromKey(selected), selected)
  }
})
onMounted(() => {
  // Check overlays before a target's Tab handler can dismiss them.
  document.addEventListener('keydown', documentKey, true)
  document.addEventListener('compositionstart', compositionStart, true)
  document.addEventListener('compositionend', compositionEnd, true)
  window.addEventListener('blur', compositionEnd)
  window.addEventListener('blur', dismissMenuOnWindowChange)
  window.addEventListener('resize', dismissMenuOnWindowChange)
  window.addEventListener('shadow:cycle-document-tab', nativeDocumentKey)
  measureWidth()
  observer = new ResizeObserver(measureWidth)
  if (root.value && !groups) observer.observe(root.value)
  if (viewRoot.value && groups) observer.observe(viewRoot.value)
})
onUnmounted(() => {
  observer?.disconnect()
  document.removeEventListener('keydown', documentKey, true)
  document.removeEventListener('compositionstart', compositionStart, true)
  document.removeEventListener('compositionend', compositionEnd, true)
  window.removeEventListener('blur', compositionEnd)
  window.removeEventListener('blur', dismissMenuOnWindowChange)
  window.removeEventListener('resize', dismissMenuOnWindowChange)
  window.removeEventListener('shadow:cycle-document-tab', nativeDocumentKey)
})
</script>

<style scoped>
.workbench-view-layout { display: flex; flex: 1; min-height: 0; min-width: 0; }
.workbench-view-content { position: relative; display: flex; flex: 1; flex-direction: column; min-height: 0; min-width: 0; }
.workbench-view-content.draft-view { overflow-y: auto; justify-content: safe center; padding: 40px 0 80px; box-sizing: border-box; }
.draft-view > .conversation-document { flex: 0 0 auto; overflow: visible; }

.file-workbench { display: flex; position: relative; flex: 1; min-width: 0; min-height: 0; overflow: hidden; height: 100%; }
.mobile-document-title { display: flex; align-items: center; gap: 6px; flex: 1; min-width: 0; min-height: 44px; border: 0; padding: 0 4px; background: transparent; color: var(--c-text); font: inherit; font-size: 15px; font-weight: 600; line-height: 1.5; text-align: left; }
.mobile-document-title > span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mobile-document-title > span:last-child { flex-shrink: 0; }
.mobile-document-more { display: grid; place-items: center; flex: 0 0 44px; height: 44px; padding: 0; border: 0; background: transparent; color: var(--c-text); }
.mobile-document-title:focus-visible, .mobile-document-more:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
.mobile-workbench-actions :deep(button) { display: flex; align-items: center; gap: 12px; flex: 1; min-width: 0; min-height: 44px; padding: 10px 12px; border: 0; background: transparent; color: var(--c-text); font: inherit; font-size: 14px; text-align: left; }
.mobile-workbench-actions { display: flex; flex-direction: column; }
.mobile-workbench-actions :deep(button:focus-visible) { outline: 2px solid var(--c-blue); outline-offset: -2px; }
.mobile-workbench .workbench-explorer.drawer, .mobile-workbench .explorer-backdrop { top: 0; }
.file-spaces { display: flex; flex: 1; flex-direction: column; min-width: 0; min-height: 0; }
.file-space-root { display: flex; align-items: center; gap: 8px; min-height: 36px; flex-shrink: 0; border: 0; padding: 6px 12px; background: var(--c-bg-card); color: var(--c-text); text-align: left; font: inherit; font-size: 12px; cursor: pointer; }
.file-space-note { padding: 8px 12px; font-size: 12px; color: var(--c-text-secondary); }
.workbench-explorer { position: relative; display: flex; flex: 0 0 var(--explorer-width, 220px); min-width: 0; min-height: 0; box-sizing: border-box; border-right: 1px solid var(--c-border); background: var(--c-bg-card); }
.knowledge-explorer { flex: 1; min-width: 0; min-height: 0; overflow: hidden; }
.workbench-editor { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; }
.workbench-content { position: relative; display: flex; flex: 1; flex-direction: column; min-width: 0; min-height: 0; overflow: hidden; }
.workbench-content.draft-document { justify-content: safe center; overflow-y: auto; padding: 40px 0 80px; box-sizing: border-box; }
.draft-document > .conversation-document { flex: 0 0 auto; overflow: visible; }
.document-toolbar { display: flex; align-items: stretch; flex: 0 0 var(--document-toolbar-height, 40px); min-width: 0; border-bottom: 1px solid var(--c-border); background: var(--c-bg-card); }
.document-tablist { display: flex; flex: 1; min-width: 0; }
.document-tabs { display: flex; flex: 1; min-width: 0; overflow-x: auto; }
.fixed-tab { flex: 0 1 auto; }
.fixed-tab [role="tab"] { min-height: 40px; }
.fixed-tab [role="tab"] > span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.document-menu-backdrop { position: fixed; inset: 0; z-index: 900; }
.document-menu { position: fixed; display: flex; flex-direction: column; width: 268px; max-width: calc(100vw - 16px); max-height: calc(100vh - 16px); overflow-y: auto; box-sizing: border-box; padding: 5px; border: 1px solid var(--c-border); border-radius: var(--radius-overlay); background: var(--c-bg-card); box-shadow: 0 8px 24px var(--c-shadow); }
.document-menu button { display: flex; align-items: center; justify-content: space-between; gap: 16px; min-height: 36px; padding: 8px 10px; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--c-text); font: inherit; font-size: 13px; text-align: left; cursor: pointer; }
.document-menu button:hover:not(:disabled), .document-menu button:focus-visible { background: var(--c-bg-muted); }
.document-menu button:disabled { color: var(--c-text-secondary); opacity: .5; cursor: default; }
.document-menu-shortcut { color: var(--c-text-secondary); font-size: 12px; white-space: nowrap; }
.document-tab { display: flex; flex-shrink: 0; min-width: 0; max-width: 240px; border-right: 1px solid var(--c-border); color: var(--c-text-secondary); }
.document-tab.selected { background: var(--c-bg); color: var(--c-text); box-shadow: inset 0 2px var(--c-blue); }
.document-tab [role="tab"] { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 0 12px; border: 0; background: transparent; color: inherit; font: inherit; font-size: 13px; cursor: pointer; }
.document-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.document-icon { flex: 0 0 16px; width: 16px; height: 16px; }
.workbench-button, .document-close { display: grid; place-items: center; flex-shrink: 0; width: 28px; height: 32px; align-self: center; padding: 0; border: 0; border-radius: var(--radius-control); background: transparent; color: var(--c-text-secondary); cursor: pointer; }
.explorer-toggle { width: 36px; height: 36px; margin: 2px; }
.workbench-button > span, .document-close > span { display: block; width: 16px; height: 16px; }
.document-close { margin-right: 4px; }
button:hover { background: var(--c-bg-muted); color: var(--c-text); }
button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
.conversation-document, .file-document, .knowledge-document, .project-document { display: flex; flex: 1; flex-direction: column; min-width: 0; min-height: 0; overflow: hidden; }
.project-document { overflow-y: auto; }
.workbench-explorer.drawer { position: absolute; inset: calc(var(--document-toolbar-height, 40px) + 1px + var(--workbench-top-offset, 0px)) auto 0 0; width: min(260px, calc(100% - 32px)); z-index: 9; box-shadow: 8px 0 24px var(--c-shadow-soft); }
.explorer-backdrop { position: absolute; inset: calc(var(--document-toolbar-height, 40px) + 1px + var(--workbench-top-offset, 0px)) 0 0; border: 0; padding: 0; z-index: 8; background: rgb(0 0 0 / 20%); }
@media (max-width: 700px) {
  .document-menu button { min-height: 44px; }
  .workbench-content.draft-document { padding: 58px 0 28px; }
}
@media (pointer: coarse) {
  .file-workbench { --document-toolbar-height: 44px; }
  .fixed-tab [role="tab"] { min-height: 44px; }
}
</style>
