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
      :ariaLabel="`${projectLabel ? projectLabel + ' · ' : ''}${session.label}${unread.get(session.sessionId) ? ` (${t('Unread replies: {count}', { count: unread.get(session.sessionId)! })})` : ''}${session.completed ? ` (${t('Completed')})` : ''}${activityStage(session) === 'waiting' ? ` (${t('Needs reply')})` : ''}${delegatedLabel(session) ? ` (${delegatedLabel(session)})` : ''}${author(session) ? ` · ${t('Owner: {user}', { user: author(session) })} · ${t('Read-only')}` : session.isDirectChat ? '' : ' (read-only)'}`"
      :current="activeSessionId === session.sessionId ? 'page' : undefined"
      :title="[session.label, session.sessionId, session.description, session.completed ? t('Completed') : '', session.parentSessionId ? t('Parent: {parentSessionId}', { parentSessionId: session.parentSessionId }) : session.contextParentSessionId ? t('Forked from: {contextParentSessionId}', { contextParentSessionId: session.contextParentSessionId }) : ''].filter(Boolean).join('\n')"
      separate-toggle
      button-class="session-select"
      toggle-class="lineage-toggle"
      :expanded="parents.has(session.sessionId) ? !collapsed.has(session.sessionId) : undefined"
      :toggle-label="`${collapsed.has(session.sessionId) ? 'Expand' : 'Collapse'} conversations under ${session.label}`"
      @toggle="$emit('toggle', session.sessionId)"
      @select="$emit('select', session.sessionId)"
    >
      <template #default><SessionListItem :session="session" part="title" /></template>
      <template v-if="sessionMetadata || (!rail && author(session))" #subtitle>
        <span v-if="!rail && author(session)" class="member-line">
          <MemberAvatar :user="author(session)!" :size="15" />
          <span class="member-label">{{ author(session) }}</span>
          <SessionListItem v-if="sessionMetadata" :session="session" part="metadata" :project-label="projectLabel" :metadata="sessionMetadata(session)" />
          <span v-else>{{ sessionSubtitle?.(session) }}</span>
        </span>
        <SessionListItem v-else-if="sessionMetadata" :session="session" part="metadata" :project-label="projectLabel" :metadata="sessionMetadata(session)" />
      </template>
      <template #icon><SessionListItem :session="session" part="icon" :stage="activityStage(session)" :has-background-tasks="hasBackgroundTasks(session)" :subagents="delegatedActivity(session)" /></template>
      <template #meta>
        <span v-if="teamMode && !rail && personal(session.projectId, session.sessionId).following" class="member-star" role="img" :aria-label="t('Following')">★</span>
        <WorkingWave v-if="isAnimating(session)" class="session-working-wave" />
        <span v-if="unread.get(session.sessionId)" class="reply-count" aria-hidden="true">{{ unread.get(session.sessionId) }}</span>
      </template>
      <template v-if="$slots.actions || canDelete(session) || (pinProject && pins?.pinned(pinProject, session.sessionId) !== undefined)" #actions>
        <slot name="actions" :session="session">
          <FocusEditButton v-if="pinProject && pins && pins.pinned(pinProject, session.sessionId) !== undefined"
            pin :name="session.label" :pinned="pins.pinned(pinProject, session.sessionId)"
            @click="pins.togglePin(pinProject, session.sessionId)" />
          <HoverInfo v-if="canDelete(session)" :text="t('Delete conversation')" :disabled="!showInfo"><template #default="{ triggerProps }">
            <button class="session-delete" v-bind="triggerProps" :aria-label="t('Delete conversation {label}', { label: session.label })" @click="$emit('delete', session.sessionId)"><span class="i-lucide-x w-3.5 h-3.5" aria-hidden="true" /></button>
          </template></HoverInfo>
        </slot>
      </template>
      <template v-if="showInfo" #info="{ close }">
        <div class="session-info">
          <strong class="session-info-title">{{ projectLabel ? `${projectLabel} · ${session.label}` : session.label }}</strong>
          <span v-if="author(session)">{{ t('Owner: {user}', { user: author(session) }) }}</span>
          <p v-if="session.description" class="session-info-description">{{ session.description }}</p>
          <div class="session-info-status">
            <span v-if="session.completed" class="session-info-completed"><span class="i-lucide-circle-check" aria-hidden="true" />{{ t('Completed') }}</span>
            <SessionActivity :stage="stages[session.sessionId]" status-icons />
            <span v-if="!session.isDirectChat" class="session-info-readonly"><span class="i-lucide-lock-keyhole" aria-hidden="true" />{{ t('Read-only') }}</span>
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
            <button v-if="canDelete(session)" type="button" class="session-info-delete" :aria-label="t('Delete conversation {label}', { label: session.label })" @click="close(); $emit('delete', session.sessionId)">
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
import { computed, inject } from 'vue'
import { ChatPinsKey } from '../sidebar-attention.ts'
import FocusEditButton from './FocusEditButton.vue'
import { canWriteSession, personal, otherOwner, teamMode } from '../team.ts'
import MemberAvatar from './MemberAvatar.vue'
import { sessionNavigationParent, visibleSessions, type SidebarSession } from '../folders-sidebar.ts'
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
defineEmits<{ select: [id: string]; delete: [id: string]; toggle: [id: string] }>()
const author = (session: SidebarSession) => otherOwner(session.projectId, session.sessionId)
const canDelete = (session: SidebarSession) => props.allowDelete && !isDisplayOnlyConversation(session.sessionId)
  && canWriteSession(session.projectId, session.sessionId)
