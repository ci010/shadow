<template>
  <div v-if="waiting.length || sections.length || hasFeedback" class="attention">
    <section v-if="waiting.length">
      <h2><span class="i-lucide-message-circle-question w-4 h-4" aria-hidden="true" />{{ t('Needs your reply') }} <span>{{ waiting.length }}</span></h2>
      <FolderSessionList v-for="{ project, chat } in waiting" :key="sessionKey({ projectId: project.id, sessionId: chat.sessionId })"
        v-bind="conversationRows(project.id, [chat.sessionId])" @select="emit('select', project.id, $event)" />
    </section>
    <section v-for="group in sections" :key="group.kind" :class="group.kind">
      <h2>
        <button v-if="group.kind === 'suggestions'" class="suggestion-toggle" type="button" :aria-expanded="suggesting" @click="suggesting = !suggesting">
          <span :class="suggesting ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" aria-hidden="true" />
          {{ t('Suggested focus') }} · {{ suggestions.length }}
        </button>
        <template v-else-if="group.kind === 'recent'"><span class="i-lucide-history w-4 h-4" aria-hidden="true" />{{ t('Pick up a conversation') }}</template>
        <template v-else><span class="i-lucide-pin w-4 h-4" aria-hidden="true" />{{ t('In focus') }}
          <button v-if="hidden.length" type="button" :aria-expanded="reveal" @click="reveal = !reveal">{{ t('Hidden ({count})', { count: hidden.length }) }}</button>
        </template>
        <HoverInfo v-if="group.kind === feedbackSection" class="feedback-control" :text="t('Attention feedback')"><template #default="{ triggerProps }">
          <button v-bind="triggerProps" type="button" class="feedback-toggle" :aria-expanded="!!panel" :aria-label="t('Attention feedback')" @click="openPanel">
            <span class="i-lucide-message-square-heart w-4 h-4" aria-hidden="true" />
          </button>
        </template></HoverInfo>
      </h2>
      <AttentionFeedback v-if="group.kind === feedbackSection && activePanel" :key="panel" :store="activePanel" :project="panel" :projects="projects"
        @select="panel = $event" @reset="reset" @close="panel = ''" />
      <template v-for="item in group.items" :key="item.key">
        <TreeRow v-if="'jobId' in item" class="automation-shortcut" :label="item.title"
          :selected="isCurrent(item.projectId, item.sessionId)" :current="isCurrent(item.projectId, item.sessionId) ? 'page' : undefined"
          :title="`${names.get(item.projectId)} · ${t('Automation workflows')} · ${item.title}`"
          :ariaLabel="`${names.get(item.projectId)} · ${t('Automation workflows')} · ${item.title} (${t('Unread')}: ${item.count})`"
          @select="emit('select', item.projectId, item.sessionId, item.jobId)">
          <template #icon><span class="i-lucide-workflow w-4 h-4" /></template>
          <template #subtitle>{{ t('Automation workflows') }} · {{ formatSidebarActivity(item.latestUnreadAt, now, i18n.global.locale.value) }} · {{ names.get(item.projectId) }}</template>
          <template #meta><span class="reply-count" aria-hidden="true">{{ item.count }}</span></template>
        </TreeRow>
        <div v-else v-exposure="stores.get(item.projectId)?.data.enabled ? recommendation(item) : undefined">
          <FolderSessionList v-if="item.id.startsWith('chat:')" v-bind="conversationRows(item.projectId, item.sessionIds, item.title)"
            @select="select(item, $event)">
            <template #actions>
              <FocusEditButton v-if="group.kind === 'recent'" pin :name="item.title" @click="change(item, { pinned: true, hidden: false })" />
              <FocusEditButton v-else :name="item.title" :expanded="editing === item.key" @click="edit(item)" />
            </template>
          </FolderSessionList>
          <TreeRow v-else :label="item.title" :title="`${names.get(item.projectId)} · ${item.title}\n${item.purpose}`"
            :expanded="expanded(item)" :ariaLabel="`${names.get(item.projectId)} · ${item.title}`" @select="toggleGroup(item)">
            <template v-if="item.pinned" #icon><span class="i-lucide-pin" /></template>
            <template #meta><span class="project-name">{{ names.get(item.projectId) }}</span></template>
            <template #actions>
              <FocusEditButton :name="item.title" :expanded="editing === item.key" @click="edit(item)" />
            </template>
          </TreeRow>
        </div>
        <form v-if="!('jobId' in item) && editing === item.key" @submit.prevent="change(item, { title: draft.trim() || undefined })" @keydown.esc.stop.prevent="editing = ''">
          <UiInput v-model="draft" :aria-label="t('Focus name')" maxlength="160" autocomplete="off" />
          <div class="actions">
            <button type="submit">{{ t('Save') }}</button>
            <button type="button" @click="change(item, { pinned: !item.pinned })">{{ item.pinned ? t('Unpin') : t('Keep in focus') }}</button>
            <button type="button" @click="change(item, { hidden: true })">{{ t('Hide focus') }}</button>
            <button type="button" @click="editing = ''">{{ t('Cancel') }}</button>
          </div>
        </form>
        <template v-if="!('jobId' in item) && expanded(item)">
          <FolderSessionList :depth="1" v-bind="conversationRows(item.projectId, children(item))" @select="select(item, $event)" />
          <button v-if="item.sessionIds.length > 3" type="button" class="more" :aria-expanded="showAll.has(item.key)" @click="showAll.has(item.key) ? showAll.delete(item.key) : showAll.add(item.key)">
            {{ showAll.has(item.key) ? t('Show fewer conversations') : t('Show all {count} conversations', { count: item.sessionIds.length }) }}
          </button>
        </template>
        <AttentionRating v-if="!('jobId' in item) && isRatedRow(item) && show(item)" :source="item.source" :name="item.title"
          :value="stores.get(item.projectId)?.vote(item.source, item.key)" :dismissible="!panel" @dismiss="prompt = ''"
          @rate="stores.get(item.projectId)?.rate(item.source, item.key, $event)" />
      </template>
      <template v-if="group.kind === 'pins' && reveal">
        <TreeRow v-for="item in hidden" :key="item.key" :label="item.title" :ariaLabel="t('Restore focus: {name}', { name: item.title })"
          :title="`${names.get(item.projectId)} · ${item.title}`" @select="change(item, { hidden: false })">
          <template #meta>{{ t('Restore') }}</template>
        </TreeRow>
      </template>
    </section>
    <template v-if="!sections.length && hasFeedback">
      <button type="button" :aria-expanded="!!panel" @click="openPanel">{{ t('Attention feedback') }}</button>
      <AttentionFeedback v-if="activePanel" :key="panel" :store="activePanel" :project="panel" :projects="projects"
        @select="panel = $event" @reset="reset" @close="panel = ''" />
    </template>
    <p v-if="feedbackError" role="status">{{ t('Attention feedback is unavailable. Check local storage or clear feedback.') }}</p>
    <p v-if="failed" role="status">{{ t('Focus changes could not be saved on this device.') }}</p>
  </div>
