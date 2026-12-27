<template>
  <section v-if="notices.length || expanded" ref="root" class="connection-status" :aria-label="t('Connection status')" @keydown.esc="close">
    <button ref="trigger" type="button" class="status-trigger" :aria-expanded="expanded" :aria-controls="id" @click="expanded = !expanded">
      <span v-if="notices.length" class="status-mark" aria-hidden="true">!</span>
      <span role="status">{{ !notices.length ? t('Connection diagnostics') : notices.length === 1 ? notices[0]!.title : t('{length} connection notices', { length: notices.length }) }}</span>
      <svg viewBox="0 0 16 16" aria-hidden="true" :class="{ expanded }"><path d="m5 6 3 3 3-3" /></svg>
    </button>
    <OverlayTransition>
    <div v-show="expanded" :id="id" class="status-popover">
      <section v-for="notice in notices" :key="notice.id" class="status-notice">
        <h2>{{ notice.title }}</h2>
        <p>{{ notice.message }}</p>
        <button v-if="notice.id === 'child'" type="button" @click="$emit('manage-node')">{{ t('Manage this node') }}</button>
        <button v-if="notice.id === 'live'" type="button" @click="$emit('retry')">{{ t('Retry live updates') }}</button>
      </section>
      <section v-if="project && diagnostics" class="status-notice">
        <h2>{{ t('Send to project: {project}', { project }) }}</h2>
        <p>{{ t('Last five minutes: connection and app events, HTTP status, timing, request IDs, sequence numbers, version and random client ID. No messages, URLs or credentials.') }}</p>
        <p>{{ diagnostics.canQueue.value ? t('If offline, a sent report waits locally for up to 24 hours and retries in this project.') : t('Automatic retries unavailable. Export locally if sending fails.') }}</p>
        <div class="actions">
          <button type="button" :disabled="state === 'sending'" @click="diagnostics.send()">{{ state === 'queued' ? t('Retry queued report') : t('Send diagnostics') }}</button>
          <button type="button" @click="diagnostics.exportLocal()">{{ diagnostics.copy ? t('Copy report JSON') : t('Export report JSON') }}</button>
        </div>
        <div role="status">
          <p v-if="state === 'sending'">{{ t('Sending report…') }}</p>
          <p v-if="state === 'queued'">{{ t('Queued locally. Will retry automatically.') }}</p>
          <p v-if="state === 'sent'">{{ t('Report sent.') }}</p>
          <p v-if="state === 'failed'" class="failure">{{ t('Report not confirmed. Retry or export locally.') }}</p>
          <p v-if="diagnostics.id.value">{{ t('Report ID: {id}', { id: diagnostics.id.value }) }}</p>
          <p v-if="diagnostics.exported.value === 'copied'">{{ t('Report copied to clipboard.') }}</p>
          <p v-if="diagnostics.exported.value === 'failed'" class="failure">{{ t('Could not export the report.') }}</p>
        </div>
      </section>
    </div>
    </OverlayTransition>
  </section>
</template>

<script setup lang="ts">
import { t } from '../i18n.ts'
import { computed, nextTick, onMounted, onUnmounted, ref, useId, watch } from 'vue'
import OverlayTransition from './OverlayTransition.vue'
import type { useClientDiagnostics } from '../composables/useClientDiagnostics.ts'

