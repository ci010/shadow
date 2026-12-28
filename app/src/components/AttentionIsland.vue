<template>
  <section class="island" :data-island="island.id" :aria-label="island.name" @click.self="emit('clear')">
    <div class="zone-label">
      <span class="i-lucide-layers" aria-hidden="true" /><strong>{{ island.name }}</strong>
      <span v-if="island.total > 1">{{ island.index + 1 }} / {{ island.total }}</span>
    </div>
    <svg width="760" height="440" aria-hidden="true" class="ties">
      <path v-for="path in ties" :key="path" :d="path" />
    </svg>
    <article v-for="card in island.cards" :key="card.item.key" :data-entry="card.item.key" :data-project-id="card.item.projectId"
      class="brief-item" :class="[card.kind, card.item.kind, { located: highlight === card.item.key, lead: card.slot % 3 === 0, selected: selected === card.item.key,
        resolved: ['completed','reported_complete','done'].includes(card.item.state) }]" :style="box(card)">
      <button class="brief-title" type="button" :aria-pressed="selected === card.item.key"
        @click="activate($event, card.item)" @dblclick.stop="expand(card.item)" @keydown.enter.shift.prevent="emit('expand', card.item)">
        <span class="meta"><span :class="icon[card.item.kind]" aria-hidden="true" />
          <span class="category"><span v-if="card.item.group || card.item.kind === 'work'" class="origin">{{ card.item.project }} · </span>{{ card.item.group || (card.item.kind === 'work' ? t('Follow-up note') : card.item.project) }}</span>
          <span v-if="prefs.get(card.item.key)?.following" class="i-lucide-bookmark-check mark" aria-hidden="true" />
          <time v-if="card.item.at" :datetime="card.item.at">{{ shortTime(card.item.at) }}</time>
        </span>
        <strong>{{ card.item.title }}</strong>
        <span v-if="card.item.markdown" class="snippet" :class="{short: card.item.previews}">{{ excerpt(card.item.markdown) }}</span>
        <span v-if="card.item.previews && card.slot % 3 === 0" class="previews">
          <template v-for="path in card.item.previews" :key="path">
            <img v-if="!failed.has(path)" :src="imageUrl(card.item, path)" referrerpolicy="no-referrer" alt="" draggable="false" loading="lazy" @error="failed.add(path)" />
          </template>
        </span>
        <span class="foot">
          <span v-if="card.kind === 'needs'" class="important">{{ label(card.item) }}</span>
          <span v-else-if="drafts.get(card.item.key)?.text" class="mark">{{ t('Draft') }}</span>
          <span v-else-if="prefs.get(card.item.key)?.seen && prefs.get(card.item.key)?.seen !== card.item.version" class="mark">{{ t('Updated since review') }}</span>
          <span v-else-if="card.item.stale">{{ t('More recent activity in chat') }}</span>
          <span v-else-if="card.item.group || card.item.kind === 'work' || !card.item.destinations.length">{{ label(card.item) }}</span>
          <span v-else-if="card.item.destinations.length" class="sources"><span class="i-lucide-messages-square" aria-hidden="true" />{{ card.item.destinations.length === 1 ? card.item.destinations[0]?.title : t('{count} conversations', { count: card.item.destinations.length }) }}</span>
          <span v-if="selected === card.item.key" class="go"><span class="i-lucide-panel-right" aria-hidden="true" />{{ t('Follow up') }}</span>
          <span v-else class="go"><span class="i-lucide-arrow-up-right" aria-hidden="true" /></span>
        </span>
      </button>
    </article>
  </section>
</template>

<script setup lang="ts">
import { computed, reactive, onScopeDispose } from 'vue'
import type { Island, Rect } from '../attention-canvas.ts'
import { related } from '../attention-canvas.ts'
import type { Choice, Entry } from '../attention-brief.ts'
import { apiUrl } from '../api-url.ts'
import { useMobileResources } from '../mobile-resources.ts'
import { formatDateTime, t } from '../i18n.ts'
import { createMarkdown } from '../markdown.ts'
import DOMPurify from 'dompurify'