</template>

<script setup lang="ts">
import { userStorage } from '../team.ts'

import { computed, onScopeDispose, reactive, ref, shallowReactive, watch } from 'vue'
import { hostBase, sessionKey } from '../api-url.ts'
import { readAttention, attentionPreferences, type AttentionPreference } from '../attention-reader.ts'
import { localFocus, rankAttention, resumeChats, type AttentionDirection } from '../sidebar-attention.ts'
import { unreadReplies } from '../reply-reads.ts'
import { useCatalogVisibility } from '../resources/catalog-visibility.ts'
import { useProjectLiveState } from '../composables/useProjectLiveState.ts'
import type { ProjectRecord } from '../projects.ts'
import { i18n, t } from '../i18n.ts'
import { formatSidebarActivity } from '../sidebar-chat-time.ts'
import { useCatalogResourceStore } from '../stores/catalog.ts'
import { requireResourcePinia } from '../stores/app.ts'
import { useLiveClientPool } from '../composables/useLiveClient.ts'
import type { SidebarSession } from '../folders-sidebar.ts'
import FolderSessionList from './FolderSessionList.vue'
import FocusEditButton from './FocusEditButton.vue'
import HoverInfo from './HoverInfo.vue'
import AttentionRating from './AttentionRating.vue'
import AttentionFeedback from './AttentionFeedback.vue'
import { useAttentionFeedback, type Recommendation } from '../use-attention-feedback.ts'
import TreeRow from './TreeRow.vue'
import UiInput from './UiInput.vue'

