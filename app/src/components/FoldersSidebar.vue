<template>
  <aside :id="grouped ? domId('sessions-sidebar') : 'sessions-sidebar'" ref="sidebar" class="folders-sidebar sessions-sidebar" :class="{ 'is-rail': isRail, 'is-grouped': grouped }" :aria-label="projectName || t('Folders')" :style="{ '--folders-width': `${isRail ? 64 : sidebarWidth}px` }">
    <SidebarResizer v-if="!grouped && desktop && resizeActive && !isRail" class="folders-resizer" :model-value="sidebarWidth" :bounds="resizeBounds"
      :label="t('Resize folders')" controls="sessions-sidebar" @update:model-value="preferredWidth = $event" />
    <header class="folders-header">
      <button v-if="grouped" type="button" class="project-toggle"
        :aria-label="t('{value1} project {projectName}', { value1: groupExpanded ? t('Collapse') : t('Expand'), projectName: projectName }) + (projectUnread ? ` · ${t('Unread replies: {count}', { count: projectUnread })}` : '')"
        :aria-expanded="groupExpanded" :aria-controls="domId('folders-navigation')" @click="groupExpanded = !groupExpanded">
        <span class="w-4 h-4 shrink-0" :class="loading ? 'i-lucide-loader-circle folder-loading-icon' : ['i-lucide-chevron-right', { 'org-expanded': groupExpanded }]" aria-hidden="true" />
        <span class="project-toggle-name">{{ projectName }}</span>
        <span v-if="projectUnread" class="reply-count" aria-hidden="true">{{ projectUnread }}</span>
      </button>
      <h2 v-else-if="!isRail"><span class="folders-heading-icon w-4 h-4" :class="loading ? 'i-lucide-loader-circle folder-loading-icon' : 'i-lucide-folder'" aria-hidden="true" />{{ t('Folders') }}</h2>
      <div class="folders-header-actions">
        <slot name="project-actions" />
        <HoverInfo v-if="!grouped && desktop" :text="isRail ? t('Expand folders') : t('Collapse folders')"><template #default="{ triggerProps }">
          <button class="folder-action-button folders-rail-toggle" v-bind="triggerProps" :aria-label="isRail ? t('Expand folders') : t('Collapse folders')" :aria-expanded="!isRail" aria-controls="folders-navigation" @click="railCollapsed = !railCollapsed">
            <span :class="isRail && loading ? 'i-lucide-loader-circle folder-loading-icon' : isRail ? 'i-lucide-panel-left-open' : 'i-lucide-panel-left-close'" class="w-4 h-4" aria-hidden="true" />
          </button>
        </template></HoverInfo>
        <HoverInfo :text="projectName ? t('New work in {projectName}', { projectName: projectName }) : t('Add folder')"><template #default="{ triggerProps }">
          <button ref="menuButton" class="folder-action-button" v-bind="triggerProps" :aria-label="projectName ? t('New work in {projectName}', { projectName: projectName }) : t('Add folder')" aria-haspopup="menu" :aria-expanded="menuOpen" :aria-controls="domId('folder-actions')" @click="toggleMenu" @keydown.down.prevent="openMenu"><span class="i-lucide-plus w-4 h-4" aria-hidden="true" /></button>
        </template></HoverInfo>
      </div>
    </header>
    <span class="rail-visually-hidden" role="status">{{ loading ? t('Loading folders…') : '' }}</span>
    <div class="project-disclosure" :inert="grouped && !groupExpanded">
    <div :id="domId('folders-navigation')" class="folders-scroll" :aria-busy="loading || sessionsLoading">
      <div v-if="error && !isRail" class="sidebar-error" role="alert">
        <p>{{ error }}</p>
        <button class="text-action" @click="loadFolders">{{ t('Retry folders') }}</button>
      </div>
      <HoverInfo v-if="error && isRail" :text="error"><template #default="{ triggerProps }"><button class="rail-status-button" v-bind="triggerProps" :aria-label="t('Folders unavailable. Retry folders')" @click="loadFolders"><span class="i-lucide-circle-alert w-4 h-4" aria-hidden="true" /></button></template></HoverInfo>
      <section class="legacy-chats">
        <NewConversationRow v-if="!grouped" :project-name="projectName" :icon-only="isRail" shortcut @select="startScratchDraft" />
        <p v-if="sessionsLoading" class="sidebar-note" :class="{ 'rail-note': isRail, 'rail-visually-hidden': sessions.length > 0 }" role="status"><span v-if="isRail" class="i-lucide-loader-circle w-4 h-4" aria-hidden="true" /><span :class="{ 'rail-visually-hidden': isRail }">{{ t('Loading conversations…') }}</span></p>
        <div v-if="sessionsError && !isRail" class="sidebar-error" role="alert"><p>{{ sessionsError }}</p><button class="text-action" @click="$emit('reload')">{{ t('Retry conversations') }}</button></div>
        <HoverInfo v-if="sessionsError && isRail" :text="sessionsError"><template #default="{ triggerProps }"><button class="rail-status-button" v-bind="triggerProps" :aria-label="t('Conversations unavailable. Retry conversations')" @click="$emit('reload')"><span class="i-lucide-circle-alert w-4 h-4" aria-hidden="true" /></button></template></HoverInfo>
        <FolderSessionList :sessions="recentChats" :pin-project="grouped ? projectId : undefined" :session-metadata="sessionMetadata" :depth="0" :rail="isRail" :active-session-id="activeSessionId" :collapsed="collapsed" :stages="stages" :executions-by-owner="executionsByOwner" @select="selectConversation" @delete="$emit('delete', $event)" @toggle="$emit('toggle', $event)" />
      </section>
      <section v-for="bot in chatGroups.bots" :key="bot.id" class="bot-conversations" :data-bot-id="bot.id">
        <TreeRow :label="bot.label" :title="`${bot.label}\n${bot.connection.label}\n${bot.platform}\n${bot.id}`"
          :expanded="!collapsedBots.has(bot.id)" :icon-only="isRail" button-class="bot-toggle"
          :button-attrs="{ 'aria-controls': domId(`bot-conversations-${encodeURIComponent(bot.id)}`) }"
          :ariaLabel="`${collapsedBots.has(bot.id) ? 'Expand' : 'Collapse'} bot ${bot.label}: ${bot.connection.label}`"
          @select="toggleBot(bot.id)">
          <template #icon><span class="i-lucide-bot" /></template>
          <template #meta>
            <SessionActivity v-if="folderWorkingStage(bot.sessions) || folderHasSubagents(bot.sessions)" :stage="folderWorkingStage(bot.sessions)" :subagents="folderSubagents(bot.sessions)" compact :icon-only="isRail" :title="undefined" />
            <span class="bot-connection" :data-state="bot.connection.state" :title="bot.connection.label" aria-hidden="true">
              <WorkingWave v-if="bot.connection.state === 'connecting'" />
              <span v-else :class="bot.connection.icon" />
            </span>
          </template>
          <template #info>
            <div class="bot-info">
              <strong class="bot-info-title">{{ bot.label }}</strong>
              <div class="bot-info-status" :data-state="bot.connection.state">
                <WorkingWave v-if="bot.connection.state === 'connecting'" />
                <span v-else :class="bot.connection.icon" aria-hidden="true" />
                <span>{{ bot.connection.label }}</span>
              </div>
              <dl class="bot-info-details">
                <div><dt>{{ t('Platform') }}</dt><dd>{{ botPlatformLabel(bot.platform) }}</dd></div>
                <div><dt>{{ t('Bot ID') }}</dt><dd><CopyableId :value="bot.id" :label="t('Bot ID')" /></dd></div>
              </dl>
            </div>
          </template>
        </TreeRow>
        <div v-show="!collapsedBots.has(bot.id)" :id="domId(`bot-conversations-${encodeURIComponent(bot.id)}`)">
          <FolderSessionList v-if="!collapsedBots.has(bot.id)" :sessions="bot.sessions" :depth="1" :rail="isRail" :active-session-id="activeSessionId"
            :collapsed="collapsed" :stages="stages" :executions-by-owner="executionsByOwner" @select="selectConversation" @delete="$emit('delete', $event)" @toggle="$emit('toggle', $event)" />
        </div>
      </section>
      <AutomationSidebar :project-id="projectId" :api-base="apiBase" :active="resizeActive && (!grouped || groupExpanded)" :rail="isRail"
        :groups="groups.automations" :stages="stages" :selected-id="selectedAutomationId || activeAutomation?.jobId"
        @select="$emit('automation', $event)" @knowledge="$emit('knowledge')" />
      <div v-if="cloneStatus.state === 'unknown' || cloneStatus.state === 'failed'" class="sidebar-error" role="alert">
        <template v-if="!isRail"><p>{{ cloneStatus.error }}</p><button class="text-action" @click="dialogMode = 'clone'">{{ t('Review clone') }}</button></template>
        <HoverInfo v-else :text="cloneStatus.error"><template #default="{ triggerProps }"><button class="rail-status-button" v-bind="triggerProps" :aria-label="t('Review clone error')" @click="dialogMode = 'clone'"><span class="i-lucide-circle-alert w-4 h-4" aria-hidden="true" /></button></template></HoverInfo>
      </div>
    </div>
    </div>
    <FolderDialog :mode="dialogMode" :client="client" :api-base="apiBase" @close="dialogMode = null" @registered="folderRegistered" @status="cloneStatus = $event">
      <template #registered="{ busy }">
        <details v-if="grouped && folders.length" class="registered-folders">
          <summary>{{ t('Folders') }}</summary>
          <div v-for="folder in folders" :key="folder.id" class="registered-folder">
            <span>{{ folderNames.get(folder.id) ?? folder.name }} · {{ folder.path }}</span>
            <button type="button" class="text-action" :disabled="busy" @click="manageFolder(folder, 'move')">{{ t('Move to project...') }}</button>
            <button type="button" class="text-action" :disabled="busy" @click="manageFolder(folder, 'remove')">{{ t('Remove folder...') }}</button>
          </div>
        </details>
      </template>
    </FolderDialog>
    <Teleport to="body">
      <OverlayTransition>
      <div v-if="menuOpen" class="folder-menu-backdrop" @click.self="closeMenu(false)" @keydown.esc.prevent.stop="closeMenu(true)">
        <div :id="domId('folder-actions')" ref="menu" class="folder-menu" role="menu" :aria-label="t('Add folder')" :style="menuPosition" @keydown="menuKeydown">
          <button v-for="action in folderActions" :key="action.id" role="menuitem" @click="runAction(action.id)">{{ action.label }}</button>
        </div>
      </div>
      </OverlayTransition>
    </Teleport>
  </aside>
