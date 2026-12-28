<template>
  <div ref="stage" class="attention-stage" :class="{ hand }" tabindex="0" :aria-label="t('Attention canvas')" @keydown="key" @wheel="wheel" @pointerdown="focusStage">
    <VueFlow :id="id" :nodes="nodes" :edges="[]" :nodes-draggable="false" :nodes-connectable="false" :elements-selectable="false"
      :only-render-visible-elements="true" :min-zoom="minimum" :max-zoom="1.8" :zoom-on-scroll="false" :zoom-on-pinch="true"
      :pan-on-scroll="false" :zoom-on-double-click="false" :pan-on-drag="[0,1]" :prevent-scrolling="false"
      :delete-key-code="null" :selection-key-code="null" :multi-selection-key-code="null" :pan-activation-key-code="null" :zoom-activation-key-code="null"
      @pane-ready="ready = true" @pane-click="emit('clear')">
      <template #node-attention="{data}">
        <AttentionIsland :island="data.island" :api-base="projectBase(apiBase, data.island.projectId)" :prefs="prefs" :drafts="drafts"
          :selected="selected" :highlight="highlight" :label="label" @select="emit('select', $event)" @expand="emit('expand', $event)" @clear="emit('clear')" />
      </template>
    </VueFlow>
    <div v-if="islands.length" class="tools" :class="{ inspecting: !!selected }" role="group" :aria-label="t('Canvas tools')" @wheel.stop>
      <template v-for="tool in tools" :key="tool.icon">
        <span v-if="tool.icon === 'scale'" class="scale">{{ Math.round(viewport.zoom * 100) }}%</span>
        <HoverInfo v-else :text="tool.title" v-slot="{triggerProps}">
          <button type="button" v-bind="triggerProps" :class="tool.name" :aria-label="tool.title" :aria-pressed="tool.pressed" @click="tool.run">
            <span :class="tool.icon" aria-hidden="true" />
          </button>
        </HoverInfo>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue'
import { VueFlow, useVueFlow, type ViewportTransform } from '@vue-flow/core'
import '@vue-flow/core/dist/style.css'
import '@vue-flow/core/dist/theme-default.css'
import { projectBase } from '../api-url.ts'
import { t } from '../i18n.ts'
import type { Entry, Choice } from '../attention-brief.ts'
import type { Island, Rect } from '../attention-canvas.ts'
import AttentionIsland from './AttentionIsland.vue'
import HoverInfo from './HoverInfo.vue'

