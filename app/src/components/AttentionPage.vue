<template>
  <main class="attention-page" :aria-label="t('Attention canvas')" @keydown.esc="escape">
    <div class="brief-paper" :class="{ inspecting: !!current }" :inert="!!current && (expanded || narrow)">
      <div class="brief-toolbar">
        <h1>{{ t('Attention canvas') }}</h1>
        <span class="brief-date">{{ date }}</span>
        <UiSelect class="section-menu" v-model="section" :aria-label="t('Filter items')">
          <option value="">{{ t('Overview') }}</option>
          <option v-for="{ kind, items } in groups" :key="kind" :value="kind">{{ labels[kind] }} · {{ items.length }}</option>
        </UiSelect>
        <div class="brief-controls">
          <UiSelect v-if="projects.length > 1" class="project-menu" v-model="filter" :aria-label="t('Project')">
            <option value="">{{ t('All projects') }}</option>
            <option v-for="p in projects" :key="p.id" :value="p.id">{{ p.name }}</option>
          </UiSelect>
          <HoverInfo :text="t('Search updates')" v-slot="{ triggerProps }">
            <button v-bind="triggerProps" :aria-label="t('Search updates')" :aria-expanded="searching" @click="toggleSearch"><span class="i-lucide-search" aria-hidden="true" /></button>
          </HoverInfo>
          <HoverInfo :text="t('Only following')" v-slot="{ triggerProps }">
            <button v-bind="triggerProps" :aria-label="t('Only following')" :aria-pressed="onlyFollowing" @click="onlyFollowing = !onlyFollowing">
              <span :class="onlyFollowing ? 'i-lucide-bookmark-check' : 'i-lucide-bookmark'" aria-hidden="true" />
            </button>
          </HoverInfo>
          <HoverInfo :text="t('Refresh')" v-slot="{ triggerProps }">
            <button v-bind="triggerProps" class="btn" :disabled="loading" :aria-label="t('Refresh')" @click="refresh"><span class="i-lucide-refresh-cw" aria-hidden="true" /></button>
          </HoverInfo>
        </div>
      </div>
      <input v-if="searching" ref="searchBox" v-model="query" type="search" :placeholder="t('Search updates')" :aria-label="t('Search updates')" @keydown.esc.prevent="toggleSearch" />
      <div v-if="catalogError || failed.length || saveError || layoutError || detached.length || (followError && !current)" class="notices">
      <p v-if="catalogError" role="alert" class="problem">{{ t('Could not load projects.') }} <button class="quiet" @click="emit('retry')">{{ t('Retry') }}</button></p>
      <p v-for="p in failed" :key="p.id" role="alert" class="problem">{{ p.name }} · {{ t('Could not load updates.') }}
        <button class="quiet" @click="readers.get(p.id)?.refresh()">{{ t('Retry') }}</button>
      </p>
      <p v-if="saveError" role="alert" class="problem">{{ t('Preferences could not be saved on this device.') }}</p>
      <p v-if="followError && !current" role="alert" class="problem">{{ t('The draft could not be added. Your text is still here.') }}</p>
      <div v-for="lost in detached" :key="lost.key" class="follow-form detached-draft">
        <label>{{ lost.project }} · {{ t('This item is no longer listed. Copy your draft before closing.') }}
          <textarea readonly rows="3" :value="lost.text" />
        </label>
        <button type="button" class="quiet" :disabled="sending" @click="drafts.delete(lost.key)">{{ t('Discard draft') }}</button>
      </div>
      <p v-if="layoutError" class="problem" role="alert">{{ t('Canvas positions could not be saved.') }}</p>
      </div>
      <div class="canvas-shell">
        <AttentionCanvas ref="canvas" :api-base="apiBase" :islands="islands" :selected="current?.item.key ?? ''" :anchor="anchor"
          :active="enabled" :scope="scope" :highlight="highlight" :busy="loading" :prefs="prefs" :drafts="drafts" :label="status"
          @select="inspect" @clear="close" @expand="item => inspect(item, true)" @step="step" />
        <p v-if="!rows.length && !detached.length && !failed.length && !catalogError" class="blank" role="status">{{ loading ? t('Loading...') : scope ? t('No matching items') : groups.length ? t('Nothing new right now. You can revisit earlier items.') : t('Your recent conversations and follow-up notes will appear here.') }}</p>
        <div v-if="!current && (rows.length || pendingDrafts.length || scope)" class="navigation">
          <button v-if="pendingDrafts.length" class="draft-jump" @click="resumeDraft">{{ t('Draft') }} · {{ pendingDrafts.length }}</button>
          <button v-if="changes.length" class="jump" @click="jump"><span class="i-lucide-scan-eye" aria-hidden="true" />{{ t('Jump to update') }} · {{ changes.length }}</button>
          <button v-if="scope" @click="clearFilters">{{ t('Clear filters') }}</button>
          <button v-else-if="rows.length" @click="resetLayout"><span class="i-lucide-layout-grid" aria-hidden="true" />{{ t('Restore layout') }}</button>
        </div>
        <p v-if="partial && !current" class="coverage">{{ t('Some older or unavailable items are omitted.') }}</p>
      </div>
    </div>
    <AttentionInspector v-if="current" ref="inspector" :key="current.item.key" :item="current.item" :kind="current.kind" :pref="pref(current.item)"
      :draft="draft" :expanded="expanded" :sending="sending" :follow-error="followError" :status="status(current.item)"
      :prior-status="pref(current.item).priorState ? status(current.item, pref(current.item).priorState) : undefined"
      :at="current.item.at ? time(current.item.at) : ''" :class="{ fullscreen: expanded }"
      @close="close" @expand="expand" @open="target => open(current!.item, target)" @save="patch => save(current!.item, patch)"
      @defer="defer(current.item)" @submit="submit(current.item)" @cancel="closeDraft" @begin="begin(current.item)" />
  </main>