</template>

<script setup lang="ts">
import { useSidebarOrder } from '../composables/useSidebarOrder.ts'
import { useLiveClientPool } from '../composables/useLiveClient.ts'
import { useCatalogResourceStore } from '../stores/catalog.ts'
import { requireResourcePinia } from '../stores/app.ts'
import { useCatalogVisibility } from '../resources/catalog-visibility.ts'
import { t } from '../i18n.ts'
import { mobileOfflineKey } from '../mobile-offline.ts'
import { computed, inject, nextTick, onActivated, onDeactivated, onMounted, onUnmounted, ref, shallowRef, useId, watch } from 'vue'
import { composerDraftKey, composerDraftEditedAt, composerDraftRevision } from '../composables/useComposerDraft.ts'
import { sessionListMetadata } from '../session-list-metadata.ts'
import FolderDialog from './FolderDialog.vue'
import FolderSessionList from './FolderSessionList.vue'
import TreeRow from './TreeRow.vue'
import NewConversationRow from './NewConversationRow.vue'
import SidebarResizer from './SidebarResizer.vue'
import HoverInfo from './HoverInfo.vue'
import OverlayTransition from './OverlayTransition.vue'
import SessionActivity from './SessionActivity.vue'
import WorkingWave from './WorkingWave.vue'
import CopyableId from './CopyableId.vue'
import AutomationSidebar from './AutomationSidebar.vue'
import { sidebarFolderLabels } from '../sidebar-folder-labels.ts'

