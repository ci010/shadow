<template>
  <article class="brief-item selectable-text" :data-entry="item.key" :data-project-id="item.projectId"
    :class="{ lead, selected, located, waiting:item.kind === 'request', illustrated: !!aside || item.previews, reverse }">
    <div class="copy">
      <div class="context">
        <span v-if="following" class="i-lucide-bookmark-check mark" aria-hidden="true" />
        <span v-if="item.kind === 'work'">{{ t('Follow-up note') }}</span>
        <span v-else-if="item.group">{{ item.group }}</span>
        <span class="state">{{ status }}</span>
        <time v-if="item.at" :datetime="item.at">{{ formatDateTime(item.at, {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}) }}</time>
        <span v-if="item.stale">{{ t('More recent activity in chat') }}</span>
        <span class="mark" v-if="draft">{{ t('Draft') }}</span>
        <span class="mark" v-else-if="changed">{{ t('Updated since review') }}</span>
      </div>
      <h3><button class="brief-title" :aria-pressed="selected" @click="emit('select', item)" @keydown.enter.shift.prevent="emit('expand', item)">{{ item.title }}</button></h3>
      <div v-for="(block, index) in blocks" :key="index" class="block">
        <div v-if="block.type === 'markdown'" class="prose" @click="activate" v-html="block.html" />
        <div v-else-if="block.type === 'steps'" class="steps">
          <template v-for="(step,i) in block.steps" :key="i"><span v-if="i" class="i-lucide-arrow-right" aria-hidden="true" /><span class="step">{{ step }}</span></template>
        </div>
        <div v-else-if="block.type === 'note'" class="note">{{ block.text }}</div>
        <button v-else class="chip" @click="emit('select',item)"><span class="i-lucide-activity" />{{ status }}</button>
      </div>
      <div class="actions">
        <button v-if="item.kind === 'request'" class="primary" @click="emit('open',item)"><span class="i-lucide-arrow-up-right" />{{ t('Answer in chat') }}</button>
        <button v-else-if="item.kind === 'automation' || item.kind === 'chat'" class="primary" @click="emit('open',item)"><span class="i-lucide-arrow-up-right" />{{ t('Open conversation') }}</button>
        <button v-if="item.kind !== 'request' && item.destinations.length" class="primary" @click="emit('follow',item)"><span class="i-lucide-corner-down-right" />{{ t('Follow up') }}</button>
        <button @click="emit('expand',item)"><span class="i-lucide-book-open" />{{ t('Read full update') }}</button>
        <button v-if="!aside && item.kind !== 'chat' && item.destinations[0]" class="chip" @click="emit('open',item,item.destinations[0].id)"><span class="i-lucide-message-square-text" />{{ item.destinations[0].title }}</button>
      </div>
      <slot />
    </div>
    <button v-if="item.previews" class="previews" :aria-label="t('Answer in chat')" @click="emit('open',item)">
      <template v-for="path in item.previews" :key="path"><img v-if="!failed.has(path)" :src="imageUrl(path)" alt="" loading="lazy" referrerpolicy="no-referrer" @error="failed.add(path)" /></template>
    </button>
    <aside v-else-if="aside" class="margin">
      <div v-if="aside.type === 'note'" class="note"><span class="i-lucide-pin" aria-hidden="true" /> {{ aside.text }}</div>
      <button v-if="item.destinations[0]" class="source" @click="emit('open',item,item.destinations[0].id)">
        <span class="source-label"><span class="i-lucide-message-square-text" />{{ t('Open conversation') }}<span class="i-lucide-arrow-up-right" /></span>
        <strong>{{ item.destinations[0].title }}</strong>
      </button>
    </aside>
  </article>
</template>

<script setup lang="ts">
import { computed, reactive } from 'vue'
import DOMPurify from 'dompurify'
import type { Entry } from '../attention-brief.ts'
import { homeDestination } from '../home-document.ts'
import { parseHomeMarkdown, type HomeBlock } from '../../../src/shared/home-markdown.ts'
import { apiUrl, projectBase } from '../api-url.ts'
import { useMobileResources } from '../mobile-resources.ts'
import { formatDateTime, t } from '../i18n.ts'
import { createMarkdown } from '../markdown.ts'

