<template>
  <main class="attention-page" :aria-label="t('Attention')">
    <div class="brief-paper">
      <header class="brief-header">
        <div><div class="brief-date">{{ date }}</div><h1>{{ t('Attention') }}</h1></div>
        <div class="brief-controls">
          <UiSelect v-if="projects.length > 1" v-model="filter" :aria-label="t('Project')">
            <option value="">{{ t('All projects') }}</option>
            <option v-for="p in projects" :key="p.id" :value="p.id">{{ p.name }}</option>
          </UiSelect>
          <button type="button" class="btn btn-sm" :disabled="loading" @click="refresh">
            <span class="i-lucide-refresh-cw" aria-hidden="true" />{{ t('Refresh') }}
          </button>
        </div>
      </header>
      <div class="brief-toolbar">
        <label><span class="i-lucide-search" aria-hidden="true" /><input v-model="query" type="search" :placeholder="t('Search updates')" :aria-label="t('Search updates')" /></label>
        <button type="button" class="quiet" :aria-pressed="onlyFollowing" @click="onlyFollowing = !onlyFollowing">
          <span :class="onlyFollowing ? 'i-lucide-bookmark-check' : 'i-lucide-bookmark'" aria-hidden="true" />{{ t('Only following') }}
        </button>
      </div>
      <p v-if="catalogError" role="alert" class="problem">{{ t('Could not load projects.') }} <button class="quiet" @click="emit('retry')">{{ t('Retry') }}</button></p>
      <p v-for="p in failed" :key="p.id" role="alert" class="problem">{{ p.name }} · {{ t('Could not load updates.') }}
        <button class="quiet" @click="readers.get(p.id)?.refresh()">{{ t('Retry') }}</button>
      </p>
      <p v-if="saveError" role="alert" class="problem">{{ t('Preferences could not be saved on this device.') }}</p>
      <p v-if="followError" role="alert" class="problem">{{ t('The draft could not be added. Your text is still here.') }}</p>
      <div v-for="lost in detached" :key="lost.key" class="follow-form detached-draft">
        <label>{{ lost.project }} · {{ t('This item is no longer listed. Copy your draft before closing.') }}
          <textarea readonly rows="3" :value="lost.text" />
        </label>
        <button type="button" class="quiet" :disabled="sending" @click="drafts.delete(lost.key)">{{ t('Discard draft') }}</button>
      </div>
      <p v-if="!count && !detached.length && !failed.length && !catalogError" class="blank" role="status">{{ loading ? t('Loading...') : query || onlyFollowing ? t('No matching items') : t('Your recent conversations and follow-up notes will appear here.') }}</p>
      <section v-for="{kind, items} in groups" :key="kind" :class="['brief-section', kind]">
        <h2><button type="button" :aria-expanded="!folded(kind)" @click="fold[kind] = !folded(kind)">
          <span :class="folded(kind) ? 'i-lucide-chevron-right' : 'i-lucide-chevron-down'" aria-hidden="true" />
          {{ labels[kind] }} <span class="count">{{ items.length }}</span>
        </button></h2>
        <template v-if="!folded(kind)">
          <article v-for="item in items.slice(0, limits[kind] ?? 6)" :key="item.key" class="brief-item" :data-project-id="item.projectId" :class="{expanded: opened === item.key}">
            <div class="brief-meta">
              <span class="origin">{{ item.project }}</span>
              <span v-if="item.kind === 'work'" class="subject">{{ t('Follow-up note') }}</span>
              <span v-if="item.group" class="subject">{{ item.group }}</span>
              <time v-if="item.at" :datetime="item.at">{{ time(item.at) }}</time>
            </div>
            <button type="button" class="brief-title" :aria-expanded="opened === item.key" @click="toggle(item)">
              <span>{{ item.title }}</span><span :class="opened === item.key ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" aria-hidden="true" />
            </button>
            <div v-if="opened === item.key" class="brief-body" v-html="details(item.markdown)" />
            <p v-else-if="item.markdown" class="brief-preview">{{ preview(item.markdown) }}</p>
            <div class="context">
              <span class="status"><template v-if="pref(item).seen && pref(item).priorState && pref(item).priorState !== item.state">{{ status(item, pref(item).priorState) }} → </template>{{ status(item) }}</span>
              <span v-if="item.stale">{{ t('More recent activity in chat') }}</span>
              <span v-if="pref(item).seen && !seen(item)" class="changed">{{ t('Updated since review') }}</span>
              <span v-if="seen(item)">{{ t('Seen') }}</span>
            </div>
            <div class="brief-actions">
              <button v-if="item.kind === 'automation' || item.destinations.length" type="button" class="quiet brief-open" @click="open(item)">
                {{ item.kind === 'request' ? t('Answer in chat') : t('Open conversation') }}<span class="i-lucide-arrow-up-right" aria-hidden="true" />
              </button>
              <RouterLink v-if="item.workKey" class="quiet" :to="{name:'project-board',params:{projectId:item.projectId},query:{work:item.workKey}}">{{ t('Open note') }}</RouterLink>
              <template v-if="item.kind !== 'request'">
                <button v-if="item.destinations.length" class="quiet brief-follow" :aria-expanded="draft?.key === item.key" @click="begin(item)">{{ t('Follow up') }}</button>
                <button v-if="item.kind !== 'automation'" class="quiet" :aria-pressed="!!pref(item).following" @click="save(item, { following: !pref(item).following })">
                  <span :class="pref(item).following ? 'i-lucide-bookmark-check' : 'i-lucide-bookmark'" aria-hidden="true" />{{ pref(item).following ? t('Following') : t('Follow') }}
                </button>
                <button v-if="item.state !== 'blocked'" class="quiet brief-seen" @click="save(item, { seen: seen(item) ? undefined : item.version, until: undefined })">{{ seen(item) ? t('Mark as unread') : t('Mark as read') }}</button>
                <button v-if="opened === item.key || kind === 'later'" class="quiet" @click="defer(item)">{{ kind === 'later' ? t('Show now') : t('Remind me tomorrow') }}</button>
              </template>
            </div>
            <div v-if="opened === item.key && item.destinations.length > 1" class="origins">
              <button v-for="chat in item.destinations" :key="chat.id" class="quiet" @click="open(item, chat.id)">{{ chat.title }} ↗</button>
            </div>
            <form v-if="draft && draft.key === item.key" class="follow-form" @submit.prevent="submit(item)">
              <UiSelect v-if="item.destinations.length > 1 || !item.destinations.some(d => d.id === draft?.session)" :disabled="sending" v-model="draft.session" :aria-label="t('Choose a conversation')">
                <option v-if="!item.destinations.some(d => d.id === draft?.session)" disabled :value="draft.session">{{ t('Choose a conversation') }}</option>
                <option v-for="chat in item.destinations" :key="chat.id" :value="chat.id">{{ chat.title }}</option>
              </UiSelect>
              <textarea v-model="draft.text" rows="3" :disabled="sending" :aria-label="t('What would you like to follow up on?')" :placeholder="t('What would you like to follow up on?')" />
              <p v-if="item.version !== draft.version" role="alert">{{ t('This update changed. Check it before continuing.') }}
                <button type="button" class="quiet" :disabled="sending" @click="opened = item.key; draft.version = item.version">{{ t('Review') }}</button>
              </p>
              <div class="form-actions">
                <small>{{ t('Opens an editable draft. Nothing is sent automatically.') }}</small>
                <button type="button" class="quiet" :disabled="sending" @click="closeDraft">{{ t('Cancel') }}</button>
                <button type="submit" class="btn btn-primary" :disabled="sending || !draft.text.trim() || item.version !== draft.version || !item.destinations.some(d => d.id === draft?.session)">{{ t('Continue in chat') }}</button>
              </div>
            </form>
          </article>
          <button v-if="items.length > (limits[kind] ?? 6)" class="quiet more" @click="limits[kind] = (limits[kind] ?? 6) + 12">{{ t('Show more') }}</button>
        </template>
      </section>
      <p v-if="partial" class="coverage">{{ t('Some older or unavailable items are omitted.') }}</p>
    </div>
  </main>