const props = defineProps<{
  apiBase: string; islands: Island[]; selected: string; scope: string; highlight: string; anchor?: string; active: boolean; busy: boolean;
  prefs: Map<string, Choice>; drafts: Map<string, {text:string}>; label: (entry: Entry) => string
}>()
const emit = defineEmits<{ select: [item: Entry]; expand: [item: Entry]; clear: []; step: [delta: number] }>()
const stage = ref<HTMLElement>(), ready = ref(false), hand = ref(false)
const id = useId()
const { viewport, setViewport } = useVueFlow(id)
const minimum = .025
const nodes = computed(() => props.islands.map(island => ({
  id: island.id, type: 'attention', position: { x: island.x, y: island.y }, data: { island },
  style: { width: `${island.width}px`, height: `${island.height}px` }, focusable: false,
})))
const width = ref(0), height = ref(0)
watch(stage, (el, _, cleanup) => {
  if (!el) return
  const resize = new ResizeObserver(([entry]) => {
    if (!entry?.contentRect.width || !entry.contentRect.height) return
    width.value = entry.contentRect.width; height.value = entry.contentRect.height
  })
  resize.observe(el); cleanup(() => resize.disconnect())
})
const usable = computed(() => props.selected && width.value >= 740 ? width.value - 340 : width.value)
const bounds = computed(() => {
  const boxes = new Map<string, {island: Island; card: Rect}>()
  for (const island of props.islands) for (const card of island.cards) {
    boxes.set(card.item.key, { island, card: { ...card, x: card.x + island.x, y: card.y + island.y } })
  }
  return boxes
})
function frame(rect: Rect, max = 1) {
  const w = usable.value, h = height.value - 64
  if (w < 1 || h < 1) return
  const zoom = Math.max(minimum, Math.min(max, (w - 36) / rect.width, (h - 58) / rect.height))
  void setViewport({ x: w/2 - (rect.x + rect.width/2)*zoom, y: Math.min(h/2 + 8, 76 + rect.height*zoom/2 + (width.value < 600 ? 45 : 0)) - (rect.y + rect.height/2)*zoom, zoom })
}
function focusItem(key: string) {
  const found = bounds.value.get(key)
  if (!found) return
  if (usable.value < 600 || height.value < 435 || found.island.cards.length === 1) frame(found.card, 1.1)
  else frame(found.island, 1.12)
}
function fit() {
  const [first, ...rest] = props.islands
  if (!first) return
  const rect = { x: first.x, y: first.y, width:first.width, height:first.height }
  for (const box of rest) {
    const maxX = Math.max(rect.x + rect.width, box.x + box.width), maxY = Math.max(rect.y + rect.height, box.y + box.height)
    rect.x = Math.min(rect.x,box.x); rect.y = Math.min(rect.y,box.y)
    rect.width = maxX - rect.x; rect.height = maxY - rect.y
  }
  frame(rect, 1.12)
}
function home() {
  if (props.selected) return focusItem(props.selected)
  const first = bounds.value.get(props.anchor ?? '') ?? bounds.value.values().next().value
  if (!first) return
  if (width.value < 600 || height.value < 435) return frame(first.card, 1)
  if (props.islands.length === 1 && first.island.cards.length === 1) return frame(first.card, 1.1)
  const zoom = Math.min(1.08, (width.value - 56) / first.island.width, (height.value - 106) / first.island.height)
  void setViewport({ zoom, x: (width.value - first.island.width*zoom)/2 - first.island.x*zoom, y: (width.value < 1160 ? 68 : 45) - first.island.y*zoom })
}
// Reframing is an explicit navigation action. A new sort order, a refresh,
// or a late response from another Project must not move the viewport.
let before: ViewportTransform | undefined, initialized = false
let overview: ViewportTransform | undefined
function hasVisibleCard(view: ViewportTransform) {
  for (const {card} of bounds.value.values()) {
    const x = view.x + card.x * view.zoom, y = view.y + card.y * view.zoom
    if (x + card.width*view.zoom > 20 && y + card.height*view.zoom > 20 && x < usable.value - 20 && y < height.value - 40) return true
  }
  return false
}
function restore(view: ViewportTransform) {
  if (hasVisibleCard(view)) void setViewport(view)
  else home()
}
watch([ready, width, height, () => props.active, () => props.busy, () => props.islands.length, () => props.selected, () => props.scope],
  ([ok,w,h,active,busy,count,selected,scope], previous) => {
    const [,lastWidth,lastHeight,,,,lastSelected,lastScope] = previous
    if (scope !== lastScope) {
      if (!lastScope && initialized) overview = before ?? { ...viewport.value }
      before = undefined; initialized = false
    }
    if (!ok || !w || !h || !active || !count) return
    if (!initialized) {
      if (busy) return
      if (!scope && overview) { restore(overview); overview = undefined }
      else home()
      initialized = true
    }
    if (selected && (selected !== lastSelected || w !== lastWidth || h !== lastHeight)) {
      before ??= { ...viewport.value }
      focusItem(selected)
    } else if (!selected && before) {
      restore(before); before = undefined
    } else if (!selected && (w !== lastWidth || (!busy && count !== previous[5] && !hasVisibleCard(viewport.value)))) home()
  }, { flush: 'post' })
