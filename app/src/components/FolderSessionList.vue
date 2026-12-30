<template>
  <TransitionGroup tag="ul" name="sidebar-session" class="folder-session-list">
    <TreeRow
      v-for="session in displayedSessions"
      :key="session.sessionId"
      as="li"
      class="folder-session-row session-list-row"
      :class="{ active: isSelected(session), working: isWorking(session), 'needs-reply': activityStage(session) === 'waiting' }"
      :depth="Math.min(session.depth, 6) + depth"
      :selected="isSelected(session)"
      :icon-only="rail"
      :info-disabled="!showInfo"
      :label="session.label"
      :subtitle="sessionSubtitle?.(session)"
      :ariaLabel="`${projectLabel ? projectLabel + ' · ' : ''}${session.label}${unread.get(session.sessionId) ? ` (${t('Unread replies: {count}', { count: unread.get(session.sessionId)! })})` : ''}${session.completed ? ` (${t('Completed')})` : ''}${activityStage(session) === 'waiting' ? ` (${t('Needs reply')})` : ''}${delegatedLabel(session) ? ` (${delegatedLabel(session)})` : ''}${session.isDirectChat && !session.teamParentSessionId ? '' : ` (${t('Read-only')})`}`"
      :current="activeSessionId === session.sessionId ? 'page' : undefined"
      :title="[session.label, session.sessionId, session.description, session.completed ? t('Completed') : '', session.parentSessionId ? t('Parent: {parentSessionId}', { parentSessionId: session.parentSessionId }) : session.contextParentSessionId ? t('Forked from: {contextParentSessionId}', { contextParentSessionId: session.contextParentSessionId }) : ''].filter(Boolean).join('\n')"
      separate-toggle
      button-class="session-select"
      toggle-class="lineage-toggle"
      :expanded="parents.has(session.sessionId) ? !collapsed.has(session.sessionId) : undefined"
      :toggle-label="collapsed.has(session.sessionId) ? t('Expand {name}', { name: session.label }) : t('Collapse {name}', { name: session.label })"
      @toggle="$emit('toggle', session.sessionId)"
      @select="$emit('select', session.sessionId)"
    >
      <template #default><SessionListItem :session="session" part="title" /></template>
      <template v-if="sessionMetadata" #subtitle><SessionListItem :session="session" part="metadata" :project-label="projectLabel" :metadata="sessionMetadata(session)" /></template>
      <template #icon><SessionListItem :session="session" part="icon" :stage="activityStage(session)" :has-background-tasks="hasBackgroundTasks(session)" :subagents="delegatedActivity(session)" /></template>
      <template #meta>
        <WorkingWave v-if="isAnimating(session)" class="session-working-wave" />
        <span v-if="unread.get(session.sessionId)" class="reply-count" aria-hidden="true">{{ unread.get(session.sessionId) }}</span>
      </template>
      <template v-if="$slots.actions || (allowDelete && !isDisplayOnlyConversation(session.sessionId)) || (pinProject && pins?.pinned(pinProject, session.sessionId) !== undefined)" #actions>
        <slot name="actions" :session="session">
          <FocusEditButton v-if="pinProject && pins && pins.pinned(pinProject, session.sessionId) !== undefined"
            pin :name="session.label" :pinned="pins.pinned(pinProject, session.sessionId)"
            @click="pins.togglePin(pinProject, session.sessionId)" />
          <HoverInfo v-if="allowDelete && !isDisplayOnlyConversation(session.sessionId)" :text="t('Delete conversation')" :disabled="!showInfo"><template #default="{ triggerProps }">
            <button class="session-delete" v-bind="triggerProps" :aria-label="t('Delete conversation {label}', { label: session.label })" @click="$emit('delete', session.sessionId)"><span class="i-lucide-x w-3.5 h-3.5" aria-hidden="true" /></button>
          </template></HoverInfo>
        </slot>
      </template>
      <template v-if="showInfo" #info="{ close }">
        <div class="session-info">
          <strong class="session-info-title">{{ projectLabel ? `${projectLabel} · ${session.label}` : session.label }}</strong>
          <p v-if="session.teamParentSessionId && session.focus" class="session-info-description">{{ session.focus }}</p>
          <p v-else-if="session.description" class="session-info-description">{{ session.description }}</p>
          <div class="session-info-status">
            <span v-if="session.completed" class="session-info-completed"><span class="i-lucide-circle-check" aria-hidden="true" />{{ t('Completed') }}</span>
            <SessionActivity :stage="stages[session.sessionId]" status-icons />
            <span v-if="!session.isDirectChat || session.teamParentSessionId" class="session-info-readonly"><span class="i-lucide-lock-keyhole" aria-hidden="true" />{{ t('Read-only') }}</span>
          </div>
          <div class="session-info-identity">
            <div v-if="sessionMetadata?.(session).node" class="session-info-node">
              <span class="session-info-key">{{ t('Node') }}</span>
              <span class="session-info-node-name">{{ sessionMetadata(session).node }}</span>
            </div>
            <span class="session-info-key">{{ t('Session ID') }}</span>
            <CopyableId class="session-info-id" :value="session.sessionId" :label="t('Session ID')" />
          </div>
          <p v-if="delegatedLabel(session)">{{ delegatedLabel(session) }}</p>
          <div class="session-info-actions">
            <button type="button" class="session-info-open" @click="$emit('select', session.sessionId); close()">
              <span class="i-lucide-message-square-text" aria-hidden="true" />{{ t('Open conversation') }}
            </button>
            <button v-if="pinProject && pins && pins.pinned(pinProject, session.sessionId) !== undefined" type="button" class="session-info-pin"
              @click="close(); pins.togglePin(pinProject, session.sessionId)">
              <template v-if="pins.pinned(pinProject, session.sessionId)"><span class="i-lucide-pin-off" aria-hidden="true" />{{ t('Unpin') }}</template>
              <template v-else><span class="i-lucide-pin" aria-hidden="true" />{{ t('Pin') }}</template>
            </button>
            <button v-if="allowDelete && !isDisplayOnlyConversation(session.sessionId)" type="button" class="session-info-delete" :aria-label="t('Delete conversation {label}', { label: session.label })" @click="close(); $emit('delete', session.sessionId)">
              <span class="i-lucide-trash-2" aria-hidden="true" />{{ t('Delete conversation') }}
            </button>
          </div>
          <template v-if="descendants(session).length">
            <h4>{{ t('Related conversations') }}</h4>
            <FolderSessionList class="session-info-related" :sessions="descendants(session)" :active-session-id="activeSessionId" :collapsed="collapsed"
              :stages="stages" :executions-by-owner="executionsByOwner" :allow-delete="allowDelete" :show-info="false" @select="$emit('select', $event); close()" @delete="$emit('delete', $event)" @toggle="$emit('toggle', $event)" />
          </template>
        </div>
      </template>
    </TreeRow>
  </TransitionGroup>