</template>

<script setup lang="ts">
import { computed, nextTick, onScopeDispose, reactive, ref, shallowReactive, watch } from 'vue'
import { RouterLink } from 'vue-router'
import DOMPurify from 'dompurify'
import { createMarkdown } from '../markdown.ts'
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
const limits = reactive<Partial<Record<Section, number>>>({})
const fold = reactive<Partial<Record<Section, boolean>>>({})
const folded = (s: Section) => fold[s] ?? (!query.value.trim() && !onlyFollowing.value && (s === 'earlier' || s === 'later'))
const prefs = reactive(new Map<string, Choice>())
const saveError = ref(false)
const pref = (item: Entry): Choice => prefs.get(item.key) ?? {}
const seen = (item: Entry) => pref(item).seen === item.version
const opened = ref('')
const sending = ref(false), followError = ref(false)
const drafts = reactive(new Map<string, { key: string; projectId: string; session: string; text: string; version: string }>())
const editing = ref('')
const draft = computed(() => drafts.get(editing.value))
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
const entries = computed(() => selected.value.flatMap(p => {
  const reader = readers.get(p.id), value = reader?.snapshot.state.value
  if (!reader || reader.failed.value || !value) return []
  return entriesFor(p, value, reader.sessions.value ?? [], now.value, key => {
    const choice = prefs.get(key)
    return drafts.has(key) || !!choice?.following || !!choice?.seen || (choice?.until ?? 0) > now.value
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
  const list = entries.value.filter(item => (!onlyFollowing.value || pref(item).following)
    && (!term || [item.title, item.markdown, item.project, item.group].some(value => value?.toLocaleLowerCase().includes(term))))
  const ranked = groupEntries(list, prefs, now.value)
  return sections.flatMap(kind => { const items = ranked.get(kind)!; return items.length ? [{ kind, items }] : [] })
})
const count = computed(() => groups.value.reduce((n, g) => n + g.items.length, 0))
function save(item: Entry, patch: Choice) {
  const value = { ...pref(item), ...patch }
  if ('seen' in patch) value.priorState = patch.seen ? item.state : undefined
  prefs.set(item.key, value)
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
function toggle(item: Entry) { opened.value = opened.value === item.key ? '' : item.key }
function open(item: Entry, target = item.destinations[0]?.id ?? item.sessionIds[0]) {
  if (!enabled.value || !entries.value.some(e => e.key === item.key && e.version === item.version && e.sessionIds.includes(target))) return
  emit('open', item.projectId, target, item.jobId)
}
function closeDraft() { drafts.delete(editing.value); editing.value = ''; followError.value = false }
function begin(item: Entry) {
  if (sending.value) return
  if (editing.value === item.key) { editing.value = ''; return }
  const saved = drafts.get(item.key)
  const session = saved ? saved.session : item.destinations[0]?.id
  if (!session) return
  editing.value = opened.value = item.key
  followError.value = false
  if (!saved) drafts.set(item.key, { key: item.key, projectId: item.projectId, text: '', session, version: item.version })
  void nextTick(() => document.querySelector<HTMLTextAreaElement>('.attention-page .follow-form textarea')?.focus())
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
    if (!enabled.value || !snapshot || snapshot !== readers.get(item.projectId)?.snapshot || input !== draft.value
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
const markdown = createMarkdown({ html: false, math: false, breaks: true })
// Summaries are untrusted display material. No links, media, embedded apps or tool actions.
markdown.renderer.rules.image = () => ''
function details(body: string) {
  return DOMPurify.sanitize(markdown.render(body), { ALLOWED_TAGS: ['p', 'br', 'strong', 'em', 'ul', 'ol', 'li', 'code', 'pre', 'blockquote', 'h1', 'h2', 'h3', 'del'], ALLOWED_ATTR: [], ALLOW_DATA_ATTR: false })
}
const preview = (body: string) => body.replace(/`|\*\*|^#{1,6}\s+/gm, '').replace(/\s+/g, ' ').trim().slice(0, 280)
</script>

<style scoped>
.attention-page { flex: 1; width: 100%; min-width: 0; height: 100%; min-height: 0; overflow: auto; container: brief / inline-size; background: var(--c-bg-card); color: var(--c-text); }
.brief-paper { width: min(100%, 880px); margin-inline: auto; padding: 36px 42px max(72px, env(safe-area-inset-bottom)); box-sizing: border-box; overflow-wrap: anywhere; }
.brief-header, .brief-controls, .brief-toolbar, .brief-toolbar label, .brief-actions, .form-actions, .context, .brief-meta, .quiet, h2 button, .brief-title { display: flex; align-items: center; gap: 10px; min-width: 0; }
.brief-header, .brief-toolbar, .brief-title { justify-content: space-between; }
.brief-header { align-items: flex-end; margin-bottom: 18px; }
.brief-controls { flex-wrap: wrap; justify-content: flex-end; max-width: 62%; }
.brief-controls .ui-select { max-width: min(220px, 100%); }
h1, h2, p { margin: 0; }
h1 { font-size: 28px; font-weight: 600; line-height: 1.3; letter-spacing: -0.025em; }
.brief-date, .brief-meta, .context, small, .coverage { font-size: 12px; line-height: 1.55; color: var(--c-text-secondary); }
.brief-date { margin-bottom: 5px; }
button, a { font: inherit; color: inherit; background: none; cursor: pointer; border: 0; padding: 0; text-align: start; }
.brief-controls .btn, .form-actions .btn { font-size: 13px; padding: 6px 10px; border: 1px solid var(--c-control-border, var(--c-border)); border-radius: var(--radius-control); }
button:disabled { opacity: .6; cursor: default; }
button:focus-visible, a:focus-visible, textarea:focus-visible, input:focus-visible { outline: 2px solid var(--c-primary); outline-offset: 2px; }
.brief-toolbar { border-block: 1px solid var(--c-border); padding-block: 6px; }
.brief-toolbar label { flex: 1; color: var(--c-text-secondary); padding-inline: 4px; }
input { width: 100%; min-width: 0; background: transparent; border: none; padding-block: 6px; color: var(--c-text); font-size: 14px; }
.brief-section { margin-top: 28px; }
h2 { font-size: 15px; font-weight: 600; border-bottom: 1px solid var(--c-border); }
h2 button { width: 100%; min-height: 40px; }
.count { font-size: 12px; font-weight: 400; color: var(--c-text-secondary); font-variant-numeric: tabular-nums; }
.brief-item { padding: 18px 0 12px 25px; border-bottom: 1px solid var(--c-border-soft); }
.brief-meta { gap: 8px; }
.origin, .subject { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.origin { color: var(--c-text-body); font-weight: 500; }
.subject { padding-left: 8px; border-left: 1px solid var(--c-border); }
time { margin-left: auto; white-space: nowrap; font-variant-numeric: tabular-nums; }
.brief-title { width: 100%; margin-block: 5px; font-weight: 600; font-size: 17px; line-height: 1.5; }
.brief-title > :last-child, .brief-toolbar label > span { flex-shrink: 0; color: var(--c-text-secondary); }
.brief-title:hover, .changed, .quiet[aria-pressed=true], .brief-open { color: var(--c-primary); }
.brief-preview, .brief-body { color: var(--c-text-body); font-size: 14px; line-height: 1.7; }
.brief-preview { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.brief-body :deep(p) { margin-block: .5em; }
.brief-body :deep(:is(h1,h2,h3)) { font-size: 1.05em; }
.brief-body :deep(pre) { white-space: pre-wrap; }
.brief-body :deep(:is(ul,ol)) { padding-left: 1.5em; }
.context { flex-wrap: wrap; margin: 7px 0 3px; }
.needs .status { color: var(--c-warn); font-weight: 600; }
.brief-actions, .form-actions, .origins { flex-wrap: wrap; gap: 2px 6px; }
.quiet { color: var(--c-text-secondary); text-decoration: none; font-size: 13px; line-height: 1.45; padding: 5px 7px; gap: 4px; border-radius: var(--radius-control); }
.quiet:hover, h2 button:hover { background: var(--c-bg-muted); }
.brief-actions, .origins { margin-left: -7px; }
.brief-open { color: var(--c-primary); }
.origins { display: flex; }
.follow-form { margin-block: 12px 6px; display: grid; gap: 8px; }
textarea { resize: vertical; width: 100%; box-sizing: border-box; min-height: 75px; padding: 12px; font: inherit; font-size: 14px; color: var(--c-text); background: var(--c-bg-input); border: 1px solid var(--c-control-border, var(--c-border)); border-radius: var(--radius-control); }
.form-actions { justify-content: flex-end; }
.form-actions small { flex: 1 1 220px; }
.form-actions .btn-primary { color: var(--c-text-on-primary); background: var(--c-primary); }
.more { margin: 12px auto 0; }
.problem, .blank, .coverage { margin-top: 22px; }
.problem, .follow-form p { font-size: 13px; color: var(--c-error); }
.blank { color: var(--c-text-secondary); }
@container brief (max-width: 600px) {
  .brief-paper { padding: 20px 16px max(48px, env(safe-area-inset-bottom)); }
  h1 { font-size: 23px; }
  .brief-header { align-items: center; flex-wrap: wrap; }
  .brief-item { padding-left: 0; }
  .brief-controls { max-width: 100%; }
  .brief-section { margin-top: 18px; }
  .brief-actions { column-gap: 0; }
  .brief-title { font-size: 16px; }
  .brief-toolbar label { gap: 5px; }
  .brief-toolbar button { flex-shrink: 0; }
  textarea, input { font-size: 16px; }
}
@media (pointer: coarse) { button, .quiet { min-height: 44px; } }
</style>