import { prominentWorkingStage } from '../session-activity.ts'
import { activeSubagentsByOwner, summarizeSubagents } from '../subagent-executions.ts'
import { clampSidebarWidth, sidebarWidthBounds } from '../sidebar-resize.ts'
import { createFoldersClient, type CloneView, type FolderRecord } from '../folders-client.ts'
import { sidebarInventory, sidebarSelection, groupVisibleSessions, sortSidebarChats, FOLDER_ACTIONS, type SidebarSession } from '../folders-sidebar.ts'
import { projectUnreadCount } from '../sidebar-attention.ts'
import { botPlatformLabel, groupBotConversations, restoreCollapsedBots, saveCollapsedBots, type SidebarBot } from '../bot-sidebar.ts'

const props = defineProps<{
  apiBase: string
  grouped?: boolean
  projectName?: string
  projectId?: string
  bots?: SidebarBot[]
  folderRevision?: number
  sessions: SidebarSession[]
  activeSessionId: string
  selectedAutomationId?: string
  draftFolderId?: string
  remoteFolders?: boolean
  collapsed: ReadonlySet<string>
  stages: Record<string, string>
  sessionsLoading: boolean
  sessionsError: string
}>()
const emit = defineEmits<{
  select: [id: string]
  delete: [id: string]
  toggle: [id: string]
  reload: []
  scratch: []
  remote: []
  draft: [folder: FolderRecord]
  manage: [folder: FolderRecord, action: 'remove' | 'move']
  automation: [id: string]
  knowledge: []
}>()
const client = computed(() => createFoldersClient(props.apiBase)) // Explicit registration/clone commands.
const owner = useCatalogResourceStore(requireResourcePinia()).owner
const catalogsEnabled = useCatalogVisibility(() => true)
const folderLease = shallowRef<ReturnType<typeof owner.folders>>()
const nodeLease = shallowRef<ReturnType<typeof owner.nodes>>()
// A confirmed registration receipt is a temporary UI overlay, never a cache mutation.
const registeredFolders = ref<FolderRecord[]>([])
const livePool = useLiveClientPool()
const groupExpanded = ref(true)
const componentId = useId()
const domId = (id: string) => props.grouped ? `${componentId}-${id}` : id
const folderActions = computed(() => FOLDER_ACTIONS)
const folders = computed(() => {
  if (folderLease.value?.state.value.status === 'forbidden') return []
  const rows = folderLease.value?.state.value.value ?? []
  return [...rows, ...registeredFolders.value.filter(row => !rows.some(item => item.id === row.id))]
})
const nodes = computed(() => nodeLease.value?.state.value.value?.nodes ?? [])
watch(() => folderLease.value?.state.value, state => {
  if (state?.status === 'forbidden') registeredFolders.value = []
  else if (state?.value) registeredFolders.value = registeredFolders.value.filter(row => !state.value!.some(item => item.id === row.id))
})
const inventory = computed(() => sidebarInventory(props.sessions))
const selection = computed(() => sidebarSelection(inventory.value.regular, props.grouped
  ? { draftActivity: draftActivity.value, orderActivity: orderActivity.value } : undefined))