function zoomAt(factor: number, x = usable.value/2, y = height.value/2) {
  const old = viewport.value, zoom = Math.max(minimum, Math.min(1.8, old.zoom * factor))
  void setViewport({ x: x-(x-old.x)*zoom/old.zoom, y: y-(y-old.y)*zoom/old.zoom, zoom })
}
function pan(x: number, y: number) {
  const old = viewport.value
  void setViewport({ ...old, x: old.x - x, y: old.y - y })
}
function wheel(e: WheelEvent) {
  if (!stage.value || !props.active) return
  e.preventDefault(); e.stopPropagation()
  const box = stage.value.getBoundingClientRect(), unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? box.height : 1
  if (e.ctrlKey || e.metaKey) zoomAt(Math.exp(-e.deltaY * unit * .002), e.clientX - box.left, e.clientY - box.top)
  else pan((e.shiftKey ? e.deltaY : e.deltaX)*unit, e.shiftKey ? 0 : e.deltaY*unit)
}
function focusStage(e: PointerEvent) {
  if (e.target instanceof Element && !e.target.closest('button')) stage.value?.focus({ preventScroll:true })
}
function key(e: KeyboardEvent) {
  if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return
  if (e.shiftKey && e.code === 'Digit1') fit()
  else if (e.shiftKey && e.code === 'Digit2') home()
  else if (e.key === '+' || e.key === '=') zoomAt(1.25)
  else if (e.key === '-') zoomAt(.8)
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') emit('step', -1)
  else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') emit('step', 1)
  else return
  e.preventDefault(); e.stopPropagation()
}
function restoreFocus(key: string) {
  const article = Array.from(stage.value?.querySelectorAll<HTMLElement>('.brief-item') ?? []).find(a => a.dataset.entry === key)
  const target = article?.querySelector('button') ?? stage.value
  target?.focus({ preventScroll:true })
}
defineExpose({ restoreFocus, focusItem, home })
const tools = computed(() => [
  { name:'select-tool', title:t('Select'), icon:'i-lucide-mouse-pointer-2', pressed:!hand.value, run:() => { hand.value = false } },
  { name:'hand-tool', title:t('Pan canvas'), icon:'i-lucide-hand', pressed:hand.value, run:() => { hand.value = true } },
  { name:'previous', title:t('Previous item'), icon:'i-lucide-chevron-left', run:() => emit('step',-1) },
  { name:'next', title:t('Next item'), icon:'i-lucide-chevron-right', run:() => emit('step',1) },
  { name:'home', title:t('Focus on current item'), icon:'i-lucide-scan', run:home },
  { name:'fit', title:t('Fit diagram'), icon:'i-lucide-maximize', run:fit },
  { name:'minus', title:t('Zoom out'), icon:'i-lucide-minus', run:() => zoomAt(.8) },
  { name:'scale', title:'', icon:'scale', run:home },
  { name:'plus', title:t('Zoom in'), icon:'i-lucide-plus', run:() => zoomAt(1.25) },
])
</script>

<style scoped>
.attention-stage { position:relative; width:100%; height:100%; min-height:0; min-width:0; overflow:hidden; background-color:var(--c-bg-soft); background-image:radial-gradient(circle,var(--c-grid-dot) 1px,transparent 1px); background-size:18px 18px; }
.attention-stage:focus { outline:none; }
.attention-stage:focus-visible { outline:2px solid var(--c-primary); outline-offset:-2px; }
.attention-stage :deep(.vue-flow__node-attention) { background:none; border:0; box-shadow:none; border-radius:0; cursor:grab; pointer-events:all; }
.hand :deep(.vue-flow__node-attention) { pointer-events:none !important; }
.tools { position:absolute; bottom:max(22px,env(safe-area-inset-bottom)); left:50%; transform:translateX(-50%); z-index:6; display:flex; gap:2px; align-items:center; padding:5px; background:var(--c-bg-card); border:1px solid var(--c-border); box-shadow:0 5px 18px var(--c-shadow-soft); }
.tools.inspecting { left:calc(50% - 170px); }
.tools button { color:var(--c-text); background:none; width:35px; height:35px; border:0; padding:0; font-size:18px; display:grid; place-items:center; cursor:pointer; border-radius:0; }
.tools button:hover { background:var(--c-bg-muted); }
.tools button[aria-pressed=true] { color:var(--c-text-on-primary); background:var(--c-primary); }
.tools button:focus-visible { outline:2px solid var(--c-primary); outline-offset:1px; }
.scale { text-align:center; min-width:38px; font-size:12px; color:var(--c-text-body); font-variant-numeric:tabular-nums; }
@media (pointer: coarse) { .tools button { min-width:44px; min-height:44px; } }
@container attention (width < 805px) {
  .tools :deep(.hover-info-anchor:has(.select-tool, .hand-tool)) { display:none; }
}
@container attention (width < 740px) {
  .tools { bottom:max(14px,env(safe-area-inset-bottom)); gap:0; padding:3px; }
  .tools button { width:44px; height:44px; }
}
@container attention (width < 340px) { .scale {display:none;} .tools button {width:40px;} }
</style>