const props = defineProps<{ apiBase: string; projects: ProjectRecord[]; selectedProjectId: string; selectedSessionId: string }>()
const emit = defineEmits<{ select: [projectId: string, sessionId: string, automationId?: string] }>()
const owner = useProjectLiveState()
const catalog = useCatalogResourceStore(requireResourcePinia()).owner
const pool = useLiveClientPool()
const names = computed(() => new Map(props.projects.map(p => [p.id, p.name])))
const readers = shallowReactive(new Map<string, ReturnType<typeof readAttention>>())
const enabled = useCatalogVisibility(() => true)
const now = ref(Date.now())
const { stores, panel, activePanel, prompt, show, suggest, exposure: vExposure, navigate, reset, openPanel, error: feedbackError } = useAttentionFeedback(props, () => now.value)
const hasFeedback = computed(() => !!panel.value || feedbackError.value || [...stores.values()].some(s => s.data.enabled || Object.keys(s.data.days).length > 0))
function isRatedRow(item: AttentionDirection): item is Recommendation {
  return 'source' in item && (item.source === 'recent' || item.source === 'suggestions')
}
function recommendation(item: AttentionDirection) { return isRatedRow(item) ? item : undefined }
function select(item: AttentionDirection, session: string) {
  navigate(recommendation(item), session)
  emit('select', item.projectId, session)
}
function toggleGroup(item: AttentionDirection) {
  const open = !expanded(item)
  disclosure.set(item.key, open)
  if (open && isRatedRow(item)) suggest(item)
  else prompt.value = ''
}
const storageKey = `shadow:attention:v1:${hostBase(props.apiBase)}` // component keyed by host
const failed = ref(false)
const preferences = shallowReactive(new Map<string, AttentionPreference>())
try { for (const [key, pref] of attentionPreferences(userStorage().getItem(storageKey))) preferences.set(key, pref) }
catch { failed.value = true }
watch([enabled, names], ([active, projects], _, cleanup) => {
  for (const [id, reader] of readers) if (!active || !projects.has(id)) { reader.dispose(); readers.delete(id) }
  if (!active) return
  for (const id of projects.keys()) if (!readers.has(id)) readers.set(id, readAttention(owner, props.apiBase, id, catalog, pool))
  now.value = Date.now()
  const timer = setInterval(() => { now.value = Date.now() }, 15_000)
  cleanup(() => clearInterval(timer))
}, { immediate: true })
onScopeDispose(() => { for (const reader of readers.values()) reader.dispose() })
const waiting = computed(() => props.projects.flatMap(project => (readers.get(project.id)?.waiting.value ?? []).map(chat => ({ project, chat }))))
const chats = computed(() => new Map([...readers].map(([id, reader]) => [id, reader.chats.value])))
const local = computed(() => localFocus(chats.value, preferences))
const pins = computed(() => local.value.filter(item => item.pinned && !item.hidden))
const recent = computed(() => {
  const omit = new Set(waiting.value.map(({ project, chat }) => sessionKey({ projectId: project.id, sessionId: chat.sessionId })))
  // Only a direct pin replaces its shortcut. Collapsed groups and suggestions
  // must never absorb the user's most recent chat or reduce the four slots.
  for (const item of pins.value) if (item.id.startsWith('chat:')) omit.add(sessionKey({ projectId: item.projectId, sessionId: item.sessionIds[0]! }))
  const rows = [...chats.value].flatMap(([projectId, entries]) => [...entries.values()].flatMap(chat => {
    const { sessionId, lastUserMessageAt, label } = chat
    if (omit.has(sessionKey({ projectId, sessionId }))) return []
    const latestUnreadAt = [...unreadReplies(chat).keys()].at(-1)
    return [{ projectId, sessionId, label, lastUserMessageAt, latestUnreadAt }]
  }))
  const automations = [...readers.values()].flatMap(reader => reader.automations.value)
  const list = resumeChats([...rows, ...automations], Math.max(now.value, Date.now()))
  // Search may have opened a much older conversation, including legacy records.
  const current = rows.find(row => isCurrent(row.projectId, row.sessionId))
  const appended = current && !list.includes(current) ? current : undefined
  if (appended) list.push(appended)
  return list.map(row => {
    if ('jobId' in row) return row
    const { projectId, sessionId, label } = row
    return { ...directChat(projectId, sessionId, label), source: row === appended ? undefined : 'recent' as const }
  })
})
function directChat(projectId: string, sessionId: string, title: string): AttentionDirection {
  const id = `chat:${sessionId}`
  return { key: JSON.stringify([projectId, id]), id, projectId, sessionIds: [sessionId], title, purpose: '', pinned: false, hidden: false }
}
const ranked = computed(() => rankAttention([...readers.values()].map(reader => {
  const input = reader.input.value
  return { ...input, directions: input.directions.filter(d => !preferences.get(JSON.stringify([input.projectId, d.id]))?.saved) }
}), preferences, Math.max(now.value, Date.now())))
// Legacy pins stored only a direction ID. Capture their first resolvable membership.
watch(ranked, items => {
  for (const item of items) if (item.pinned && !preferences.get(item.key)?.saved) change(item, { pinned: true }, true)
})
const suggestions = computed(() => ranked.value.filter(item => !item.pinned && !item.hidden).map(item => ({ ...item, source: 'suggestions' as const })))
const feedbackSection = computed(() => recent.value.length ? 'recent' : suggestions.value.length ? 'suggestions' : 'pins')
const hidden = computed(() => [...local.value, ...ranked.value].filter(item => item.hidden))
const suggesting = ref(false)
const sections = computed(() => [
  { kind: 'pins', items: pins.value },
  { kind: 'recent', items: recent.value },
  { kind: 'suggestions', items: suggesting.value ? suggestions.value : [] },
].filter(group => group.kind === 'suggestions' ? suggestions.value.length : group.items.length || (group.kind === 'pins' && hidden.value.length)))
const reveal = ref(false)
const editing = ref('')
const draft = ref('')
const disclosure = reactive(new Map<string, boolean>())
const showAll = reactive(new Set<string>())
const collapsed = new Set<string>()
function conversationRows(projectId: string, ids: string[], title?: string) {
  const reader = readers.get(projectId)!
  const sessions = ids.flatMap(id => {
    const chat = reader.chats.value.get(id)
    if (!chat) return []
    // A local pin alias changes the displayed name only, never the session catalog.
    return [title && title !== chat.label ? { ...chat, title, label: title } : chat]
  })
  return {
    sessions, collapsed, allowDelete: false, pinProject: projectId, projectLabel: names.value.get(projectId),
    activeSessionId: props.selectedProjectId === projectId ? props.selectedSessionId : '',
    stages: reader.stages.value, executionsByOwner: reader.executions.value,
    sessionMetadata: (chat: SidebarSession) => reader.metadata(chat, now.value),
  }
}
function isCurrent(project: string, id: string) { return project === props.selectedProjectId && id === props.selectedSessionId }
function expanded(item: AttentionDirection) {
  if (item.id.startsWith('chat:')) return false
  return disclosure.get(item.key) ?? item.sessionIds.some(id => isCurrent(item.projectId, id))
}
function children(item: AttentionDirection) {
  if (showAll.has(item.key)) return item.sessionIds
  const ids = item.sessionIds.slice(0, 3)
  const current = item.sessionIds.find(id => isCurrent(item.projectId, id))
  if (current && !ids.includes(current)) ids[2] = current
  return ids
}
function edit(item: AttentionDirection) {
  editing.value = editing.value === item.key ? '' : item.key
  draft.value = item.title
}
// Resolve against Attention's live inventory, even for older chats outside
// the four recommended shortcuts. Missing or ineligible chats have no action.
function pinned(projectId: string, sessionId: string) {
  if (!chats.value.get(projectId)?.has(sessionId)) return undefined
  const pref = preferences.get(JSON.stringify([projectId, `chat:${sessionId}`]))
  return !!pref?.pinned && !pref.hidden
}
function togglePin(projectId: string, sessionId: string) {
  const current = pinned(projectId, sessionId)
  if (current === undefined) return
  const chat = chats.value.get(projectId)?.get(sessionId)
  if (chat) change(directChat(projectId, sessionId, chat.label), { pinned: !current, hidden: false })
}
defineExpose({ pinned, togglePin })
function change(item: AttentionDirection, patch: AttentionPreference, migration = false) {
  if (editing.value === item.key) editing.value = ''
  const pref = { ...preferences.get(item.key), ...patch }
  if (patch.pinned && !item.id.startsWith('chat:')) pref.saved = { name: item.title, ids: [...item.sessionIds] }
  if (patch.pinned === false) delete pref.saved
  if (!pref.pinned && !pref.hidden && !pref.title) preferences.delete(item.key)
  else preferences.set(item.key, pref)
  try { userStorage().setItem(storageKey, JSON.stringify([...preferences])); failed.value = false }
  catch { failed.value = true; return }
  if (migration) return
  const store = stores.get(item.projectId)
  if (patch.pinned !== undefined) store?.correct(patch.pinned ? 'pin' : 'unpin')
  else if (patch.hidden !== undefined) store?.correct(patch.hidden ? 'hide' : 'restore')
  else if (patch.title !== item.title) store?.correct('rename')
}
</script>