const visibleRows = computed(() => selection.value(props.activeSessionId))
const groups = computed(() => groupVisibleSessions(folders.value, visibleRows.value, inventory.value.automations))
// Count the full project inventory, not just the ten rows shown below the heading.
const projectUnread = computed(() => projectUnreadCount(props.sessions, props.projectId ?? ''))
const executionsByOwner = computed(() => activeSubagentsByOwner(props.sessions, props.stages))
const folderNames = computed(() => sidebarFolderLabels(folders.value, nodes.value, t('This computer')))
const chatGroups = computed(() => groupBotConversations(groups.value.unified, props.projectId, props.bots))
const storageRevision = ref(0)
const mobileOffline = inject(mobileOfflineKey, null)
const draftActivity = computed(() => {
  if (mobileOffline) return new Map<string, number>()
  void composerDraftRevision.value
  void storageRevision.value
  const activity = new Map<string, number>()
  for (const session of props.sessions) {
    try { activity.set(session.sessionId, composerDraftEditedAt(window.localStorage,
      composerDraftKey(props.apiBase, props.projectId ?? '', session.sessionId))) } catch { /* Optional storage. */ }
  }
  return activity
})
const refreshDraftActivity = () => { storageRevision.value++ }
const orderActivity = useSidebarOrder(() => JSON.stringify([props.apiBase, props.projectId]), () => props.sessions, () => draftActivity.value)
const recentChats = computed(() => sortSidebarChats(chatGroups.value.chats, folderNames.value, 'time', draftActivity.value, orderActivity.value))
const activityNow = ref(Date.now())
let activityTimer: ReturnType<typeof setInterval> | undefined
function startActivityClock() {
  stopActivityClock()
  activityNow.value = Date.now()
  activityTimer = setInterval(() => { activityNow.value = Date.now() }, 15_000)
}
function stopActivityClock() {
  if (activityTimer !== undefined) clearInterval(activityTimer)
  activityTimer = undefined
}
function sessionMetadata(session: SidebarSession) {
  return sessionListMetadata(session, folders.value, nodes.value, activityNow.value)
}
const collapsedBots = ref(new Set<string>())
watch(() => [props.apiBase, props.projectId], () => {
  try { collapsedBots.value = props.projectId ? restoreCollapsedBots(window.localStorage, props.apiBase, props.projectId) : new Set() }
  catch { collapsedBots.value = new Set() }
}, { immediate: true })
function toggleBot(id: string) {
  if (collapsedBots.value.has(id)) collapsedBots.value.delete(id)
  else collapsedBots.value.add(id)
  if (props.projectId) {
    try { saveCollapsedBots(window.localStorage, props.apiBase, props.projectId, collapsedBots.value) }
    catch { /* Disclosure still works when browser storage is unavailable. */ }
  }
}
const activeAutomation = computed(() => inventory.value.owners.get(props.activeSessionId))
const loading = computed(() => folderLease.value?.state.value.loading ?? false)
const error = computed(() => folderLease.value?.state.value.error ?? '')
const cloneStatus = ref<CloneView>({ state: 'idle' })
const dialogMode = ref<'open' | 'clone' | null>(null)
const menuOpen = ref(false)
const menuButton = ref<HTMLElement>()
const menu = ref<HTMLElement>()
const menuPosition = ref({ top: '0px', left: '0px' })
const sidebar = ref<HTMLElement>()
const containerWidth = ref(0)
const compact = ref(false)
const desktop = ref(false)
const railCollapsed = ref(false)
const isRail = computed(() => !props.grouped && desktop.value && railCollapsed.value)
const resizeActive = ref(true)
const preferredWidth = ref<number>()
const resizeBounds = computed(() => sidebarWidthBounds(containerWidth.value, 200, 400))
const sidebarWidth = computed(() => clampSidebarWidth(preferredWidth.value ?? (compact.value ? 240 : 260), resizeBounds.value))
let resizeObserver: ResizeObserver | undefined
let stopCatalogs: (() => void) | undefined
function subscribeCatalogs() {
  stopCatalogs?.(); stopCatalogs = undefined
  if (!active || !catalogsEnabled.value) return
  const projectId = props.projectId ?? 'default'
  const currentFolders = owner.folders(props.apiBase, projectId, livePool)
  const currentNodes = owner.nodes(props.apiBase, projectId, livePool)
  folderLease.value = currentFolders; nodeLease.value = currentNodes
  stopCatalogs = () => { currentFolders.release(); currentNodes.release(); folderLease.value = undefined; nodeLease.value = undefined }
}
async function loadNodes() { if (active && catalogsEnabled.value) await nodeLease.value?.refresh() }
let active = true
const folderWorkingStage = (sessions: SidebarSession[]) => prominentWorkingStage(sessions.map(session => props.stages[session.sessionId]))
const folderSubagents = (sessions: SidebarSession[]) => summarizeSubagents(sessions.flatMap(session => executionsByOwner.value.get(session.sessionId) ?? []), props.stages)
const folderHasSubagents = (sessions: SidebarSession[]) => {
  const { running, waiting, pending } = folderSubagents(sessions)
  return running + waiting + pending > 0
}