const props = defineProps<{ childTitle?: string; liveError?: string; notificationError?: string; project?: string; diagnostics?: ReturnType<typeof useClientDiagnostics> }>()
const state = computed(() => props.diagnostics?.state.value)
let opener: HTMLElement | undefined
defineExpose({ open() {
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
  expanded.value = true
  void nextTick(() => trigger.value?.focus({ preventScroll: true }))
} })
watch(() => props.project, () => { expanded.value = false })
defineEmits<{ retry: []; 'manage-node': [] }>()
const id = useId()
const root = ref<HTMLElement>()
const trigger = ref<HTMLButtonElement>()
const expanded = ref(false)
const notices = computed(() => [
  ...(props.childTitle ? [{ id: 'child', title: props.childTitle, message: t('Main-backed tools may be stale, but this Child\'s local controls remain available.') }] : []),
  ...(props.liveError ? [{ id: 'live', title: t('Live updates interrupted'), message: props.liveError }] : []),
  ...(props.notificationError ? [{ id: 'sound', title: t('Notification sounds'), message: props.notificationError }] : []),
])
watch(() => notices.value.map(notice => notice.id), (current, previous = []) => {
  if (!current.length && state.value === 'idle' && !opener) expanded.value = false
  else if (current.some(id => !previous.includes(id))) expanded.value = true
}, { immediate: true })
function close(event: KeyboardEvent) {
  if (!expanded.value || event.defaultPrevented) return
  event.preventDefault()
  event.stopPropagation()
  expanded.value = false
  const target = notices.value.length ? trigger.value : opener
  target?.focus({ preventScroll: true })
}
function outside(event: Event) {
  if (event.target instanceof Node && !root.value?.contains(event.target)) expanded.value = false
}
onMounted(() => {
  document.addEventListener('pointerdown', outside, true)
  document.addEventListener('focusin', outside)
})
onUnmounted(() => {
  document.removeEventListener('pointerdown', outside, true)
  document.removeEventListener('focusin', outside)
})
</script>

<style scoped>
.connection-status {
  position: absolute; top: 12px; right: max(12px, var(--safe-area-inset-right, env(safe-area-inset-right, 0px))); z-index: 60;
  width: min(380px, calc(100% - max(12px, var(--safe-area-inset-left, env(safe-area-inset-left, 0px))) - max(12px, var(--safe-area-inset-right, env(safe-area-inset-right, 0px)))));
  display: flex; flex-direction: column; align-items: flex-end; gap: 8px; pointer-events: none;
  color: var(--c-text); font-size: 13px; line-height: 1.5;
}
button { min-height: 36px; padding: 8px 12px; border: 1px solid var(--c-border); border-radius: var(--radius-control); background: var(--c-bg-card); color: var(--c-text); font: inherit; cursor: pointer; text-align: left; }
button:hover { background: var(--c-bg-muted); }
button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -3px; }
.status-trigger { display: flex; align-items: center; gap: 8px; max-width: 100%; pointer-events: auto; box-shadow: 0 4px 12px var(--c-shadow-soft); }
.status-trigger span[role="status"] { min-width: 0; overflow-wrap: anywhere; }
.status-mark { color: var(--c-warn); font-weight: 600; }
svg { width: 14px; height: 14px; flex: 0 0 14px; fill: none; stroke: currentColor; stroke-width: 1.5; }
svg.expanded { transform: rotate(180deg); }
.status-popover { box-sizing: border-box; width: 100%; max-height: min(440px, 60dvh); overflow-y: auto; overscroll-behavior: contain; pointer-events: auto; border: 1px solid var(--c-border); border-radius: var(--radius-overlay); background: var(--c-bg-card); box-shadow: 0 12px 36px var(--c-shadow); }
.status-notice { padding: 16px; }
.actions { display: flex; flex-wrap: wrap; gap: 0 8px; }
p + p, [role="status"] p:first-child { margin-top: 6px; }
p.failure { color: var(--c-error); }
.status-notice button:disabled { color: var(--c-text-muted); cursor: wait; }
.status-notice + .status-notice { border-top: 1px solid var(--c-border-soft); }
h2 { margin: 0 0 4px; font-size: 13px; font-weight: 600; overflow-wrap: anywhere; }
p { margin: 0; color: var(--c-text-secondary); overflow-wrap: anywhere; }
.status-notice button { margin-top: 12px; color: var(--c-primary); }
@media (max-width: 700px), (pointer: coarse) { button { min-height: 44px; } }
</style>
