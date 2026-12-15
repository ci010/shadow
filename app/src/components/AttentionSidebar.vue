<template>
  <div v-if="waiting.length || directions.length || recent.length" class="attention">
    <section v-if="waiting.length">
      <h2>{{ t('Needs your reply') }} <span>{{ waiting.length }}</span></h2>
      <TreeRow v-for="{ project, chat } in waiting" :key="sessionKey({ projectId: project.id, sessionId: chat.sessionId })"
        :label="chat.label" :title="`${project.name} · ${chat.label}`" :selected="isCurrent(project.id, chat.sessionId)"
        :current="isCurrent(project.id, chat.sessionId) ? 'page' : undefined" @select="emit('select', project.id, chat.sessionId)">
        <template #icon><span class="i-lucide-message-circle-question reply" /></template>
        <template #meta><span class="project-name">{{ project.name }}</span></template>
      </TreeRow>
    </section>
    <section v-if="directions.length">
      <h2>{{ t('In focus') }}
        <button v-if="hidden.length" type="button" :aria-expanded="reveal" @click="reveal = !reveal">{{ t('Hidden ({count})', { count: hidden.length }) }}</button>
      </h2>
      <template v-for="item in visible" :key="item.key">
        <TreeRow :label="item.title" :title="`${names.get(item.projectId)} · ${item.title}\n${item.purpose}`"
          :expanded="item.id.startsWith('chat:') ? undefined : expanded(item)" :ariaLabel="`${names.get(item.projectId)} · ${item.title}`"
          :selected="item.id.startsWith('chat:') && isCurrent(item.projectId, item.sessionIds[0]!)" @select="toggle(item)">
          <template v-if="item.pinned" #icon><span class="i-lucide-pin" /></template>
          <template #meta><span class="project-name">{{ names.get(item.projectId) }}</span></template>
          <template #actions>
            <HoverInfo :text="t('Edit focus on this device')"><template #default="{ triggerProps }">
              <button type="button" class="edit" v-bind="triggerProps" :aria-label="t('Edit focus: {name}', { name: item.title })"
                :aria-expanded="editing === item.key" @click="edit(item)"><span class="i-lucide-ellipsis w-4 h-4" aria-hidden="true" /></button>
            </template></HoverInfo>
          </template>
        </TreeRow>
        <form v-if="editing === item.key" @submit.prevent="change(item, { title: draft.trim() || undefined })" @keydown.esc.stop.prevent="editing = ''">
          <UiInput v-model="draft" :aria-label="t('Focus name')" maxlength="160" autocomplete="off" />
          <div class="actions">
            <button type="submit">{{ t('Save') }}</button>
            <button type="button" @click="change(item, { pinned: !item.pinned })">{{ item.pinned ? t('Unpin') : t('Keep in focus') }}</button>
            <button type="button" @click="change(item, { hidden: true })">{{ t('Hide focus') }}</button>
            <button type="button" @click="editing = ''">{{ t('Cancel') }}</button>
          </div>
        </form>
        <template v-if="expanded(item)">
          <TreeRow v-for="id in children(item)" :key="id" :depth="1" :label="label(item.projectId, id)" :selected="isCurrent(item.projectId, id)"
            :current="isCurrent(item.projectId, id) ? 'page' : undefined" @select="emit('select', item.projectId, id)" />
          <button v-if="item.sessionIds.length > 3" type="button" class="more" :aria-expanded="showAll.has(item.key)" @click="showAll.has(item.key) ? showAll.delete(item.key) : showAll.add(item.key)">
            {{ showAll.has(item.key) ? t('Show fewer conversations') : t('Show all {count} conversations', { count: item.sessionIds.length }) }}
          </button>
        </template>
      </template>
      <template v-if="reveal">
        <TreeRow v-for="item in hidden" :key="item.key" :label="item.title" :ariaLabel="t('Restore focus: {name}', { name: item.title })"
          :title="`${names.get(item.projectId)} · ${item.title}`" @select="change(item, { hidden: false })">
          <template #meta>{{ t('Restore') }}</template>
        </TreeRow>
      </template>
    </section>
    <section v-if="recent.length">
      <h2>{{ t('Pick up a conversation') }}</h2>
      <TreeRow v-for="row in recent" :key="sessionKey(row)" :label="row.label" :title="`${names.get(row.projectId)} · ${row.label}`"
        :selected="isCurrent(row.projectId, row.sessionId)" :current="isCurrent(row.projectId, row.sessionId) ? 'page' : undefined"
        @select="emit('select', row.projectId, row.sessionId)">
        <template #meta><span class="project-name">{{ names.get(row.projectId) }}</span></template>
        <template #actions>
          <HoverInfo :text="t('Keep in focus')"><template #default="{ triggerProps }">
            <button type="button" class="edit" v-bind="triggerProps" :aria-label="t('Keep in focus')" @click="pinChat(row)"><span class="i-lucide-pin w-4 h-4" aria-hidden="true" /></button>
          </template></HoverInfo>
        </template>
      </TreeRow>
    </section>
    <p v-if="failed" role="status">{{ t('Focus changes could not be saved on this device.') }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, reactive, ref, shallowReactive, watch } from 'vue'