function measureSidebar() {
  desktop.value = window.innerWidth > 700
  compact.value = window.innerWidth <= 1000
  const container = sidebar.value?.parentElement
  if (container?.getClientRects().length) containerWidth.value = container.getBoundingClientRect().width
}
function observeSidebar() {
  resizeActive.value = true
  resizeObserver?.disconnect()
  resizeObserver = new ResizeObserver(measureSidebar)
  if (sidebar.value?.parentElement) resizeObserver.observe(sidebar.value.parentElement)
  measureSidebar()
}

async function loadFolders() {
  if (active && catalogsEnabled.value) await folderLease.value?.refresh()
}
async function folderRegistered(folder: FolderRecord) {
  registeredFolders.value = [...registeredFolders.value.filter(row => row.id !== folder.id), folder]
  await loadFolders()
}
function manageFolder(folder: FolderRecord, action: 'move' | 'remove') {
  dialogMode.value = null
  emit('manage', folder, action)
}
function selectConversation(id: string) {
  emit('select', id)
}
function startScratchDraft() {
  emit('scratch')
}
async function openMenu() {
  const anchor = menuButton.value
  if (!anchor) return
  const rect = anchor.getBoundingClientRect()
  menuPosition.value = {
    top: `${Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - (folderActions.value.length * 40 + 18)))}px`,
    left: `${Math.max(8, Math.min(rect.right - 228, window.innerWidth - 236))}px`,
  }
  menuOpen.value = true
  await nextTick()
  menu.value?.querySelector<HTMLButtonElement>('button')?.focus()
}
function toggleMenu() {
  if (menuOpen.value) closeMenu(true)
  else void openMenu()
}
function closeMenu(restoreFocus = false) {
  menuOpen.value = false
  if (restoreFocus) menuButton.value?.focus({ preventScroll: true })
}
function runAction(id: typeof FOLDER_ACTIONS[number]['id']) {
  closeMenu(true)
  dialogMode.value = id
}
function menuKeydown(event: KeyboardEvent) {
  const buttons = Array.from(menu.value?.querySelectorAll<HTMLButtonElement>('button') ?? [])
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
  if (event.key === 'Tab') { event.preventDefault(); closeMenu(true); return }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  event.preventDefault()
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
    : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
  buttons[next]?.focus()
}
function deactivate() {
  stopActivityClock()
  stopCatalogs?.()
  stopCatalogs = undefined
  active = false
  resizeActive.value = false
  resizeObserver?.disconnect()
  closeMenu()
  dialogMode.value = null
}
const closeOnResize = () => { closeMenu(); measureSidebar() }
watch(() => props.folderRevision, () => {
  void loadNodes()
  void loadFolders()
})
watch(() => [props.apiBase, props.projectId], () => {
  registeredFolders.value = []
  if (active) subscribeCatalogs()
})
watch(catalogsEnabled, enabled => { if (enabled) subscribeCatalogs(); else { stopCatalogs?.(); stopCatalogs = undefined } })
onMounted(() => { window.addEventListener('storage', refreshDraftActivity); startActivityClock(); observeSidebar(); subscribeCatalogs(); window.addEventListener('resize', closeOnResize) })
onActivated(() => { if (active) return; startActivityClock(); active = true; observeSidebar(); subscribeCatalogs() })
onDeactivated(deactivate)
onUnmounted(() => { window.removeEventListener('storage', refreshDraftActivity); deactivate(); window.removeEventListener('resize', closeOnResize) })
</script>

