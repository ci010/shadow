<template>
  <nav v-if="entries.length" ref="rail" class="message-history-rail" :class="{ 'history-list': list, 'can-scroll-up': canScrollUp, 'can-scroll-down': canScrollDown }" :aria-label="t('Message history')" @scroll.passive="railScrolled" @mouseleave="scheduleHide" @keydown="navigate">
    <div v-if="windowed" aria-hidden="true" :style="{ flex: `0 0 ${entries.length * markerHeight}px` }" />
    <div v-for="{ entry, ordinal } in rendered" :key="entry.index" class="history-entry"
      :style="windowed ? { position: 'absolute', top: `${railPadding + ordinal * markerHeight}px` } : undefined"
      v-memo="[entry, ordinal, list, windowed, currentOrdinal === ordinal, expandedGroup === entry.index, preview?.index === entry.index, i18n.global.locale.value]">
    <button
      class="history-marker"
      :class="[entry.kind, entry.status, { previewing: preview?.index === entry.index }]"
      :aria-label="t('{value1}: {label} from {source}{value4}: {value5}', { value1: entry.members ? t('Expand collaboration') : t('Jump to message {number}', { number: ordinal + 1 }), label: entry.label, source: entry.source, value4: entry.sourceId && entry.sourceId !== entry.source ? ` (${entry.sourceId})` : '', value5: entry.preview.slice(0, 160) })"
      :data-ordinal="ordinal"
      :aria-current="currentOrdinal === ordinal ? 'true' : undefined"
      :aria-expanded="entry.members ? (list ? expandedGroup === entry.index : preview?.index === entry.index) : undefined"
      :aria-describedby="!entry.members && preview?.index === entry.index ? tooltipId : undefined"
      @mouseenter="showPreview(entry, $event)"
      @focus="focusedOrdinal = ordinal; showPreview(entry, $event)"
      @blur="focusedOrdinal = -1; scheduleHide()"
      @click="selectEntry(entry, $event)"
    ><template v-if="list"><strong>{{ entry.source }} · {{ entry.label }}</strong><span class="history-list-preview">{{ entry.preview }}</span></template><span v-else aria-hidden="true" /></button>
    <div v-if="list && entry.members && expandedGroup === entry.index" class="history-members">
      <button v-for="member in entry.members" :key="member.index" type="button" @click="jumpTo(member.index)">
        <strong>{{ member.source }} · {{ member.label }}</strong><span>{{ member.preview }}</span>
      </button>
    </div>
    </div>
  </nav>
  <Teleport to="body">
    <OverlayTransition>
    <div v-if="preview" :id="tooltipId" class="history-preview" :class="[preview.kind, preview.status]"
      :role="preview.members ? 'dialog' : 'tooltip'" :aria-label="preview.members ? t('Internal collaboration messages') : undefined"
      :style="previewPosition" @mouseenter="keepPreview" @mouseleave="scheduleHide" @focusin="keepPreview" @focusout="scheduleHide"
      @keydown.esc.stop.prevent="hidePreview">
      <div class="history-preview-source"><strong>{{ preview.source }}</strong><span>{{ preview.label }}</span></div>
      <div v-if="preview.sourceId && preview.sourceId !== preview.source" class="history-preview-source-id">{{ preview.sourceId }}</div>
      <div v-if="preview.members" class="history-members">
        <button v-for="member in preview.members" :key="member.index" type="button" @click="jumpTo(member.index)">
          <strong>{{ member.source }} · {{ member.label }}</strong><span>{{ member.preview }}</span>
        </button>
      </div>
      <div v-else class="history-preview-message">{{ preview.preview }}</div>
      <time :datetime="preview.timestamp" :title="preview.timestamp">{{ formatMessageTime(preview.timestamp) }}</time>
    </div>
    </OverlayTransition>
  </Teleport>
</template>

