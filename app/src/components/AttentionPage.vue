<template>
  <main ref="paper" class="attention-page" :aria-label="t('Attention')">
    <div class="brief-paper">
      <header class="brief-header">
        <div class="masthead"><div class="brief-date">{{ date }}</div><h1>{{ t('Attention brief') }}</h1></div>
        <BriefLandscape class="landscape" />
      </header>
      <div class="brief-toolbar">
        <button v-if="reading" class="quiet return" @click="leaveStory"><span class="i-lucide-arrow-left" aria-hidden="true" />{{ t('Back to brief') }}</button>
        <nav v-show="!reading" :aria-label="t('Brief sections')">
          <button v-for="tab in tabs" :key="tab.id" :aria-current="section === tab.id ? 'page' : undefined" @click="section = tab.id">
            {{ tab.label }} <span v-if="tab.id" class="count">{{ tab.count }}</span>
          </button>
        </nav>
        <UiSelect v-if="!reading" class="section-menu" v-model="section" :aria-label="t('Brief sections')">
          <option v-for="tab in tabs" :key="tab.id" :value="tab.id">{{ tab.label }}{{ tab.id ? ' · ' + tab.count : '' }}</option>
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
      <p v-if="!stories.length && !detached.length && !failed.length && !catalogError" class="blank" role="status">{{ loading ? t('Loading...') : query || onlyFollowing ? t('No matching items') : groups.length ? t('Nothing new right now. You can revisit earlier items.') : t('Your recent conversations and follow-up notes will appear here.') }}</p>
      <div v-if="stories.length" class="spread" :class="{ single: stories.length === 1 }">
        <div v-for="(column, side) in columns" :key="side" :class="side === 0 ? 'feature' : 'dispatches'">
          <article v-for="{item, kind, index} in column" :key="item.key" :data-entry="item.key" class="brief-item" :data-project-id="item.projectId" :class="[kind, {lead: index === 0, expanded: opened === item.key}]">
            <div class="brief-meta">
              <span v-if="index" class="ordinal" aria-hidden="true">{{ String(page * pageSize + index + 1).padStart(2, '0') }}</span>
              <span v-else class="kicker">{{ labels[kind] }}</span>
              <span class="origin">{{ item.project }}</span>
              <span v-if="item.kind === 'work' || item.group" class="subject">{{ item.kind === 'work' ? t('Follow-up note') : item.group }}</span>
              <time v-if="item.at" :datetime="item.at">{{ time(item.at) }}</time>
            </div>
            <h2><button type="button" class="brief-title" :aria-expanded="opened === item.key" @click="toggle(item)">
              <span>{{ item.title }}</span><span :class="opened === item.key ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" aria-hidden="true" />
            </button></h2>
            <div v-if="opened === item.key" class="brief-body" v-html="details(item.markdown)" />
            <p v-else-if="item.markdown" class="brief-preview">{{ preview(item.markdown) }}</p>
            <div class="context">
              <span class="status"><template v-if="pref(item).seen && pref(item).priorState && pref(item).priorState !== item.state">{{ status(item, pref(item).priorState) }} → </template>{{ status(item) }}</span>
              <span v-if="item.stale">{{ t('More recent activity in chat') }}</span>
              <span v-if="pref(item).seen && !seen(item)" class="changed">{{ t('Updated since review') }}</span>
              <span v-if="seen(item)">{{ t('Seen') }}</span>
            </div>
            <div v-if="index === 0 || opened === item.key || item.kind === 'request'" class="brief-actions">
              <button v-if="index === 0 && opened !== item.key && item.markdown" class="quiet read-on" @click="toggle(item)">{{ t('Read more') }} <span class="i-lucide-arrow-down" aria-hidden="true" /></button>
              <button v-if="item.kind === 'automation' || item.destinations.length" type="button" class="quiet brief-open" @click="open(item)">
                {{ item.kind === 'request' ? t('Answer in chat') : t('Open conversation') }}<span class="i-lucide-arrow-up-right" aria-hidden="true" />
              </button>
              <RouterLink v-if="item.workKey" class="quiet" :to="{name:'project-board',params:{projectId:item.projectId},query:{work:item.workKey}}">{{ t('Open note') }}</RouterLink>
              <template v-if="item.kind !== 'request'">
                <button v-if="item.destinations.length" class="quiet brief-follow" :aria-expanded="draft?.key === item.key" @click="begin(item)">{{ t('Follow up') }}</button>
                <button v-if="opened === item.key && item.kind !== 'automation'" class="quiet" :aria-pressed="!!pref(item).following" @click="save(item, { following: !pref(item).following })">
                  <span :class="pref(item).following ? 'i-lucide-bookmark-check' : 'i-lucide-bookmark'" aria-hidden="true" />{{ pref(item).following ? t('Following') : t('Follow') }}
                </button>
                <button v-if="opened === item.key && item.state !== 'blocked'" class="quiet brief-seen" @click="save(item, { seen: seen(item) ? undefined : item.version, until: undefined })">{{ seen(item) ? t('Mark as unread') : t('Mark as read') }}</button>
                <button v-if="opened === item.key || kind === 'later'" class="quiet" @click="defer(item)">{{ kind === 'later' ? t('Show now') : t('Remind me tomorrow') }}</button>
              </template>
            </div>
            <div v-if="opened === item.key && item.destinations.length > 1" class="origins">
              <button v-for="chat in item.destinations" :key="chat.id" class="quiet" @click="open(item, chat.id)">{{ chat.title }} ↗</button>
            </div>
            <form v-if="opened === item.key && draft && draft.key === item.key" class="follow-form" @submit.prevent="submit(item)">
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
        </div>
      </div>
      <footer v-if="pages > 1 && !reading" class="folio">
        <button class="quiet previous" :disabled="page === 0" @click="turn(-1)"><span class="i-lucide-arrow-left" aria-hidden="true" /> {{ t('Previous page') }}</button>
        <span aria-live="polite">{{ page + 1 }} / {{ pages }}</span>
        <button class="quiet next" :disabled="page + 1 >= pages" @click="turn(1)">{{ t('Next page') }} <span class="i-lucide-arrow-right" aria-hidden="true" /></button>
      </footer>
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
import HoverInfo from './HoverInfo.vue'
import BriefLandscape from './BriefLandscape.vue'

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
const paper = ref<HTMLElement>(), searchBox = ref<HTMLInputElement>()
const searching = ref(false)
function toggleSearch() {
  searching.value = !searching.value
  if (searching.value) void nextTick(() => searchBox.value?.focus())
  else query.value = ''
}
const section = ref<Section | ''>('')
const start = ref(0), pageSize = ref(5)
watch(paper, (element, _, cleanup) => {
  if (!element) return
  const resize = new ResizeObserver(([entry]) => {
    if (entry?.contentRect.width) pageSize.value = entry.contentRect.width < 720 ? 3 : 5
  })
  resize.observe(element)
  cleanup(() => resize.disconnect())
})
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
const tabs = computed(() => [
  { id: '' as const, label: t('Overview'), count: 0 },
  ...groups.value.map(({ kind, items }) => ({ id: kind, label: labels.value[kind], count: items.length })),
])
const edition = computed(() => {
  const all = onlyFollowing.value || !!query.value.trim()
  const included = groups.value.filter(({ kind }) => section.value ? kind === section.value : all || (kind !== 'earlier' && kind !== 'later'))
  // Give each active section space on page one, preserving the order within it.
  const rows = included.map(({ kind, items }) => items.map(item => ({ item, kind })))
  return [...rows.flatMap(group => group.slice(0, 1)), ...rows.flatMap(group => group.slice(1))]
})
const pages = computed(() => Math.ceil(edition.value.length / pageSize.value))
const page = computed(() => Math.max(0, Math.min(pages.value - 1, Math.floor(start.value / pageSize.value))))
const reading = computed(() => opened.value ? edition.value.find(row => row.item.key === opened.value) : undefined)
const stories = computed(() => {
  if (reading.value) return [{ ...reading.value, index: 0 }]
  const offset = page.value * pageSize.value
  return edition.value.slice(offset, offset + pageSize.value).map((row, index) => ({ ...row, index }))
})
const columns = computed(() => {
  const split = stories.value.length >= 4 ? 2 : 1
  return [stories.value.slice(0, split), stories.value.slice(split)].filter(column => column.length)
})
watch([filter, onlyFollowing, query], () => { opened.value = ''; section.value = ''; start.value = 0 })
watch(section, () => { opened.value = ''; start.value = 0 })
watch(groups, groups => {
  if (!enabled.value || loading.value) return
  if (section.value && !groups.some(group => group.kind === section.value)) section.value = ''
})
function turn(delta: number) {
  start.value = (page.value + delta) * pageSize.value
  opened.value = ''
  paper.value?.scrollTo({ top: 0 })
}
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
function leaveStory() {
  const key = opened.value
  const index = edition.value.findIndex(row => row.item.key === key)
  if (index >= 0) start.value = index
  opened.value = ''
  void nextTick(() => {
    const article = [...paper.value?.querySelectorAll<HTMLElement>('.brief-item') ?? []].find(el => el.dataset.entry === key)
    article?.querySelector<HTMLButtonElement>('.brief-title')?.focus()
  })
}
function toggle(item: Entry) {
  if (opened.value === item.key) return leaveStory()
  opened.value = item.key
  paper.value?.scrollTo({ top: 0 })
  void nextTick(() => paper.value?.querySelector<HTMLButtonElement>('.expanded .brief-title')?.focus({ preventScroll: true }))
}
function open(item: Entry, target = item.destinations[0]?.id ?? item.sessionIds[0]) {
  if (!enabled.value || !entries.value.some(e => e.key === item.key && e.version === item.version && e.sessionIds.includes(target))) return
  emit('open', item.projectId, target, item.jobId)
}
function closeDraft() { drafts.delete(editing.value); editing.value = ''; followError.value = false }
function begin(item: Entry) {
  if (sending.value) return
  if (editing.value === item.key && opened.value === item.key) { editing.value = ''; return }
  const saved = drafts.get(item.key)
  const session = saved ? saved.session : item.destinations[0]?.id
  if (!session) return
  if (opened.value !== item.key) toggle(item)
  editing.value = item.key
  followError.value = false
  if (!saved) drafts.set(item.key, { key: item.key, projectId: item.projectId, text: '', session, version: item.version })
  void nextTick(() => paper.value?.querySelector<HTMLTextAreaElement>('form.follow-form textarea')?.focus())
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
const markdown = createMarkdown({ html: false, math: false, breaks: true })
// Summaries are untrusted display material. No links, media, embedded apps or tool actions.
markdown.renderer.rules.image = () => ''
function details(body: string) {
  return DOMPurify.sanitize(markdown.render(body), { ALLOWED_TAGS: ['p', 'br', 'strong', 'em', 'ul', 'ol', 'li', 'code', 'pre', 'blockquote', 'h1', 'h2', 'h3', 'del'], ALLOWED_ATTR: [], ALLOW_DATA_ATTR: false })
}
function preview(body: string) {
  const text = DOMPurify.sanitize(markdown.render(body), { RETURN_DOM_FRAGMENT: true, ALLOWED_TAGS: ['p', 'br', 'li', 'h1', 'h2', 'h3'] })
  for (const node of text.querySelectorAll('p,br,li,h1,h2,h3')) node.after(' ')
  return text.textContent?.replace(/\s+/g, ' ').trim()
}
</script>

<style scoped>
.attention-page { flex: 1; width: 100%; min-width: 0; height: 100%; min-height: 0; overflow: auto; container: brief / inline-size; background: var(--c-bg-card); color: var(--c-text); }
.brief-paper { width: min(100%, 1160px); margin-inline: auto; padding: 20px clamp(28px, 5cqi, 64px) max(24px, env(safe-area-inset-bottom)); box-sizing: border-box; overflow-wrap: anywhere; }
h1, h2, p { margin: 0; }
button, a { font: inherit; color: inherit; background: none; cursor: pointer; border: 0; padding: 0; text-align: start; }
button:disabled { opacity: .45; cursor: default; }
button:focus-visible, a:focus-visible, textarea:focus-visible, input:focus-visible { outline: 2px solid var(--c-primary); outline-offset: 2px; }
.brief-header, .brief-toolbar, nav, .brief-controls, .brief-meta, .brief-title, .context, .brief-actions, .origins, .form-actions, .quiet, .folio { display: flex; align-items: center; min-width: 0; }
.brief-header { align-items: flex-end; justify-content: space-between; border-bottom: 2px solid var(--c-text); }
.landscape { width: 54%; max-width: 550px; }
.masthead { padding-block: 10px 16px; }
.brief-date { font-size: 13px; font-weight: 500; color: var(--c-text-secondary); margin-bottom: 5px; }
h1 { font-weight: 650; font-size: clamp(28px, 3.6cqi, 38px); line-height: 1.2; letter-spacing: -.035em; }
.brief-toolbar { justify-content: space-between; gap: 12px; min-height: 48px; border-bottom: 1px solid var(--c-border); font-size: 13px; }
nav { gap: clamp(12px, 1.7cqi, 20px); flex-wrap: wrap; row-gap: 0; }
nav button { padding: 12px 0; color: var(--c-text-secondary); white-space: nowrap; }
nav button[aria-current] { color: var(--c-text); font-weight: 600; box-shadow: inset 0 -2px var(--c-primary); }
.count { font-size: 11px; margin-left: 2px; font-variant-numeric: tabular-nums; }
.brief-toolbar .ui-select { background: none; padding: 0 5px; border: 0; font-size: 13px; min-width: 0; color: var(--c-text); }
.brief-toolbar .section-menu { display: none; }
.brief-controls { flex: none; color: var(--c-text-secondary); gap: 2px; }
.project-menu { max-width: 14cqi; margin-right: 6px; }
.brief-controls button { display: grid; place-items: center; width: 34px; height: 34px; min-height: 0; font-size: 16px; }
.brief-controls button:hover, .quiet:hover, .brief-toolbar .ui-select:hover { background: var(--c-bg-muted); }
.brief-controls button[aria-pressed=true], .brief-controls button[aria-expanded=true] { background: var(--c-selection-bg); color: var(--c-primary); }
input { width: 100%; padding: 12px; background: var(--c-bg-input); border: 1px solid var(--c-border); color: var(--c-text); margin-top: 12px; font-size: 15px; }
.spread { --gutter: clamp(21px, 3.1cqi, 36px); display: grid; grid-template-columns: minmax(0, 1.56fr) minmax(0, 1fr); margin: clamp(22px, 3cqi, 36px) 0; }
.spread.single { display: block; max-width: 68ch; margin-inline: auto; }
.feature:not(:only-child) { padding-right: var(--gutter); }
.dispatches { border-left: 1px solid var(--c-border); padding-left: var(--gutter); }
.brief-item + .brief-item { border-top: 1px solid var(--c-border); margin-top: 18px; padding-top: 18px; }
.feature .brief-item + .brief-item { margin-top: 24px; padding-top: 22px; }
.brief-meta, .context, small, .coverage, .folio { font-size: 12px; line-height: 1.5; color: var(--c-text-secondary); }
.brief-meta { gap: 9px; }
.origin, .subject { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.origin { color: var(--c-text-body); font-weight: 500; }
.subject { padding-left: 8px; border-left: 1px solid var(--c-border); }
time { margin-left: auto; white-space: nowrap; font-variant-numeric: tabular-nums; }
.kicker, .ordinal { color: var(--c-primary); font-weight: 600; flex-shrink: 0; }
.kicker { display: flex; align-items: center; gap: 8px; }
.kicker::before { content: ''; width: 21px; height: 3px; background: currentColor; }
.ordinal, .folio > span { font: 500 13px/1.3 var(--font-mono); }
.brief-title { width: 100%; justify-content: space-between; gap: 8px; margin-block: 6px; font-weight: 600; font-size: 18px; line-height: 1.42; letter-spacing: -.012em; }
.feature .brief-title { font-size: 21px; }
.lead .brief-title { font-size: clamp(26px, 3.1cqi, 34px); margin-block: 12px 14px; line-height: 1.31; letter-spacing: -.025em; text-wrap: balance; }
.expanded .brief-title { text-wrap: pretty; }
.brief-title > :last-child { color: var(--c-text-secondary); flex-shrink: 0; font-size: 14px; }
.brief-title:hover, nav button:hover, .changed, .quiet[aria-pressed=true] { color: var(--c-primary); }
.brief-preview, .brief-body { color: var(--c-text-body); font-size: 14px; line-height: 1.65; max-width: 65ch; }
.brief-preview, .brief-item:not(.expanded) .brief-title > :first-child { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.lead:not(.expanded) .brief-title > :first-child { -webkit-line-clamp: 3; }
.lead .brief-preview, .brief-body { font-size: 16px; line-height: 1.8; -webkit-line-clamp: 6; }
.brief-body :deep(p) { margin-block: .5em; }
.brief-body :deep(:is(h1,h2,h3)) { font-size: 1.05em; }
.brief-body :deep(pre) { white-space: pre-wrap; }
.brief-body :deep(:is(ul,ol)) { padding-left: 1.5em; }
.context { flex-wrap: wrap; gap: 4px 10px; margin-top: 8px; }
.needs :is(.status, .kicker, .ordinal) { color: var(--c-warn); font-weight: 600; }
.brief-actions, .form-actions, .origins { flex-wrap: wrap; gap: 2px 5px; }
.quiet { color: var(--c-text-secondary); text-decoration: none; font-size: 13px; line-height: 1.45; padding: 5px 7px; min-height: 32px; gap: 5px; }
.brief-actions, .origins { margin: 7px 0 0 -7px; }
.brief-open, .brief-follow, .next { color: var(--c-primary); font-weight: 500; }
.read-on { color: var(--c-text); }
.folio { justify-content: space-between; border-top: 1px solid var(--c-text); padding-top: 9px; }
.follow-form { margin-block: 12px 6px; display: grid; grid-template-columns: minmax(0,1fr); gap: 8px; }
textarea { resize: vertical; width: 100%; box-sizing: border-box; min-height: 75px; padding: 12px; font: inherit; font-size: 14px; color: var(--c-text); background: var(--c-bg-input); border: 1px solid var(--c-control-border, var(--c-border)); }
.form-actions { justify-content: flex-end; }
.form-actions small { flex: 1 1 190px; }
.form-actions .btn-primary { font-size: 13px; padding: 7px 10px; color: var(--c-text-on-primary); background: var(--c-primary); }
.problem, .blank, .coverage { margin-top: 16px; }
.problem, .follow-form p { font-size: 13px; color: var(--c-error); }
.problem .quiet { display: inline-flex; }
.blank { color: var(--c-text-secondary); }
@container brief (max-width: 960px) {
  nav { display: none; }
  .brief-toolbar .section-menu { display: inline-flex; max-width: 33%; font-weight: 600; }
  .project-menu { max-width: 26cqi; }
}
@container brief (width < 720px) {
  .brief-paper { padding: 12px 18px max(10px, env(safe-area-inset-bottom)); }
  .masthead { padding-block: 6px 10px; }
  h1 { font-size: 24px; }
  .brief-date { font-size: 12px; }
  .landscape { width: 48%; }
  .brief-toolbar { gap: 4px; }
  .brief-controls { flex: 0 1 auto; gap: 0; }
  .project-menu { margin-right: 0; max-width: 29cqi; }
  .return { flex-shrink: 0; padding-inline: 0; }
  .brief-controls button { width: 44px; height: 44px; }
  .spread { display: block; margin-block: 14px; }
  .brief-actions { margin-top: 2px; }
  .context { margin-top: 5px; }
  .folio { padding-top: 3px; }
  .feature:not(:only-child) { padding-right: 0; }
  .dispatches { border: none; padding: 0; }
  .dispatches .brief-item { border-top: 1px solid var(--c-border); padding-top: 10px; margin-top: 10px; }
  .lead .brief-title { font-size: 23px; margin-block: 7px; }
  .lead .brief-preview { font-size: 15px; line-height: 1.68; -webkit-line-clamp: 4; }
  .brief-preview { -webkit-line-clamp: 1; }
  .brief-title, .quiet, .form-actions .btn-primary { min-height: 44px; }
  .brief-title { margin: 0; }
  textarea, input { font-size: 16px; }
  .brief-meta { gap: 6px; }
}
@media (pointer: coarse) { button, .quiet, .brief-controls button { min-width: 44px; min-height: 44px; } }
</style>