const props = defineProps<{
  island: Island; apiBase: string; selected: string; highlight: string; label: (entry: Entry) => string;
  prefs: Map<string, Choice>; drafts: Map<string, {text: string}>
}>()
const emit = defineEmits<{ select: [entry: Entry]; expand: [entry: Entry]; clear: [] }>()
// Wait for a second mouse click before moving the target. Keyboard activation
// is immediate; every action resolves against the current card, never stale data.
let click: ReturnType<typeof setTimeout> | undefined
onScopeDispose(() => clearTimeout(click))
function activate(event: MouseEvent, entry: Entry) {
  clearTimeout(click)
  if (!event.detail) return emit('select', entry)
  click = setTimeout(() => {
    const live = props.island.cards.find(card => card.item.key === entry.key)
    if (live) emit('select', live.item)
  }, 260)
}
function expand(entry: Entry) {
  clearTimeout(click)
  emit('expand', entry)
}
const resources = useMobileResources(), failed = reactive(new Set<string>())
function imageUrl(item: Entry, path: string) {
  if (item.kind !== 'request' || !item.destinations[0]) return
  return resources.resolve(apiUrl(props.apiBase, '/api/media', { sessionId: item.destinations[0].id, path }).toString()) ?? undefined
}
const shortTime = (at: string) => formatDateTime(at, { month:'short', day:'numeric', hour:'2-digit', minute:'2-digit' })
const icon = { topic: 'i-lucide-layers', chat: 'i-lucide-message-circle', request: 'i-lucide-message-circle-question', work: 'i-lucide-notebook-text', automation: 'i-lucide-workflow' }
const box = ({x,y,width,height}: Rect) => ({left:x+'px',top:y+'px',width:width+'px',height:height+'px'})
const ties = computed(() => {
  const at = (i: number) => props.island.cards.find(card => card.slot % 3 === i)?.item
  const paths = ['M290 144 C335 144 308 174 349 174', 'M312 328 C341 328 325 296 349 296', 'M166 230 L166 253']
  return [[1,0],[2,0],[1,2]].flatMap(([a,b],i) => {
    const left = at(a!), right = at(b!)
    return left && right && related(left, right) ? [paths[i]!] : []
  })
})
const markdown = createMarkdown({ html:false, math:false, breaks:true })
markdown.renderer.rules.image = () => ''
const excerpts = new Map<string, string>()
function excerpt(body: string) {
  if (!excerpts.has(body)) {
    const fragment = DOMPurify.sanitize(markdown.render(body.slice(0, 900)), { RETURN_DOM_FRAGMENT:true, ALLOWED_TAGS:['p','br','li','h1','h2','h3'] })
    for (const node of fragment.querySelectorAll('p,br,li,h1,h2,h3')) node.after(' ')
    if (excerpts.size >= 6) excerpts.clear()
    excerpts.set(body, fragment.textContent?.replace(/\s+/g,' ').trim() ?? '')
  }
  return excerpts.get(body)
}
</script>

<style scoped>
.island { position: relative; box-sizing: border-box; width: 760px; height: 440px; border: 1px dashed color-mix(in srgb,var(--c-primary) 24%,var(--c-border)); background: color-mix(in srgb,var(--c-selection-bg) 36%,transparent); text-align: left; }
.zone-label, .meta, .foot, .sources, .go { display: flex; align-items: center; gap: 7px; min-width: 0; }
.zone-label { position: absolute; top: -16px; left: 16px; height: 32px; max-width: 690px; padding: 0 12px; border: 1px solid var(--c-border); background: var(--c-bg-card); font: 13px var(--font-sans); color: var(--c-text-secondary); }
.zone-label strong { font-weight: 600; color: var(--c-text); }
.zone-label strong, .category { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.zone-label span { flex-shrink: 0; }
.ties { position: absolute; pointer-events: none; stroke: color-mix(in srgb,var(--c-primary) 44%,var(--c-border)); stroke-width: 1.8px; fill: none; }
.brief-item { position: absolute; --paper: var(--c-graph-action-bg); }
.brief-item.resolved { --paper: var(--c-graph-source-bg); }
.brief-item.chat { --paper: var(--c-graph-connection-bg); }
.brief-item.work, .brief-item.needs { --paper: var(--c-graph-gate-bg); }
.brief-item.lead { --paper: var(--c-bg-card); }
.brief-title { display: flex; flex-direction: column; gap: 7px; height: 100%; width: 100%; box-sizing: border-box; padding: 15px 17px; text-align: left; background: color-mix(in srgb, var(--paper) 74%,var(--c-bg-card)); border: 1px solid color-mix(in srgb, var(--paper) 35%,var(--c-border)); color: var(--c-text); border-radius: 0; font: 14px/1.55 var(--font-sans); overflow-wrap: anywhere; box-shadow: 0 4px 12px var(--c-shadow-softer); cursor: pointer; }
.lead .brief-title { padding: 22px 24px; gap: 12px; border-color: var(--c-border); font-size: 15px; }
.meta, .foot { width: 100%; font-size: 12px; line-height: 18px; color: var(--c-text-secondary); }
.meta > :first-child { flex: none; font-size: 15px; }
.meta time, .go { margin-left: auto; white-space: nowrap; }
.meta, .foot { flex-shrink: 0; }
.foot { margin-top: auto; }
.foot > :first-child:not(.go) { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.lead .foot { border-top: 1px solid var(--c-border-soft); padding-top: 11px; }
.brief-title strong, .snippet { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.brief-title strong { flex: none; font-size: 17px; line-height: 1.4; font-weight: 600; }
.lead .brief-title strong { font-size: 23px; }
.snippet { color: var(--c-text-body); }
.lead .snippet { -webkit-line-clamp: 4; line-height: 1.65; }
.lead .snippet.short { -webkit-line-clamp: 2; }
.previews { display:flex; gap:6px; height:70px; min-height:40px; width:100%; }
.previews img { min-width:0; flex:1; object-fit:contain; background:var(--c-bg-soft); }
.brief-title:hover { border-color: var(--c-primary); }
.origin { display:none; }
@container attention (width < 740px) { .origin { display:inline; } }
.located .brief-title { border-color:var(--c-primary); box-shadow:inset 4px 0 0 var(--c-primary); }
.selected .brief-title, .brief-title:focus-visible { outline: 2px solid var(--c-primary); outline-offset: 4px; }
.mark, .selected .go, .brief-title:hover .go { color: var(--c-primary); }
.needs .meta, .important { color: var(--c-warn); font-weight: 600; }
.resolved .meta { color: var(--c-success); }
</style>