<script setup lang="ts">
import { historyOrdinal, historyRailTop, markerHeight, railPadding, railWindow, railWindowStart } from '../message-history-rail.ts'
import { i18n, t } from '../i18n.ts'
import { computed, nextTick, onActivated, onDeactivated, onUnmounted, ref, useId, watch } from 'vue'
import { formatMessageTime, type MessageHistoryMarker } from '../message-history.ts'
import OverlayTransition from './OverlayTransition.vue'

const props = withDefaults(defineProps<{ entries: readonly MessageHistoryMarker[]; container?: HTMLElement; indexAtOffset?: (offset: number) => number | undefined; active?: boolean; list?: boolean; reveal?: (index: number, signal: AbortSignal) => Promise<boolean> }>(), { active: true })
const emit = defineEmits<{ navigate: [] }>()
const rail = ref<HTMLElement>()
const canScrollUp = ref(false)
const canScrollDown = ref(false)
const currentOrdinal = ref(-1)
const focusedOrdinal = ref(-1)
const windowStart = ref(0)
const windowed = computed(() => !props.list && props.entries.length > 100)
const rendered = computed(() => {
  const entries = props.entries
  if (!windowed.value) return entries.map((entry, ordinal) => ({ entry, ordinal }))
  return railWindow(entries.length, windowStart.value, currentOrdinal.value, focusedOrdinal.value)
    .map(ordinal => ({ entry: entries[ordinal]!, ordinal }))
})
let followNeeded = true
let followedTop = 0
let browsingRail = false
const preview = ref<MessageHistoryMarker>()
const previewPosition = ref<Record<string, string>>({})
const tooltipId = useId()
const expandedGroup = ref<number>()
let hideTimer: ReturnType<typeof setTimeout> | undefined
let frame: number | undefined
let active = true
let observer: ResizeObserver | undefined