import { hostBase, sessionKey } from '../api-url.ts'
import { readAttention, attentionPreferences, type AttentionPreference } from '../attention-reader.ts'
import { rankAttention, resumeChats, type AttentionDirection } from '../sidebar-attention.ts'
import { useCatalogVisibility } from '../resources/catalog-visibility.ts'
import { useProjectLiveState } from '../composables/useProjectLiveState.ts'
import type { ProjectRecord } from '../projects.ts'
import { t } from '../i18n.ts'
import TreeRow from './TreeRow.vue'
import HoverInfo from './HoverInfo.vue'
import UiInput from './UiInput.vue'

const props = defineProps<{ apiBase: string; projects: ProjectRecord[]; selectedProjectId: string; selectedSessionId: string }>()
const emit = defineEmits<{ select: [projectId: string, sessionId: string] }>()
const owner = useProjectLiveState()
const names = computed(() => new Map(props.projects.map(p => [p.id, p.name])))
const readers = shallowReactive(new Map<string, ReturnType<typeof readAttention>>())
const enabled = useCatalogVisibility(() => true)
const now = ref(Date.now())
const storageKey = `shadow:attention:v1:${hostBase(props.apiBase)}` // component keyed by host
const failed = ref(false)
const preferences = shallowReactive(new Map<string, AttentionPreference>())
try { for (const [key, pref] of attentionPreferences(localStorage.getItem(storageKey))) preferences.set(key, pref) }
catch { failed.value = true }
watch([enabled, names], ([active, projects], _, cleanup) => {
  for (const [id, reader] of readers) if (!active || !projects.has(id)) { reader.dispose(); readers.delete(id) }
  if (!active) return
  for (const id of projects.keys()) if (!readers.has(id)) readers.set(id, readAttention(owner, props.apiBase, id))
  now.value = Date.now()
  const timer = setInterval(() => { now.value = Date.now() }, 60_000)
  cleanup(() => clearInterval(timer))
}, { immediate: true })
onScopeDispose(() => { for (const reader of readers.values()) reader.dispose() })
const waiting = computed(() => props.projects.flatMap(project => (readers.get(project.id)?.waiting.value ?? []).map(chat => ({ project, chat }))))
function chatKey(projectId: string, sessionId: string) { return JSON.stringify([projectId, `chat:${sessionId}`]) }
const inputs = computed(() => [...readers.values()].map(reader => {
  const { projectId, eligible, directions } = reader.input.value
  const manual = [...reader.chats.value.values()].flatMap(chat => {
    const pref = preferences.get(chatKey(projectId, chat.sessionId))
    if (!chat.lastUserMessageAt || !(pref?.pinned || pref?.hidden)) return []
    return [{ id: `chat:${chat.sessionId}`, title: chat.label, purpose: chat.focus ?? '',
      members: [{ sessionId: chat.sessionId, at: chat.lastUserMessageAt, days: 1 }] }]
  })
  return { projectId, eligible, directions: [...manual, ...directions] }
}))
const directions = computed(() => rankAttention(inputs.value, preferences, Math.max(now.value, Date.now())))
const recent = computed(() => {
  const omit = new Set(waiting.value.map(({ project, chat }) => sessionKey({ projectId: project.id, sessionId: chat.sessionId })))
  // Hiding a suggested theme is not a request to forget recent user input.
  for (const item of visible.value) for (const sessionId of item.sessionIds) omit.add(sessionKey({ projectId: item.projectId, sessionId }))
  const rows = [...readers].flatMap(([projectId, reader]) => [...reader.chats.value.values()].flatMap(chat => {
    const { sessionId, lastUserMessageAt, label } = chat
    return !lastUserMessageAt || omit.has(sessionKey({ projectId, sessionId })) ? [] : [{ projectId, sessionId, label, lastUserMessageAt }]
  }))
  return resumeChats(rows, Math.max(now.value, Date.now()), visible.value.length ? 2 : 4)
})
function pinChat(row: { projectId: string; sessionId: string }) {
  change({ key: chatKey(row.projectId, row.sessionId) }, { pinned: true, hidden: false })
}
const visible = computed(() => directions.value.filter(d => !d.hidden))
const hidden = computed(() => directions.value.filter(d => d.hidden))
const reveal = ref(false)
const editing = ref('')
const draft = ref('')
const disclosure = reactive(new Map<string, boolean>())
const showAll = reactive(new Set<string>())
function label(project: string, id: string) { return readers.get(project)?.chats.value.get(id)?.label ?? '' }
function isCurrent(project: string, id: string) { return project === props.selectedProjectId && id === props.selectedSessionId }
function expanded(item: AttentionDirection) {
  if (item.id.startsWith('chat:')) return false
  return disclosure.get(item.key) ?? item.sessionIds.some(id => isCurrent(item.projectId, id))
}
function toggle(item: AttentionDirection) {
  if (item.id.startsWith('chat:')) emit('select', item.projectId, item.sessionIds[0]!)
  else disclosure.set(item.key, !expanded(item))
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
function change(item: Pick<AttentionDirection, 'key'>, patch: AttentionPreference) {
  editing.value = ''
  preferences.set(item.key, { ...preferences.get(item.key), ...patch })
  try { localStorage.setItem(storageKey, JSON.stringify([...preferences])); failed.value = false }
  catch { failed.value = true }
}
</script>

<style scoped>
.attention { --tree-row-height: var(--sidebar-row-height); --tree-indent: var(--sidebar-indent); --tree-row-inset: var(--sidebar-row-inset); --tree-disclosure: var(--sidebar-disclosure); flex: none; padding: 0 var(--sidebar-gutter) var(--sidebar-group-gap); border-bottom: 1px solid var(--c-border-soft); }
section + section { margin-top: var(--sidebar-group-gap); }
h2 { margin: 0; display: flex; align-items: center; gap: 6px; padding-left: var(--sidebar-row-inset); font-size: 12px; line-height: 24px; color: var(--c-text-secondary); font-weight: 500; }
h2 button { margin-left: auto; }
button { color: var(--c-text-secondary); font: inherit; font-size: 12px; min-height: var(--sidebar-action-size); border: none; background: transparent; padding: 0 6px; cursor: pointer; }
button:hover { color: var(--c-text); background: var(--c-bg-muted); }
button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
.edit { width: var(--sidebar-action-size); display: grid; place-items: center; }
.reply { color: var(--c-primary); }
.project-name { max-width: min(62px, 12vw); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
form { margin: 2px var(--sidebar-row-inset) 6px var(--sidebar-disclosure); }
form input { width: 100%; }
.actions { display: flex; flex-wrap: wrap; }
.more { margin-left: calc(var(--sidebar-indent) + var(--sidebar-disclosure)); }
p { color: var(--c-error); font-size: 12px; }
@media (max-width: 700px), (pointer: coarse) { button { min-height: 44px; } }
</style>