<style scoped>
.folders-sidebar { --tree-row-height: var(--sidebar-row-height); --tree-row-inset: var(--sidebar-row-inset); --tree-indent: var(--sidebar-indent); --tree-gap: var(--sidebar-heading-gap); --tree-icon-gap: var(--sidebar-icon-gap); --tree-disclosure: var(--sidebar-disclosure); position: relative; display: flex; flex-direction: column; min-width: 0; min-height: 0; box-sizing: border-box; border-right: 1px solid var(--c-border); background: var(--c-bg-card); color: var(--c-text); }
.folders-sidebar.is-grouped { width: 100%; flex: 0 0 auto; border-right: 0; }
.project-disclosure { display: contents; }
.is-grouped .project-disclosure { display: grid; grid-template-rows: 1fr; grid-template-columns: minmax(0, 1fr); }
.is-grouped .project-disclosure[inert] { grid-template-rows: 0fr; visibility: hidden; }
@media (prefers-reduced-motion: no-preference) {
  .is-grouped .project-disclosure { transition: grid-template-rows 200ms ease-out, visibility 200ms; }
}
/* Keep the heading gap inside the clipped track so it can shrink all the way to zero. */
.is-grouped .folders-scroll { overflow: clip; scrollbar-gutter: auto; padding-block: 0; }
.is-grouped .folders-scroll::before { content: ''; display: block; height: var(--sidebar-heading-gap); }
.is-grouped .folders-header { min-height: var(--sidebar-project-height); margin-inline: var(--sidebar-row-inset); padding-inline: calc(2 * var(--sidebar-gutter) - var(--sidebar-row-inset)) var(--sidebar-gutter); padding-block: 0; gap: var(--sidebar-heading-gap); }
.project-toggle-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--c-text); font-size: 13px; font-weight: 500; line-height: 20px; }
.project-toggle { display: flex; align-items: center; gap: var(--sidebar-icon-gap); flex: 1; min-width: 0; text-align: left; height: var(--sidebar-row-height); padding: 0; border: 0; border-radius: var(--radius-control); background: transparent; color: var(--c-text-secondary); cursor: pointer; }
/* The extra spacing folds away with the content, including on animation reversal. */
.is-grouped .folders-scroll::after { content: ''; display: block; height: calc(var(--sidebar-project-expanded-gap) - var(--sidebar-project-gap)); }
.is-grouped .folders-header:hover { background: var(--c-bg-muted); }
@media (min-width: 701px) and (hover: hover) and (pointer: fine) and (not (any-pointer: coarse)) {
  .is-grouped .folders-header:not(:hover, :has(:focus-visible), :has([aria-haspopup="menu"][aria-expanded="true"])) .folders-header-actions:not(:focus-within) {
    opacity: 0;
    pointer-events: none;
  }
}
.project-toggle:focus:not(:focus-visible) { outline: none; }
.project-toggle:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 1px; }
.org-expanded { transform: rotate(90deg); }
.folders-header { display: flex; align-items: center; justify-content: space-between; flex-shrink: 0; min-height: 48px; padding: 8px 12px; }
.folders-header h2 { margin: 0; font-size: 15px; line-height: 20px; font-weight: 600; }
.folders-heading-icon { display: inline-block; margin-inline-end: 8px; vertical-align: -2px; }
.folder-loading-icon { animation: folder-loading-spin 1s linear infinite; }
@keyframes folder-loading-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .folder-loading-icon { animation: none; } }
.folders-header-actions { display: flex; align-items: center; flex-shrink: 0; gap: 4px; }
.folder-action-button { display: grid; place-items: center; flex: 0 0 var(--sidebar-action-size); width: var(--sidebar-action-size); height: var(--sidebar-action-size); padding: 0; border: 0; border-radius: var(--radius-control); color: var(--c-text-secondary); background: transparent; font-size: 21px; line-height: 1; }
.folder-action-button:hover { color: var(--c-text); background: var(--c-bg-muted); }
.folder-action-button:disabled { opacity: .5; cursor: wait; }
.folders-scroll { flex: 1; min-height: 0; overflow-y: auto; scrollbar-gutter: stable; overscroll-behavior: contain; padding: var(--sidebar-heading-gap) var(--sidebar-gutter) var(--sidebar-section-gap); }
.folders-scroll:empty { padding-block: 0; }
.legacy-chats { display: flow-root; margin-top: var(--sidebar-section-gap); }
.legacy-chats:first-child { margin-top: 0; }
@media (hover: hover) and (pointer: fine) and (min-width: 701px) {
  .legacy-chats :deep(.folder-session-row:not(:hover):not(:focus-within) .edit[aria-pressed=false]) { opacity: 0; }
}
.bot-connection { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; margin-inline-start: 6px; flex-shrink: 0; color: var(--c-text-secondary); }
.bot-connection > span:not(.working-wave) { width: 13px; height: 13px; }
.bot-connection[data-state="connected"] { color: var(--c-success); }
.bot-connection[data-state="restart-required"] { color: var(--c-warn); }
.bot-connection[data-state="error"] { color: var(--c-error); }
.bot-info-title { display: block; font-size: 14px; font-weight: 600; line-height: 1.5; overflow-wrap: anywhere; }
.bot-info-status { display: flex; align-items: center; gap: 8px; margin-top: 8px; color: var(--c-text-secondary); }
.bot-info-status > span:first-child { flex: 0 0 16px; width: 16px; height: 16px; }
.bot-info-status[data-state="connected"] { color: var(--c-success); }
.bot-info-status[data-state="error"] { color: var(--c-error); }
.bot-info-status[data-state="restart-required"] { color: var(--c-warn); }
.bot-info-details { display: grid; gap: 12px; margin: 16px 0 0; padding-top: 12px; border-top: 1px solid var(--c-border-soft); }
.bot-info-details dt { color: var(--c-text-muted); font-size: 12px; }
.bot-info-details dd { margin: 2px 0 0; color: var(--c-text); font-size: 13px; }
.sidebar-note { margin: 8px 12px 16px; font-size: 12px; color: var(--c-text-secondary); line-height: 1.6; }
.sidebar-error { margin: 12px; color: var(--c-error); font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; }
.sidebar-error p { margin: 0 0 4px; }
.text-action { border: 0; padding: 3px 0; background: transparent; color: var(--c-text); text-decoration: underline; text-underline-offset: 3px; font: inherit; }
button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 1px; }
.registered-folders { margin-top: 12px; font-size: 13px; }
.registered-folders summary { cursor: pointer; }
.registered-folder { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; }
.registered-folder span { flex: 1 1 160px; overflow-wrap: anywhere; }
.folder-menu-backdrop { position: fixed; inset: 0; z-index: 900; }
.folder-menu { position: fixed; display: flex; flex-direction: column; width: 228px; max-width: calc(100vw - 16px); padding: 5px; border: 1px solid var(--c-border); border-radius: var(--radius-overlay); background: var(--c-bg-card); box-shadow: 0 8px 24px var(--c-shadow); }
.folder-menu button { border: 0; padding: 10px 12px; border-radius: var(--radius-sm); background: transparent; color: var(--c-text); font-size: 13px; text-align: left; }
.folder-menu button:hover, .folder-menu button:focus-visible { background: var(--c-bg-muted); }
.is-rail .folders-header { min-height: 0; padding: 12px 0; justify-content: center; }
.is-rail .folders-header-actions { flex-direction: column; gap: 8px; }
.is-rail .folders-header .folder-action-button { width: 40px; height: 36px; flex-basis: 36px; }
.is-rail .folders-scroll { padding: 0 8px 16px; }
.is-rail .legacy-chats { margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--c-border); }
.rail-visually-hidden { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.rail-note { display: grid; place-items: center; min-height: 36px; margin: 4px 0 8px; }
.rail-status-button { display: grid; place-items: center; width: 40px; min-height: 40px; margin: 0 auto; padding: 0; border: 0; border-radius: var(--radius-control); background: transparent; color: var(--c-error); cursor: pointer; }
.rail-status-button:hover { background: var(--c-bg-muted); }
.is-rail .sidebar-error { margin: 8px 0; }
@media (hover: none), (max-width: 700px) { .folder-add { opacity: 1; } }
@media (min-width: 701px) { .folders-sidebar { width: var(--folders-width, 260px); } }
</style>