const props = defineProps<{
  item: Entry; lead: boolean; reverse: boolean; selected: boolean; located: boolean; status: string; apiBase: string
  draft: boolean; following: boolean; changed: boolean
}>()
const emit = defineEmits<{ select: [item: Entry]; expand: [item: Entry]; follow: [item: Entry]; open: [item: Entry, target?: string] }>()
const failed = reactive(new Set<string>())
const resources = useMobileResources()
function imageUrl(path: string) {
  const item = props.item
  if (item.kind !== 'request' || !item.destinations[0]) return
  return resources.resolve(apiUrl(projectBase(props.apiBase,item.projectId), '/api/media', { sessionId:item.destinations[0].id, path }).toString()) ?? undefined
}
const authored = computed(() => props.item.kind === 'topic' && !props.item.stale ? props.item.homeMarkdown : undefined)
const parts = computed<HomeBlock[]>(() => {
  const parsed = authored.value && parseHomeMarkdown(authored.value)
  if (parsed) return parsed
  const source = props.item.markdown.trim()
  if (!source) return []
  const max = props.lead ? 530 : 280
  return [{ type:'markdown', text:source.length > max ? source.slice(0, max) + '…' : source }]
})
const aside = computed(() => parts.value.find(block => block.type === 'note') ??
  (props.lead && props.item.destinations[0] && !['chat','request','automation'].includes(props.item.kind) ? { type:'source' } as const : undefined))
const blocks = computed(() => parts.value.filter(block => block !== aside.value).map(block =>
  block.type === 'markdown' ? { type:'markdown' as const, html:render(block.text) } : block))