const parents = computed(() => new Set(props.sessions.map(sessionNavigationParent)))
const families = computed(() => rootSessionFamilies(props.sessions))
const displayedSessions = computed(() => props.rail ? families.value.map(family => family[0]) : visibleSessions(props.sessions, props.collapsed))
const unread = computed(() => new Map(displayedSessions.value.map(session => [session.sessionId, unreadReplies(session).size])))
function family(session: SidebarSession) { return families.value.find(items => items[0].sessionId === session.sessionId) ?? [session] }
function descendants(session: SidebarSession) {
  return family(session).slice(1).map(item => ({ ...item, depth: Math.max(0, item.depth - session.depth - 1) }))
}
function isSelected(session: SidebarSession) {
  return props.rail ? family(session).some(item => item.sessionId === props.activeSessionId || item.discordHistoryIds?.includes(props.activeSessionId)) : session.sessionId === props.activeSessionId || !!session.discordHistoryIds?.includes(props.activeSessionId)
}
function activityStage(session: SidebarSession) {
  return props.rail ? prominentWorkingStage(family(session).map(item => props.stages[item.sessionId])) ?? props.stages[session.sessionId] : props.stages[session.sessionId]
}
function hasBackgroundTasks(session: SidebarSession) {
  return (props.rail ? family(session) : [session]).some(item => item.hasBackgroundTasks)
}
function delegatedActivity(session: SidebarSession) {
  const members = props.rail ? family(session) : [session]
  return summarizeSubagents(members.flatMap(item => props.executionsByOwner?.get(item.sessionId) ?? []), props.stages)
}
function delegatedLabel(session: SidebarSession) { return subagentActivityLabel(delegatedActivity(session)) }
function isAnimating(session: SidebarSession) {
  const members = props.rail ? family(session) : [session]
  return members.some(item => isAnimatingStage(props.stages[item.sessionId])) || delegatedActivity(session).running > 0
}
function isWorking(session: SidebarSession) { return isWorkingStage(activityStage(session)) || delegatedActivity(session).running > 0 }
</script>

<style scoped>
.member-line { display: flex; align-items: center; gap: 4px; min-width: 0; overflow: hidden; }
.member-label { max-width: 38%; min-width: 2em; flex: 0 0 auto; overflow: hidden; text-overflow: ellipsis; font-weight: 500; }
.member-label::first-letter { text-transform: uppercase; }
.member-line :deep(.session-metadata) { overflow: hidden; }
.member-line :deep(.session-project-label) { max-width: none; }
.member-line :deep(.project-mark) { display: none; }
.member-line :deep(.session-metadata:not(:empty))::before { content: '·'; }
.member-star { margin-inline: 3px; color: var(--c-amber); font-size: 14px; }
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
