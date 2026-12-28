<template>
  <div ref="reader" class="reader" tabindex="-1">
    <div class="edition">
      <div class="mast">
        <div><span class="date">{{ date }}</span><h2>{{ t('What shall we pick up today?') }}</h2></div>
        <form v-if="startDraft" class="composer" @submit.prevent="start">
          <div class="entry">
            <span class="i-lucide-square-pen" aria-hidden="true" />
            <input v-model="text" :placeholder="t('What would you like to work on?')" :aria-label="t('New conversation')" :disabled="starting" />
            <UiSelect v-model="target" :disabled="starting" :aria-label="t('Choose a project')">
              <option value="">{{ t('Choose a project') }}</option>
              <option v-for="p in projects" :key="p.id" :value="p.id">{{ p.name }}</option>
            </UiSelect>
            <HoverInfo :text="t('Open as draft')" v-slot="{ triggerProps }">
              <button v-bind="triggerProps" :aria-label="t('Open as draft')" type="submit" :disabled="starting || !text.trim()"><span class="i-lucide-arrow-up-right" aria-hidden="true" /></button>
            </HoverInfo>
          </div>
          <p v-if="conflict" role="alert">{{ t('Check the existing new conversation draft. Your text is still here.') }}</p>
        </form>
      </div>
      <div class="chapters">
        <section v-for="(chapter,i) in chapters" :key="chapter.id" :data-project="chapter.id" class="chapter" :class="{ compact: chapter.rows.length === 1 && !chapter.rows[0]?.item.previews }">
          <h2><span class="i-lucide-box" aria-hidden="true" />{{ chapter.name }}</h2>
          <HomeParagraph v-for="({item},index) in visible(chapter)" :key="item.key" :item="item" :lead="index === 0" :reverse="i % 2 === 1"
            :api-base="apiBase" :selected="selected === item.key" :located="highlight === item.key" :status="label(item)"
            :following="!!prefs.get(item.key)?.following" :draft="!!drafts.get(item.key)?.text"
            :changed="!!prefs.get(item.key)?.seen && prefs.get(item.key)?.seen !== item.version"
            @select="emit('select',item)" @expand="emit('expand',item)" @open="(_,target) => emit('open',item,target)" @follow="emit('follow',item)">
            <slot v-if="selected === item.key" />
          </HomeParagraph>
          <button v-if="!opened.has(chapter.id) && visible(chapter).length < chapter.rows.length" class="more" @click="opened.add(chapter.id)">
            {{ t('Show more') }} · {{ chapter.rows.length - visible(chapter).length }} <span class="i-lucide-chevron-down" />
          </button>
        </section>
      </div>
      <slot name="footer" />
    </div>
  </div>
</template>
<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { t } from '../i18n.ts'
import type { Choice, Entry } from '../attention-brief.ts'
import type { ProjectRecord } from '../projects.ts'
import { composeHome, homeOrder, type HomeOrder, type HomeChapter, type HomeRow } from '../home-document.ts'
import HomeParagraph from './HomeParagraph.vue'
import UiSelect from './UiSelect.vue'
import HoverInfo from './HoverInfo.vue'