function keepPreview() { clearTimeout(hideTimer); hideTimer = undefined }
function hidePreview() { keepPreview(); preview.value = undefined }
function scheduleHide() { keepPreview(); hideTimer = setTimeout(hidePreview, 200) }
function showPreview(entry: MessageHistoryMarker, event: Event) {
  if (props.list) return
  keepPreview()
  if (!(event.currentTarget instanceof HTMLElement)) return
  const rect = event.currentTarget.getBoundingClientRect()
  const width = Math.min(360, Math.max(120, rect.left - 24))
  previewPosition.value = {
    width: `${width}px`,
    left: '0px',
    top: '0px',
    transform: `translate3d(${Math.max(8, rect.left - width - 10)}px, ${Math.max(8, Math.min(rect.top - 24, window.innerHeight - (entry.members ? 340 : 220)))}px, 0)`,
    '--tooltip-move-duration': preview.value ? '180ms' : '0ms',
  }
  preview.value = entry
}
async function selectEntry(entry: MessageHistoryMarker, event: Event) {
  if (!entry.members) { jumpTo(entry.index); return }
  if (props.list) { expandedGroup.value = expandedGroup.value === entry.index ? undefined : entry.index; return }
  showPreview(entry, event)
  await nextTick()
  document.getElementById(tooltipId)?.querySelector<HTMLButtonElement>('button')?.focus()
}
let navigation: AbortController | undefined
async function jumpTo(index: number) {
  navigation?.abort()
  const controller = new AbortController()
  navigation = controller
  const container = props.container
  if (!container) return
  emit('navigate')
  if (props.reveal && !await props.reveal(index, controller.signal)) return
  if (controller.signal.aborted || container !== props.container || !props.active) return
  const element = container.querySelector<HTMLElement>(`[data-msg-idx="${index}"]`)
  if (!element) return
  container.scrollTo({
    top: container.scrollTop + element.getBoundingClientRect().top - container.getBoundingClientRect().top,
    behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
  })
  conversationScrolled()
}
function railScrolled() {
  // Ignore the scroll event generated by our own centering write. A manual
  // move (including keyboard navigation) can outlive an entries refresh.
  if (rail.value) {
    const top = rail.value.scrollTop
    browsingRail = Math.abs(top - followedTop) >= 1
    if (windowed.value) {
      // Native Tab can scroll before dispatching focus; inactive Chromium
      // windows may update activeElement without a focus event at all.
      const focused = document.activeElement
      focusedOrdinal.value = focused instanceof HTMLElement && rail.value.contains(focused)
        ? Number(focused.dataset.ordinal ?? -1) : -1
      windowStart.value = railWindowStart(top)
    }
  }
  updateRailOverflow()
}
function conversationScrolled() {
  if (browsingRail) {
    browsingRail = false
    followNeeded = true // Long answers can scroll without changing marker.
  }
  scheduleUpdate()
}
function updateRailOverflow() {
  const element = active && !props.list ? rail.value : undefined
  canScrollUp.value = !!element && element.clientHeight > 0 && element.scrollTop > 1
  canScrollDown.value = !!element && element.clientHeight > 0 && element.scrollHeight - element.scrollTop - element.clientHeight > 1
}
function mountedIndex(container: HTMLElement) {
  let rows = container.querySelectorAll<HTMLElement>('[data-history-row-key][data-search-message-idx]')
  if (!rows.length) rows = container.querySelectorAll<HTMLElement>('[data-msg-idx]')
  const top = container.getBoundingClientRect().top + 32
  const row = rows[historyOrdinal(rows.length, i => rows[i]!.getBoundingClientRect().top, top)]
  return Number(row?.dataset.searchMessageIdx ?? row?.dataset.msgIdx ?? 0)
}
function updateCurrent() {
  frame = undefined
  const { container, entries } = props
  const nav = rail.value
  if (!container || !entries.length || !nav) return
  const scroll = container.scrollTop
  const height = container.clientHeight
  if (!height) return
  // Virtua knows positions even when the mounted window still belongs to
  // the previous frame or includes pinned selections far outside it.
  const bottom = container.scrollHeight - scroll - height < 8
  const index = bottom ? Infinity : props.indexAtOffset?.(scroll + 32) ?? mountedIndex(container)
  const ordinal = historyOrdinal(entries.length, i => entries[i]!.index, index)
  if (ordinal === currentOrdinal.value && !followNeeded) return
  currentOrdinal.value = ordinal
  followNeeded = false
  const viewport = nav.clientHeight
  if (!browsingRail && viewport && nav.scrollHeight > viewport) {
    let center = railPadding + (ordinal + 0.5) * markerHeight
    if (props.list) {
      // Mobile entries wrap and their offsetParent isn't necessarily the rail.
      const rect = nav.children[ordinal]?.firstElementChild?.getBoundingClientRect()
      if (!rect) return
      center = nav.scrollTop + rect.top - nav.getBoundingClientRect().top + rect.height / 2
    }
    followedTop = historyRailTop(center, viewport, nav.scrollHeight)
    if (windowed.value) windowStart.value = railWindowStart(followedTop)
    if (Math.abs(followedTop - nav.scrollTop) >= 1) nav.scrollTop = followedTop
  }
}
function refreshRail() {
  updateRailOverflow()
  followNeeded = true
  scheduleUpdate()
}
function scheduleUpdate() {
  if (active && frame === undefined) frame = requestAnimationFrame(updateCurrent)
}
async function navigate(event: KeyboardEvent) {
  if (event.key === 'Escape') { hidePreview(); return }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  if (windowed.value && rail.value) {
    event.preventDefault()
    const last = props.entries.length - 1
    const index = Number((document.activeElement as HTMLElement)?.dataset?.ordinal ?? -1)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? last
      : Math.max(0, Math.min(last, index + (event.key === 'ArrowDown' ? 1 : -1)))
    const nav = rail.value
    const top = railPadding + next * markerHeight
    const bottom = top + markerHeight
    if (next === 0) nav.scrollTop = 0
    else if (next === last) nav.scrollTop = nav.scrollHeight
    else if (top < nav.scrollTop) nav.scrollTop = top
    else if (bottom > nav.scrollTop + nav.clientHeight) nav.scrollTop = bottom - nav.clientHeight
    railScrolled()
    await nextTick()
    nav.querySelector<HTMLButtonElement>(`[data-ordinal="${next}"]`)?.focus({ preventScroll: true })
    return
  }
  const buttons = Array.from(rail.value?.querySelectorAll<HTMLButtonElement>('button') ?? [])
  if (!buttons.length) return
  event.preventDefault()
  const index = buttons.findIndex(button => button === document.activeElement)
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
    : Math.max(0, Math.min(buttons.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))
  buttons[next]?.scrollIntoView({ block: 'nearest' })
  if (rail.value && next === 0) rail.value.scrollTop = 0
  else if (rail.value && next === buttons.length - 1) rail.value.scrollTop = rail.value.scrollHeight
  buttons[next]?.focus({ preventScroll: true })
  updateRailOverflow()
}
function resize() { hidePreview(); refreshRail() }
function deactivate() {
  navigation?.abort()
  navigation = undefined
  currentOrdinal.value = -1
  browsingRail = false
  followedTop = 0
  active = false
  observer?.disconnect()
  props.container?.removeEventListener('scroll', conversationScrolled)
  window.removeEventListener('resize', resize)
  if (frame !== undefined) cancelAnimationFrame(frame)
  frame = undefined
  hidePreview()
}
function activate() {
  deactivate()
  if (!props.active) return
  active = true
  props.container?.addEventListener('scroll', conversationScrolled, { passive: true })
  observer = new ResizeObserver(resize)
  if (props.container) observer.observe(props.container)
  if (rail.value) observer.observe(rail.value)
  window.addEventListener('resize', resize)
  refreshRail()
}
watch([() => props.container, rail], (_values, previous) => {
  previous?.[0]?.removeEventListener('scroll', conversationScrolled)
  activate()
}, { immediate: true, flush: 'post' })
watch(() => props.active, activate)
watch(() => [props.entries, props.entries.length, props.list], async () => {
  hidePreview()
  if (expandedGroup.value !== undefined && !props.entries.some(entry => entry.index === expandedGroup.value && entry.members)) expandedGroup.value = undefined
  await nextTick()
  refreshRail()
})
onActivated(activate)
onDeactivated(deactivate)
onUnmounted(deactivate)
</script>