</template>

<script setup lang="ts">
import { isDisplayOnlyConversation } from '../discord-navigation.ts'
import { t } from '../i18n.ts'
import { computed, inject, watch } from 'vue'
import { ChatPinsKey } from '../sidebar-attention.ts'
import FocusEditButton from './FocusEditButton.vue'
import { sidebarBranches, type SidebarSession } from '../folders-sidebar.ts'
import SessionActivity from './SessionActivity.vue'
import SessionListItem from './SessionListItem.vue'
import { unreadReplies } from '../reply-reads.ts'
import WorkingWave from './WorkingWave.vue'
import TreeRow from './TreeRow.vue'
import HoverInfo from './HoverInfo.vue'
import CopyableId from './CopyableId.vue'
import { rootSessionFamilies } from '../folder-rail.ts'
import { isAnimatingStage, isWorkingStage, prominentWorkingStage } from '../session-activity.ts'
import { subagentActivityLabel, summarizeSubagents } from '../subagent-executions.ts'
const pins = inject(ChatPinsKey, undefined)
const props = withDefaults(defineProps<{
  pinProject?: string
  sessionMetadata?: (session: SidebarSession) => { folder: string; node?: string; folderTitle?: string; folderTone?: number; time: string; absoluteTime: string }
  sessionSubtitle?: (session: SidebarSession) => string
  sessions: SidebarSession[]
  activeSessionId: string
  collapsed: ReadonlySet<string>
  stages: Record<string, string>
  executionsByOwner?: ReadonlyMap<string, readonly SidebarSession[]>
  depth?: number
  rail?: boolean
  showInfo?: boolean
  projectLabel?: string
  allowDelete?: boolean
}>(), { depth: 0, rail: false, showInfo: true, allowDelete: true })
const emit = defineEmits<{ select: [id: string]; delete: [id: string]; toggle: [id: string] }>()
const parents = computed(() => new Set(props.sessions.filter((row, i) => props.sessions[i + 1]?.depth > row.depth).map(row => row.sessionId)))
// Reveal a member opened via search or another tab. Do not undo a manual
// collapse on every activity refresh, or follow raw cyclic parent links.
const activePath = computed(() => {
  const path: string[] = []
  if (!props.showInfo || !props.activeSessionId) return path
  for (const row of props.sessions) {
    path.length = row.depth
    path.push(row.sessionId)
    if (row.sessionId === props.activeSessionId && row.teamParentSessionId) return path
  }
  return []
})
watch(() => JSON.stringify(activePath.value), () => {
  for (const id of activePath.value.slice(0, -1)) if (props.collapsed.has(id)) emit('toggle', id)
}, { immediate: true })
const families = computed(() => rootSessionFamilies(props.sessions))
const branches = computed(() => props.rail ? families.value : sidebarBranches(props.sessions, props.collapsed))
const displayedSessions = computed(() => branches.value.map(rows => rows[0]!))
const represented = computed(() => new Map(branches.value.map(rows => [rows[0]!.sessionId, rows])))
function membersOf(session: SidebarSession) { return represented.value.get(session.sessionId) ?? [session] }
const unread = computed(() => new Map(displayedSessions.value.map(session => [session.sessionId, unreadReplies(session).size])))
function family(session: SidebarSession) { return families.value.find(items => items[0].sessionId === session.sessionId) ?? [session] }
function descendants(session: SidebarSession) {
  return family(session).slice(1).map(item => ({ ...item, depth: Math.max(0, item.depth - session.depth - 1) }))
}
function isSelected(session: SidebarSession) {
  return membersOf(session).some(item => item.sessionId === props.activeSessionId || item.discordHistoryIds?.includes(props.activeSessionId))
}
function activityStage(session: SidebarSession) {
  return prominentWorkingStage(membersOf(session).map(item => props.stages[item.sessionId])) ?? props.stages[session.sessionId]
}
function hasBackgroundTasks(session: SidebarSession) {
  return membersOf(session).some(item => item.hasBackgroundTasks)
}
function delegatedActivity(session: SidebarSession) {
  const members = membersOf(session)
  return summarizeSubagents(members.flatMap(item => props.executionsByOwner?.get(item.sessionId) ?? []), props.stages)
}
function delegatedLabel(session: SidebarSession) { return subagentActivityLabel(delegatedActivity(session)) }
function isAnimating(session: SidebarSession) {
  const members = membersOf(session)
  return members.some(item => isAnimatingStage(props.stages[item.sessionId])) || delegatedActivity(session).running > 0
}
function isWorking(session: SidebarSession) { return isWorkingStage(activityStage(session)) || delegatedActivity(session).running > 0 }
</script>