<style scoped>
.attention { --tree-row-height: var(--sidebar-row-height); --tree-indent: var(--sidebar-indent); --tree-gap: var(--sidebar-heading-gap); --tree-icon-gap: var(--sidebar-icon-gap); --tree-row-inset: var(--sidebar-row-inset); --tree-disclosure: var(--sidebar-disclosure); flex: none; padding: 0 var(--sidebar-gutter) var(--sidebar-group-gap); border-bottom: 1px solid var(--c-border-soft); }
section + section { margin-top: var(--sidebar-group-gap); }
h2 { margin: 0 0 var(--sidebar-heading-gap); display: flex; align-items: center; gap: var(--sidebar-icon-gap); padding-left: var(--sidebar-gutter); font-size: 12px; line-height: 24px; color: var(--c-text-secondary); font-weight: 500; }
h2 button, .feedback-control { margin-left: auto; }
.feedback-toggle { display: grid; place-items: center; min-width: var(--sidebar-action-size); }
.feedback-toggle[aria-expanded=true] { background: var(--c-selection-bg); color: var(--c-primary); }
.suggestion-toggle { margin: 0; display: flex; align-items: center; gap: 6px; padding-left: 0; width: 100%; }
.suggestion-toggle span { width: 12px; height: 12px; }
button { color: var(--c-text-secondary); font: inherit; font-size: 12px; min-height: var(--sidebar-action-size); border: none; background: transparent; padding: 0 6px; cursor: pointer; }
button:hover { color: var(--c-text); background: var(--c-bg-muted); }
button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
.project-name { max-width: min(62px, 12vw); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
form { margin: 2px var(--sidebar-row-inset) 6px var(--sidebar-disclosure); }
form input { width: 100%; }
.actions { display: flex; flex-wrap: wrap; }
.more { margin-left: calc(var(--sidebar-indent) + var(--sidebar-disclosure)); }
p { color: var(--c-error); font-size: 12px; }
@media (max-width: 700px), (pointer: coarse) { button { min-height: 44px; } }
</style>