<style scoped>
.message-history-rail { position: absolute; top: calc((100% - var(--composer-height, 0px)) / 2); right: 8px; transform: translateY(-50%); z-index: 2; display: flex; flex-direction: column; align-items: flex-end; width: 42px; max-height: max(0px, min(340px, calc(100% - var(--composer-height, 0px) - 24px))); overflow-y: auto; overscroll-behavior: contain; overflow-anchor: none; scrollbar-width: none; padding: 5px 0; }
.message-history-rail::-webkit-scrollbar { display: none; }
.message-history-rail:not(.history-list) {
  --history-fade-top: 0px;
  --history-fade-bottom: 0px;
  mask-image: linear-gradient(to bottom, transparent, #000 var(--history-fade-top), #000 calc(100% - var(--history-fade-bottom)), transparent);
}
.message-history-rail.can-scroll-up { --history-fade-top: min(24px, 25%); }
.message-history-rail.can-scroll-down { --history-fade-bottom: min(24px, 25%); }
.history-entry { width: 100%; flex-shrink: 0; }
.history-marker { display: flex; align-items: center; justify-content: flex-end; flex: 0 0 15px; width: 100%; height: 15px; padding: 0 5px; border: 0; background: transparent; cursor: pointer; }
.history-marker span { display: block; width: 30px; height: 3px; border-radius: var(--radius-sm); background: var(--c-text-muted); transform: scaleX(.333333); transform-origin: right; transition: transform .15s ease; }
.history-marker.user span { height: 4px; background: var(--c-blue); transform: scaleX(.6); }
.history-marker.session span { height: 3px; }
.history-marker.collaboration span { height: 6px; background: transparent; border-block: 2px solid var(--c-text-muted); box-sizing: border-box; }
.history-marker.decision span { height: 5px; transform: scaleX(.6); background: var(--c-purple); }
.history-marker.decision.waiting-user span, .history-marker.decision.waiting-parent span { background: var(--c-warn); }
.history-marker.event span { height: 5px; background: transparent; border-block: 1px solid var(--c-text-muted); box-sizing: border-box; }
.message-history-rail:not(.history-list) .history-marker[aria-current] span { transform: scaleX(1); transition: none; background: var(--c-blue); border-color: var(--c-blue); }
.history-marker:hover span, .history-marker.previewing span, .history-marker:focus-visible span { transform: scaleX(.8); background: var(--c-blue); border-color: var(--c-blue); }
.history-marker:focus-visible { outline: 1px solid var(--c-blue); outline-offset: -1px; border-radius: var(--radius-control); }
.history-preview { position: fixed; z-index: 980; box-sizing: border-box; max-height: calc(100dvh - 16px); overflow-y: auto; padding: 12px 14px; border: 1px solid var(--c-border); border-radius: var(--radius-surface); background: var(--c-bg-card); color: var(--c-text); box-shadow: 0 8px 28px var(--c-shadow); }
.history-preview { transition: transform var(--tooltip-move-duration, 0ms) var(--overlay-easing); }
.history-preview.overlay-enter-active { transition: opacity var(--overlay-enter-duration) var(--overlay-easing), transform var(--tooltip-move-duration, 0ms) var(--overlay-easing); }
.history-preview.overlay-leave-active { transition: opacity var(--overlay-leave-duration) ease-out; }
.history-preview.decision { border-left: 3px solid var(--c-purple); }
.history-preview.waiting-user, .history-preview.waiting-parent { border-left-color: var(--c-warn); }
.history-preview.decision .history-preview-message { -webkit-line-clamp: 5; white-space: pre-line; }
.history-members { max-height: 240px; overflow-y: auto; }
.history-members button { display: block; width: 100%; padding: 8px; border: 0; background: transparent; color: var(--c-text); font: inherit; text-align: left; cursor: pointer; }
.history-members button:hover { background: var(--c-bg-muted); }
.history-members button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
.history-members strong { display: block; font-size: 12px; color: var(--c-text-secondary); }
.history-members button > span { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; font-size: 13px; }
.history-preview-message { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; font-size: 13px; font-weight: 600; line-height: 1.5; }
.history-preview-source { display: flex; align-items: baseline; gap: 8px; margin-bottom: 6px; font-size: 12px; line-height: 1.5; }
.history-preview-source strong { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.history-preview-source span { flex-shrink: 0; max-width: 50%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--c-text-secondary); }
.history-preview-source-id { margin-bottom: 6px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--c-text-secondary); font-size: 11px; }
.history-preview time { display: block; margin-top: 4px; color: var(--c-text-secondary); font-size: 12px; line-height: 1.5; }
.message-history-rail.history-list { position: static; width: 100%; max-height: 40dvh; transform: none; padding: 0; align-items: stretch; }
.message-history-rail.history-list .history-marker { flex: 0 0 auto; flex-direction: column; align-items: flex-start; justify-content: center; gap: 4px; height: auto; min-height: 44px; padding: 10px; color: var(--c-text); font: inherit; font-size: 13px; text-align: left; }
.history-list .history-marker strong { font-size: 12px; font-weight: 500; color: var(--c-text-secondary); }
.history-list .history-marker .history-list-preview { width: auto; height: auto; border: 0; background: transparent; transform: none; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.history-list .history-marker[aria-current], .history-list .history-marker:hover { background: var(--c-selection-bg); color: var(--c-blue); }
.history-list .history-marker.decision { border-left: 3px solid var(--c-purple); }
.history-list .history-marker.waiting-user, .history-list .history-marker.waiting-parent { border-left-color: var(--c-warn); }
.history-list .history-marker.user strong { color: var(--c-blue); }
@media (prefers-reduced-motion: reduce) {
  .history-marker span, .history-preview, .history-preview.overlay-enter-active, .history-preview.overlay-leave-active { transition: none; }
}
</style>