// Purify the Markdown first. Only our own DOM nodes can be buttons and the
// numeric reference is resolved again against the current Project on click.
function render(text: string) {
  const body = DOMPurify.sanitize(markdown.render(text), {
    ALLOWED_TAGS:['p','strong','em','del','ul','li','ol','pre','code','br','blockquote','h1','h2','h3'],
    ALLOWED_ATTR:[], ALLOW_DATA_ATTR:false, ALLOW_ARIA_ATTR:false, RETURN_DOM_FRAGMENT:true,
  })
  if (authored.value) {
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
    const nodes: Text[] = []
    while (walker.nextNode()) nodes.push(walker.currentNode as Text)
    for (const node of nodes) {
      if (node.parentElement?.closest('code,pre')) continue
      let start = 0
      for (const match of node.data.matchAll(/@chat\[([1-9]\d?)\]/g)) {
        const destination = homeDestination(props.item, Number(match[1]))
        if (!destination) continue
        const button = document.createElement('button')
        button.type = 'button'
        button.dataset.chat = match[1]!
        button.textContent = destination.title
        node.before(node.data.slice(start,match.index),button)
        start = match.index + match[0].length
      }
      if (start) node.data = node.data.slice(start)
    }
  }
  const wrapper = document.createElement('div')
  wrapper.append(body)
  return wrapper.innerHTML
}
function activate(event: MouseEvent) {
  if (!(event.target instanceof HTMLButtonElement)) return
  const target = homeDestination(props.item, Number(event.target.dataset.chat))
  if (target) emit('open',props.item,target.id)
}
</script>
<script lang="ts">
const markdown = createMarkdown({ html:false, math:false, breaks:true })
markdown.renderer.rules.image = () => ''
</script>
<style scoped>
.brief-item { position:relative; min-width:0; padding:16px 0; color:var(--c-text-body); overflow-wrap:anywhere; }
.brief-item:first-of-type { padding-top:0; }
.brief-item.selected::before,.brief-item.located::before { content:''; position:absolute; inset:0 auto 0 -13px; width:3px; background:var(--c-primary); }
.copy { min-width:0; }
.context,.actions,.steps,.source-label,button { display:flex; align-items:center; gap:8px; min-width:0; }
.context,.actions { font-size:12px; color:var(--c-text-muted); flex-wrap:wrap; gap:6px 14px; }
.context { line-height:1.5; }
.waiting .state { color:var(--c-warn); font-weight:600; }
h3 { margin:5px 0 7px; font-size:18px; line-height:1.45; font-weight:600; color:var(--c-text); }
.lead h3 { font-size:clamp(21px,2.6cqi,27px); letter-spacing:-.02em; }
button,.prose :deep(button) { padding:0; border:0; border-radius:0; background:none; cursor:pointer; text-align:start; color:inherit; font:inherit; overflow-wrap:anywhere; }
button:focus-visible,.prose :deep(button:focus-visible) { outline:2px solid var(--c-primary); outline-offset:2px; }
button:hover,.primary,.mark { color:var(--c-primary); }
.actions { margin-top:10px; gap:5px 19px; font-size:13px; }
.actions button { min-height:26px; }
.prose { font-size:15px; line-height:1.85; }
.lead .prose { font-size:16px; }
.prose :deep(p),.prose :deep(ul),.prose :deep(ol) { margin:5px 0; }
.prose :deep(ul),.prose :deep(ol) { padding-inline-start:1.4em; list-style:revert; }
.prose :deep(blockquote) { margin:8px 0; border-left:3px solid var(--c-border); padding-left:14px; }
.prose :deep(pre) { white-space:pre-wrap; }
.prose :deep(code) { font-size:.9em; background:var(--c-bg-muted); padding:1px 4px; }
.prose :deep(:is(h1,h2,h3)) { margin:8px 0; font-size:1.05em; }
.prose :deep(button),.chip { color:var(--c-primary); background:var(--c-selection-bg); border:1px solid var(--c-selection-border); font-size:13px; line-height:1.6; padding:1px 7px; max-width:100%; vertical-align:middle; margin-inline:2px; }
.steps { flex-wrap:wrap; margin:15px 0; color:var(--c-text-muted); font-size:14px; }
.step { background:var(--c-bg-soft); border:1px solid var(--c-border); color:var(--c-text); padding:7px 12px; }
.steps .step:last-child { background:var(--c-selection-bg); border-color:var(--c-selection-border); }
.margin { display:grid; justify-items:center; align-content:center; padding:14px; gap:14px; background-image:radial-gradient(var(--c-border) .9px,transparent 1px); background-size:16px 16px; }
.note,.source { position:relative; padding:14px 18px; max-width:100%; font-size:15px; line-height:1.65; box-shadow:2px 5px 14px var(--c-shadow-softer); }
.note { background:var(--c-warn-bg); color:var(--c-warn); border:1px solid color-mix(in srgb,currentColor 24%,transparent); }
.margin .note { transform:rotate(-2deg); justify-self:start; }
.source { display:block; justify-self:end; width:94%; transform:rotate(1.5deg); color:var(--c-text); background:var(--c-selection-bg); border:1px solid var(--c-selection-border); }
.source-label { font-size:12px; color:var(--c-primary); margin-bottom:5px; }
.source-label span:last-child { margin-left:auto; }
.source strong { font-weight:550; }
.previews { width:100%; margin:12px 0; }
.previews img { width:0; flex:1; height:136px; object-fit:contain; background:var(--c-bg-soft); border:1px solid var(--c-border); }
@container chapter (width >= 720px) {
  .illustrated { display:grid; grid-template-columns:minmax(0,1fr) min(31%,325px); gap:4%; align-items:center; }
  .illustrated.reverse { grid-template-columns:min(31%,325px) minmax(0,1fr); }
  .illustrated.reverse .copy { order:1; }
}
@container chapter (width < 720px) {
  .margin { margin-top:14px; }
  .source { width:100%; transform:none; }
  .margin .note { transform:none; }
  .actions button { min-height:34px; }
}
</style>