</template>

<script setup lang="ts">
import { computed, nextTick, onScopeDispose, reactive, ref, shallowReactive, shallowRef, watch } from 'vue'
import { formatDateTime, t } from '../i18n.ts'
import { createSnapshot } from '../project-live-state.ts'
import { useProjectLiveState } from '../composables/useProjectLiveState.ts'
import { useCatalogVisibility } from '../resources/catalog-visibility.ts'
import { isRecord } from '../folders-sidebar.ts'
import { affectsSessionResource } from '../session-invalidation.ts'
import { entriesFor, entryKey, groupEntries, loadBrief, parseChoices, preferenceKey, sections,
  type Choice, type Entry, type FollowUp, type Section } from '../attention-brief.ts'
import type { ProjectRecord } from '../projects.ts'
import UiSelect from './UiSelect.vue'
import HoverInfo from './HoverInfo.vue'
import AttentionCanvas from './AttentionCanvas.vue'
import AttentionInspector from './AttentionInspector.vue'
import { arrange, encodePlaces, layoutKey, parsePlaces } from '../attention-canvas.ts'

const props = defineProps<{ apiBase: string; projects: ProjectRecord[]; active: boolean; catalogError?: boolean; followUp: FollowUp }>()
const emit = defineEmits<{ retry: []; open: [projectId: string, sessionId: string, automationId?: string] }>()
const owner = useProjectLiveState()
const enabled = useCatalogVisibility(() => props.active && !props.catalogError)
const now = ref(Date.now()), filter = ref(''), query = ref(''), onlyFollowing = ref(false)
const partial = computed(() => selected.value.some(p => readers.get(p.id)?.snapshot.state.value?.partial))
const failed = computed(() => selected.value.filter(p => readers.get(p.id)?.failed.value))
const loading = computed(() => selected.value.some(p => readers.get(p.id)?.snapshot.state.loading))
const selected = computed(() => props.projects.filter(p => !filter.value || p.id === filter.value))
const date = computed(() => formatDateTime(now.value, { month: 'long', day: 'numeric', weekday: 'long' }))
function time(at: string) { return formatDateTime(at, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }
const labels = computed(() => ({ needs: t('Needs a response'), updates: t('Recent updates'), current: t('In motion'), earlier: t('Earlier and reviewed'), later: t('Snoozed') }))
const searchBox = ref<HTMLInputElement>()
const searching = ref(false)
function toggleSearch() {
  searching.value = !searching.value
  if (searching.value) void nextTick(() => searchBox.value?.focus())
  else query.value = ''
}
const section = ref<Section | ''>('')
const narrow = ref(false)
const canvas = ref<InstanceType<typeof AttentionCanvas>>()
const inspector = ref<InstanceType<typeof AttentionInspector>>()
const expanded = ref(false)
watch(canvas, (instance, _, cleanup) => {
  if (!instance) return
  const ro = new ResizeObserver(([entry]) => { if (entry?.contentRect.width) narrow.value = entry.contentRect.width < 740 })
  ro.observe(instance.$el)
  cleanup(() => ro.disconnect())
})
const prefs = reactive(new Map<string, Choice>())
const saveError = ref(false)
const pref = (item: Entry): Choice => prefs.get(item.key) ?? {}
const opened = ref('')
const sending = ref(false), followError = ref(false)
const drafts = reactive(new Map<string, { key: string; projectId: string; session: string; text: string; version: string }>())
const draft = computed(() => drafts.get(opened.value))
function openReader(id: string) {
  const base = props.apiBase
  const snapshot = createSnapshot(signal => loadBrief(base, id, signal), 350)
  const removed = ref(false)
  const lease = owner.acquireProject(base, id, {
    event: ({ payload }) => {
      // A question can be replaced while the same turn stays in 'waiting'.
      if (affectsSessionResource(payload, undefined, 'work') || (isRecord(payload) && payload.event === 'activity'
        && isRecord(payload.activity) && payload.activity.stage === 'waiting' && !payload.activity.waitingForCall)) snapshot.invalidate()
    },
    reset: reason => {
      if (reason === 'project-removed') removed.value = true
      if (reason === 'project-restored') removed.value = false
      if (removed.value) snapshot.pause()
      else if (reason !== 'subscription') snapshot.reset()
    },
  })
  const stop = watch(() => {
    const stages = lease.activity.state.value?.stages ?? {}
    return JSON.stringify(Object.keys(stages).filter(id => stages[id] === 'waiting').sort())
  }, () => { if (!removed.value) snapshot.invalidate() })
  void snapshot.read()
  const failed = computed(() => !!(removed.value || snapshot.state.error || lease.sessions.state.error))
  return { snapshot, failed, sessions: lease.sessions.state, refresh() { void snapshot.refresh(); if (lease.sessions.state.error) void lease.sessions.refresh() },
    dispose() { stop(); snapshot.dispose(); lease.release() } }
}
const readers = shallowReactive(new Map<string, ReturnType<typeof openReader>>())
function refresh() { for (const project of selected.value) readers.get(project.id)?.refresh() }
watch([enabled, () => props.projects.map(p => p.id)], ([active, ids], _, cleanup) => {
  if (!ids.includes(filter.value)) filter.value = ''
  for (const [id, reader] of readers) if (!active || !ids.includes(id)) { reader.dispose(); readers.delete(id) }
  for (const input of drafts.values()) if (!ids.includes(input.projectId)) drafts.delete(input.key)
  if (!active) return
  now.value = Date.now()
  for (const id of ids) if (!readers.has(id)) {
    try {
      for (const [key, value] of parseChoices(localStorage.getItem(preferenceKey(props.apiBase, id)))) prefs.set(entryKey(id, key), value)
    } catch { saveError.value = true }
    readers.set(id, openReader(id))
  }
  const timer = setInterval(() => { now.value = Date.now() }, 60_000)
  cleanup(() => clearInterval(timer))
}, { immediate: true })
onScopeDispose(() => { for (const reader of readers.values()) reader.dispose() })
const entries = computed(() => props.projects.flatMap(p => {
  const reader = readers.get(p.id), value = reader?.snapshot.state.value
  if (!reader || reader.failed.value || !value) return []
  return entriesFor(p, value, reader.sessions.value ?? [], now.value, key => {
    const choice = prefs.get(key)
    return !!drafts.get(key)?.text || !!choice?.following || !!choice?.seen || (choice?.until ?? 0) > now.value
  })
}))
// A topic can be replaced, split or aged out. Never guess a new destination
// from overlapping sources. Keep just the user's unsent text recoverable.
const detached = computed(() => {
  if (!enabled.value || !drafts.size) return []
  const present = new Set(entries.value.map(item => item.key))
  return [...drafts.values()].flatMap(input => {
    const project = selected.value.find(p => p.id === input.projectId)
    const reader = readers.get(input.projectId)
    if (!input.text || present.has(input.key) || !project || !reader?.snapshot.state.value || reader.failed.value || !reader.sessions.value) return []
    return [{ key: input.key, text: input.text, project: project.name }]
  })
})
const groups = computed(() => {
  const term = query.value.trim().toLocaleLowerCase()
  const list = entries.value.filter(item => (!filter.value || item.projectId === filter.value) && (!onlyFollowing.value || pref(item).following)
    && (!term || [item.title, item.markdown, item.project, item.group].some(value => value?.toLocaleLowerCase().includes(term))))
  const ranked = groupEntries(list, prefs, now.value)
  return sections.flatMap(kind => { const items = ranked.get(kind)!; return items.length ? [{ kind, items }] : [] })
})
const scope = computed(() => filter.value || section.value || query.value.trim() || onlyFollowing.value
  ? JSON.stringify([filter.value, section.value, query.value.trim(), onlyFollowing.value]) : '')
const rows = computed(() => groups.value.filter(({kind}) => section.value ? kind === section.value :
  query.value.trim() || onlyFollowing.value || (kind !== 'earlier' && kind !== 'later'))
  .flatMap(({kind, items}) => items.map(item => ({item, kind}))))
const current = computed(() => opened.value ? rows.value.find(row => row.item.key === opened.value) : undefined)
const changes = computed(() => rows.value.filter(({ item, kind }) => kind === 'needs' || kind === 'updates' || item.stale))
const cursor = ref(''), highlight = ref('')
const anchor = computed(() => rows.value.find(row => row.item.key === cursor.value)?.item.key ?? rows.value[0]?.item.key)
const layoutError = ref(false), key = layoutKey(props.apiBase)
const places = shallowRef(parsePlaces(null))
let saved = ''
try { saved = localStorage.getItem(key) ?? ''; places.value = parsePlaces(saved || null) } catch { layoutError.value = true }
const pendingDrafts = computed(() => entries.value.filter(item => drafts.get(item.key)?.text))
function resumeDraft() {
  const list = pendingDrafts.value
  const row = list[(list.findIndex(r => r.key === cursor.value) + 1) % list.length]
  if (!row) return
  clearFilters()
  void nextTick(() => {
    const kind = groups.value.find(group => group.items.some(i => i.key === row.key))?.kind
    if (kind === 'earlier' || kind === 'later') section.value = kind
    void nextTick(() => inspect(row))
  })
}
const layout = computed(() => {
  if (scope.value) return arrange(rows.value, parsePlaces(null))
  const unavailable = new Set(props.projects.filter(p => {
    const r = readers.get(p.id)
    return !r?.sessions.value || r.failed.value || !r.snapshot.state.value
  }).map(p => p.id))
  const visible = new Set(rows.value.map(r => r.item.key))
  const reserve = new Set(entries.value.filter(i => !visible.has(i.key)).map(i => i.key))
  if (unavailable.size) for (const key of places.value.cards.keys()) {
    if (unavailable.has(JSON.parse(key)[0])) reserve.add(key)
  }
  return arrange(rows.value, places.value, reserve)
})
const islands = computed(() => layout.value.islands)
// A temporary search, an inactive tab, or a failed Project must not discard a
// position. Preserve unavailable Projects until their next complete snapshot.
watch([layout, enabled, scope, loading], ([value, active, filtered, busy]) => {
  if (!active || filtered || busy || !value.islands.length) return
  const next = value.places
  const encoded = encodePlaces(next)
  if (saved === encoded) return
  saved = encoded
  places.value = next
  try { localStorage.setItem(key, saved) } catch { layoutError.value = true }
}, {flush:'post'})
function resetLayout() {
  places.value = parsePlaces(null); saved = ''; cursor.value = ''; highlight.value = ''
  void nextTick(() => canvas.value?.home())
}
function clearFilters() { filter.value = ''; section.value = ''; query.value = ''; onlyFollowing.value = false; searching.value = false }
watch([filter, onlyFollowing, query], () => { section.value = '' })
watch(scope, () => { cursor.value = ''; highlight.value = ''; close() })
watch(groups, groups => {
  if (enabled.value && !loading.value && section.value && !groups.some(group => group.kind === section.value)) section.value = ''
})
function jump() {
  const list = changes.value
  const row = list[(list.findIndex(row => row.item.key === cursor.value) + 1) % list.length]
  if (row) { highlight.value = cursor.value = row.item.key; canvas.value?.focusItem(cursor.value) }
}
function step(delta: number) {
  const list = rows.value
  const index = list.findIndex(r => r.item.key === (current.value?.item.key ?? anchor.value))
  const row = list[(index + delta + list.length) % list.length]
  if (row) inspect(row.item)
}
function close() {
  highlight.value = ''
  const previous = opened.value
  opened.value = ''; expanded.value = false; followError.value = false
  if (previous && !drafts.get(previous)?.text) drafts.delete(previous)
  if (previous) void nextTick(() => canvas.value?.restoreFocus(previous))
}
function expand() { expanded.value = !expanded.value; void nextTick(() => inspector.value?.focus()) }
function escape(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || !enabled.value) return
  if (current.value) { if (expanded.value) expand(); else close() }
  else if (searching.value) toggleSearch()
  else return
  event.preventDefault(); event.stopPropagation()
}
function inspect(item: Entry, full = false) {
  if (sending.value || !enabled.value || !rows.value.some(row => row.item.key === item.key)) return
  if (opened.value && opened.value !== item.key && !draft.value?.text) drafts.delete(opened.value)
  highlight.value = ''
  opened.value = cursor.value = item.key
  expanded.value = full; followError.value = false
  if (item.kind !== 'request' && item.destinations.length && !drafts.has(item.key)) begin(item, false)
  void nextTick(() => inspector.value?.focus())
}
function save(item: Entry, patch: Choice) {
  const value = { ...pref(item), ...patch }
  if ('seen' in patch) value.priorState = patch.seen ? item.state : undefined
  prefs.set(item.key, value)
  if (!rows.value.some(row => row.item.key === item.key)) close()
  try {
    const key = preferenceKey(props.apiBase, item.projectId)
    const records = parseChoices(localStorage.getItem(key))
    records.delete(item.id)
    if (value.seen || value.following || value.until) records.set(item.id, value)
    localStorage.setItem(key, JSON.stringify([...records].slice(-500)))
  } catch { saveError.value = true }
}
function defer(item: Entry) {
  const tomorrow = new Date(); tomorrow.setHours(24, 0, 0, 0)
  save(item, { until: (pref(item).until ?? 0) > now.value ? undefined : tomorrow.getTime(), seen: undefined })
}
function open(item: Entry, target = item.destinations[0]?.id ?? item.sessionIds[0]) {
  if (!enabled.value || !entries.value.some(e => e.key === item.key && e.version === item.version && e.sessionIds.includes(target))) return
  emit('open', item.projectId, target, item.jobId)
}
function closeDraft() { drafts.delete(opened.value); followError.value = false }
function begin(item: Entry, focus = true) {
  if (sending.value || !item.destinations[0] || item.kind === 'request') return
  if (!drafts.has(item.key)) drafts.set(item.key, { key:item.key, projectId:item.projectId, text:'', session:item.destinations[0].id, version:item.version })
  if (focus) void nextTick(() => inspector.value?.focusDraft())
}
async function submit(item: Entry) {
  const input = draft.value
  if (!enabled.value || sending.value || !input?.text.trim() || input.key !== item.key || input.version !== item.version
    || !item.destinations.some(d => d.id === input.session)) return
  sending.value = true
  const { session, text, key, version } = input
  try {
    // Revalidate this one Project only. An old item must not silently switch its target.
    const snapshot = readers.get(item.projectId)?.snapshot
    await snapshot?.refresh()
    if (!enabled.value || !snapshot || snapshot !== readers.get(item.projectId)?.snapshot || input !== draft.value || opened.value !== key
      || session !== input.session || text !== input.text || !entries.value.some(e => e.key === key && e.version === version && e.destinations.some(d => d.id === session))) return
    if (await props.followUp(item.projectId, session, text)) closeDraft()
    else followError.value = true
  } catch { followError.value = true }
  finally { sending.value = false }
}
function status(item: Entry, state = item.state) {
  if (item.kind === 'request') return t('Needs your reply')
  if (item.kind === 'automation') return t('Automation workflows')
  if (item.kind === 'chat') return t('Recently discussed')
  if (state === 'blocked') return t('Work blocked')
  if (state === 'reported_complete' || state === 'done') return t('Reported complete')
  if (state === 'completed') return t('Completed')
  if (state === 'planned' || state === 'pending') return t('Planned')
  return state === 'in_progress' ? t('In progress') : t('Unknown')
}
</script>