<style scoped>
.session-working-wave { color: var(--c-text-secondary); }
.session-working-wave + .reply-count { margin-inline-start: 4px; }
.folder-session-list { list-style: none; padding: 0; margin: 0; }
/* Animate keyed reordering only; initial rendering and enter/leave stay immediate. */
.sidebar-session-move { transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1); }
@media (prefers-reduced-motion: reduce) {
  .sidebar-session-move { transition: none; }
}
.folder-session-row.needs-reply { box-shadow: inset 3px 0 var(--c-warn); background: var(--c-warn-bg); }
.folder-session-row.needs-reply.active { background: var(--c-selection-bg); }
.session-delete { border: 0; border-radius: var(--radius-sm); background: transparent; cursor: pointer; }
.session-delete { display: grid; place-items: center; flex: 0 0 24px; width: 24px; height: 28px; color: var(--c-text-secondary); opacity: 0; }
.folder-session-row:hover .session-delete, .folder-session-row:focus-within .session-delete { opacity: 1; }
.session-delete:hover { background: var(--c-error-bg); color: var(--c-error); }
.folder-session-row.icon-only + .folder-session-row.icon-only { margin-top: 8px; }
.session-info { min-width: 0; }
.session-info-title { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; max-height: 3em; overflow: hidden; overflow-wrap: anywhere; font-size: 14px; line-height: 1.5; font-weight: 600; }
.session-info p { margin: 6px 0; color: var(--c-text-secondary); white-space: pre-line; overflow-wrap: anywhere; }
.session-info-description { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; max-height: 4.5em; overflow: hidden; line-height: 1.5; }
.session-info-status { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin-top: 8px; }
.session-info-completed { display: inline-flex; align-items: center; gap: 6px; color: var(--c-success); font-weight: 600; }
.session-info-completed > span { width: 16px; height: 16px; flex-shrink: 0; }
.session-info-node { display: grid; gap: 4px; margin-bottom: 12px; }
.session-info-node-name { color: var(--c-text); overflow-wrap: anywhere; }
.session-info-readonly { display: inline-flex; align-items: center; gap: 6px; color: var(--c-text-secondary); }
.session-info-readonly > span { width: 14px; height: 14px; }
.session-info-identity { margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--c-border-soft); }
.session-info-key { font-size: 12px; color: var(--c-text-muted); }
.session-info-related { max-height: min(204px, 30dvh); overflow: auto; overscroll-behavior: contain; }
.session-info h4 { margin: 16px 0 6px; font-size: 12px; font-weight: 500; color: var(--c-text-secondary); }
.session-info-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; }
.session-info-open, .session-info-pin, .session-info-delete { display: inline-flex; align-items: center; gap: 6px; padding: 6px 10px; border: 1px solid var(--c-border); border-radius: var(--radius-control); background: transparent; color: var(--c-text); font: inherit; cursor: pointer; }
.session-info-actions button > span { width: 14px; height: 14px; flex-shrink: 0; }
.session-info-open:hover, .session-info-pin:hover { background: var(--c-bg-muted); }
.session-info-delete { color: var(--c-error); }
.session-info-delete:hover { background: var(--c-error-bg); }
button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 1px; }
@media (hover: none), (max-width: 700px) { .session-delete { opacity: 1; } }
</style>