const props = defineProps<{
  apiBase:string; selected:string; active:boolean; highlight:string; label:(entry:Entry) => string
  prefs:Map<string,Choice>; drafts:Map<string,{text:string}>; rows:HomeRow[]; scope:string; date:string
  projects:ProjectRecord[]; startDraft?:(projectId:string,text:string) => Promise<boolean>; busy:boolean
}>()
const emit = defineEmits<{ select:[entry:Entry]; expand:[entry:Entry]; open:[entry:Entry,target?:string]; follow:[entry:Entry] }>()
const target = ref(''), starting = ref(false), conflict = ref(false)
const inputs = reactive(new Map<string,string>())
const text = computed({
  get: () => inputs.get(target.value) ?? '',
  set: (value: string) => { inputs.set(target.value,value); conflict.value = false },
})
watch(target, (id, previous) => {
  conflict.value = false
  // The first explicit choice addresses unassigned text, not another Project's draft.
  if (!previous && id && inputs.get('') && !inputs.get(id)) {
    inputs.set(id,inputs.get('')!)
    inputs.delete('')
  }
}, { flush:'sync' })
watch(() => props.projects.map(p => p.id), ids => {
  for (const id of inputs.keys()) if (id && !ids.includes(id)) inputs.delete(id)
  if (target.value && !ids.includes(target.value)) target.value = ''
})
async function start() {
  if (!props.active || !props.startDraft || starting.value || !text.value.trim()) return
  if (target.value && !props.projects.some(p => p.id === target.value)) { conflict.value = true; return }
  starting.value = true
  const id = target.value, value = text.value
  try {
    conflict.value = !await props.startDraft(id, value)
    if (!conflict.value && inputs.get(id) === value) inputs.delete(id)
  } catch { conflict.value = true }
  finally { starting.value = false }
}
const opened = reactive(new Set<string>())
const reader = ref<HTMLElement>()
// Don't let network response order or a temporary search choose the lead.
let order: HomeOrder = []
const chapters = computed(() => composeHome(props.rows, props.scope ? [] : order))
watch([chapters, () => props.active, () => props.busy, () => props.scope], ([value, active, busy, scope]) => {
  if (!active) order = []
  else if (!busy && !scope) order = homeOrder(value)
}, { immediate:true })
function visible(chapter: HomeChapter) {
  if (opened.has(chapter.id) || props.scope) return chapter.rows
  return chapter.rows.filter(({item},i) => i < 3 || item.kind === 'request' || props.selected === item.key || props.highlight === item.key || props.prefs.get(item.key)?.following)
}
function article(key: string) {
  return Array.from(reader.value?.querySelectorAll<HTMLElement>('[data-entry]') ?? []).find(el => el.dataset.entry === key)
}
// Save an on-screen paragraph, not a scroll percentage. Do not steal focus or
// restore a stale anchor after deliberate navigation, filtering or tab changes.
watch(() => props.scope, () => { opened.clear(); if (reader.value) reader.value.scrollTop = 0 })
watch(chapters, async () => {
  const el = reader.value
  if (!el?.scrollTop || !props.active) return
  const top = el.scrollTop, bounds = el.getBoundingClientRect()
  const anchor = Array.from(el.querySelectorAll<HTMLElement>('[data-entry]')).find(node => {
    const rect = node.getBoundingClientRect()
    return rect.bottom > bounds.top && rect.top < bounds.bottom
  })
  if (!anchor) return
  const offset = anchor.getBoundingClientRect().top
  await nextTick()
  if (anchor.isConnected && top === el.scrollTop) el.scrollTop += anchor.getBoundingClientRect().top - offset
})
defineExpose({
  focusItem(key:string) { void nextTick(() => article(key)?.scrollIntoView({block:'center'})) },
  restoreFocus(key:string) { (article(key)?.querySelector<HTMLElement>('.brief-title') ?? reader.value)?.focus({preventScroll:true}) },
})
</script>
<style scoped>
.reader { flex:1; min-height:0; overflow:auto; overflow-anchor:none; scrollbar-gutter:stable; container:reader / inline-size; }
.edition { margin:auto; padding:clamp(16px,3.5cqi,43px) clamp(17px,5cqi,65px) 72px; max-width:1270px; }
.mast,.entry,.chapter h2,button { display:flex; align-items:center; gap:12px; }
.mast { justify-content:space-between; margin:0 0 clamp(24px,4cqi,48px); }
h2 { margin:0; font-size:clamp(22px,2.7cqi,32px); line-height:1.45; letter-spacing:-.027em; font-weight:600; }
.date { font-size:13px; color:var(--c-text-muted); display:block; margin-bottom:6px; }
.composer { width:55%; }
.entry { background:var(--c-bg-input); border:1px solid var(--c-control-border); padding:10px 12px 10px 16px; color:var(--c-primary); }
.entry:focus-within { border-color:var(--c-primary); }
.entry input { flex:1; width:0; min-width:0; background:none; border:0; outline:none; color:var(--c-text); font:inherit; font-size:15px; padding:0; }
.entry .ui-select { width:auto; max-width:32%; font-size:13px; border:0; color:var(--c-text-secondary); }
button { font:inherit; cursor:pointer; background:none; color:var(--c-primary); border:0; border-radius:0; }
.entry button { display:grid; place-items:center; width:34px; height:34px; background:var(--c-text); color:var(--c-bg-card); font-size:18px; }
.entry button:disabled { opacity:.52; cursor:default; }
.composer p { color:var(--c-error); font-size:13px; }
.chapters { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:30px 44px; }
.chapter { grid-column:1/-1; min-width:0; container:chapter / inline-size; }
.chapter h2 { font-size:16px; gap:9px; margin-bottom:19px; letter-spacing:0; overflow-wrap:anywhere; }
.chapter h2 span { color:var(--c-primary); flex-shrink:0; }
.chapter h2::after { content:''; height:1px; flex:1; margin-inline-start:8px; background:var(--c-border); }
.more { font-size:13px; padding:8px 0; }
@container reader (width >= 930px) {
  .chapter { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:0 38px; align-items:start; align-content:start; }
  .chapter > * { grid-column:1/-1; }
  .chapter > .brief-item:not(.lead,.illustrated,.waiting) { grid-column:auto; }
  .chapter > .brief-item:not(.lead,.illustrated,.waiting):nth-child(odd):last-of-type { grid-column:1/-1; }
}
@container reader (width >= 980px) {
  .compact:has(+ .compact),.compact + .compact { grid-column:auto; }
}
@container reader (width < 830px) {
  .mast { flex-direction:column; align-items:stretch; gap:18px; }
  .composer { width:auto; }
  .entry { padding:6px 8px; gap:5px; }
  .entry input { font-size:16px; }
  .entry > span:first-child { display:none; }
  .entry button { width:40px; height:40px; }
  .chapters { gap:22px; }
}
</style>