<style scoped>
.attention-page { flex:1; height:100%; width:100%; min-width:0; min-height:0; overflow:hidden; position:relative; container:attention / inline-size; background:var(--c-bg-card); color:var(--c-text); }
.brief-paper { display:flex; flex-direction:column; min-height:0; height:100%; }
.canvas-shell { flex:1; min-height:0; min-width:0; position:relative; isolation:isolate; }
.attention-page > .attention-inspector { position:absolute; top:0; right:0; z-index:9; border-left:1px solid var(--c-border); box-shadow:-4px 0 16px var(--c-shadow-softer); }
.attention-page > .attention-inspector.fullscreen { width:100%; border-left:none; }
.brief-toolbar, .brief-controls, .navigation, button { display:flex; align-items:center; gap:8px; min-width:0; }
.brief-toolbar { min-height:53px; padding:0 16px 0 21px; gap:14px; border-bottom:1px solid var(--c-border); }
h1 { font-size:16px; font-weight:600; white-space:nowrap; margin:0; }
.inspecting .brief-toolbar { margin-right:340px; }
.inspecting .brief-date { display:none; }
.inspecting .brief-controls { flex-shrink:0; }
.inspecting .notices, .inspecting > input { margin-right:340px; }
.brief-date { font-size:13px; white-space:nowrap; color:var(--c-text-secondary); }
.section-menu { margin-left:auto; max-width:24%; }
.project-menu { max-width:18cqi; }
.brief-toolbar .ui-select { border:0; min-width:0; padding:0 6px; background:none; color:var(--c-text); font-size:13px; }
.brief-toolbar .ui-select:hover, button:hover { background:var(--c-bg-muted); }
.brief-controls { gap:2px; }
.brief-controls button { display:grid; place-items:center; font-size:17px; width:34px; height:34px; min-height:0; padding:0; border:0; }
button { font:inherit; cursor:pointer; color:var(--c-text-secondary); padding:5px 9px; border:none; background:transparent; border-radius:0; }
button[aria-pressed=true], button[aria-expanded=true] { background:var(--c-selection-bg); color:var(--c-primary); }
button:focus-visible, input:focus-visible { outline:2px solid var(--c-primary); outline-offset:-2px; }
button:disabled { cursor:default; opacity:.6; }
input { background:var(--c-bg-input); border:none; color:var(--c-text); font:inherit; font-size:15px; border-bottom:1px solid var(--c-border); padding:10px 20px; }
.notices { max-height:32%; overflow:auto; flex:none; padding:6px 20px; font-size:13px; line-height:1.6; border-bottom:1px solid var(--c-border); overflow-wrap:anywhere; }
.notices p, .blank, .coverage { margin:0; }
.problem { color:var(--c-error); }
.notices button { display:inline-flex; color:var(--c-primary); }
.detached-draft textarea { display:block; width:100%; background:var(--c-bg-input); color:var(--c-text); font:inherit; border:1px solid var(--c-border); }
.blank { position:absolute; top:40%; left:10%; width:80%; text-align:center; color:var(--c-text-secondary); font-size:14px; pointer-events:none; }
.navigation { position:absolute; bottom:27px; left:18px; font-size:13px; gap:6px; }
.navigation button { background:var(--c-bg-card); border:1px solid var(--c-border); min-height:36px; }
.navigation button:hover { background:var(--c-bg-muted); }
.jump { color:var(--c-primary); }
.coverage { position:absolute; bottom:4px; right:12px; max-width:95%; color:var(--c-text-secondary); font-size:12px; background:var(--c-bg-soft); pointer-events:none; }
@container attention (width < 1160px) {
  .inspecting h1 { display:none; }
  .inspecting .section-menu { margin-left:0; max-width:34%; }
  .inspecting .brief-toolbar { justify-content:space-between; }
  .navigation { top:5px; left:10px; bottom:auto; font-size:12px; }
  .navigation button { min-height:32px; }
  .navigation { max-width:calc(100% - 20px); flex-wrap:wrap; gap:3px; }
  .coverage { top:3px; right:8px; bottom:auto; max-width:37%; text-align:right; }
}
@container attention (width < 740px) {
  .attention-page > .attention-inspector { width:100%; border-left:0; }
  h1, .brief-date { display:none; }
  .inspecting .brief-toolbar, .inspecting .notices, .inspecting > input { margin-right:0; }
  .brief-toolbar { gap:2px; justify-content:space-between; padding-inline:8px; }
  .section-menu { max-width:35%; margin-left:0; }
  .project-menu { max-width:30cqi; }
  .brief-controls { gap:0; }
  .brief-controls button, .navigation button, .notices button { min-height:44px; }
  .brief-controls button { width:44px; }
  input { font-size:16px; }
  .coverage { left:12px; right:auto; top:55px; max-width:90%; text-align:left; }
}
@media (pointer:coarse) { .brief-controls button { min-height:44px; width:44px; } }
</style>
