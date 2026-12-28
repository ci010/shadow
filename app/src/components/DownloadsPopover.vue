<template>
  <HoverInfo v-if="jobs.length || open" :text="t('Downloads')" :disabled="open" v-slot="{ triggerProps }">
    <button ref="trigger" v-bind="triggerProps" class="downloads-trigger" :class="{ mobile }" type="button"
      :aria-label="t('Downloads')" aria-haspopup="dialog" :aria-expanded="open" :aria-controls="open ? id : undefined" @click="toggle">
      <span class="i-lucide-download w-4 h-4" aria-hidden="true" />
      <span v-if="active" class="count">{{ active }}</span>
    </button>
  </HoverInfo>
  <Teleport to="body">
    <section v-if="open" ref="panel" :id="id" class="downloads-overlay panel" :style="position" role="dialog" :aria-label="t('Downloads')"
      tabindex="-1" @keydown.esc.stop.prevent="close">
      <header>
        <strong>{{ t('Downloads') }}</strong>
        <button v-if="jobs.length > active" type="button" @click="clearFinished">{{ t('Clear finished') }}</button>
        <HoverInfo :text="t('Close')" v-slot="{ triggerProps: closeProps }">
          <button v-bind="closeProps" type="button" :aria-label="t('Close')" @click="close"><span class="i-lucide-x w-4 h-4" aria-hidden="true" /></button>
        </HoverInfo>
      </header>
      <div class="list">
        <DownloadStatus v-for="item in jobs" :key="item.id" :job="item" />
        <p v-if="!jobs.length">{{ t('No downloads yet') }}</p>
      </div>
    </section>
    <div role="status" aria-atomic="true">
      <div v-if="toast" class="downloads-overlay toast" :style="position" @mouseenter="pause" @mouseleave="resume" @focusin="pause" @focusout="resume">
        <DownloadStatus :key="toast.id" :job="toast" />
        <HoverInfo :text="t('Close')" v-slot="{ triggerProps: closeProps }">
          <button v-bind="closeProps" type="button" :aria-label="t('Close')" @click="toast = undefined"><span class="i-lucide-x w-4 h-4" aria-hidden="true" /></button>
        </HoverInfo>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue'
import { t } from '../i18n.ts'
import { type DownloadJob, useFileDownload } from '../composables/useFileDownload.ts'
import DownloadStatus from './DownloadStatus.vue'
import HoverInfo from './HoverInfo.vue'

defineProps<{ mobile?: boolean }>()
const { jobs, clearFinished } = useFileDownload()
const active = computed(() => jobs.filter(job => job.finishedAt == null).length)
const id = useId()
const trigger = ref<HTMLButtonElement>()
const panel = ref<HTMLElement>()
const open = ref(false)
const position = ref<{ top: string; right: string }>()
const toast = ref<DownloadJob>()
let timer: ReturnType<typeof setTimeout> | undefined
function pause() { clearTimeout(timer) }
function resume() {
  pause()
  timer = setTimeout(() => { toast.value = undefined }, 5000)
}
onBeforeUnmount(pause)

// Only announce new terminal transitions, not history when the header remounts.
watch(() => jobs.filter(job => ['saved', 'handed-off', 'failed'].includes(job.status)), (finished, previous) => {
  if (toast.value && !finished.includes(toast.value)) toast.value = undefined
  const latest = finished.find(job => !previous.includes(job))
  if (!latest || open.value) return
  toast.value = latest
  resume()
})
function toggle() {
  toast.value = undefined
  open.value = !open.value
  if (open.value) nextTick(() => panel.value?.focus())
}
function close() {
  open.value = false
  trigger.value?.focus()
}
function outside(event: Event) {
  if (event.target instanceof Node && !panel.value?.contains(event.target) && !trigger.value?.contains(event.target)) open.value = false
}
function place() {
  const rect = trigger.value?.getBoundingClientRect()
  if (!rect) return
  const right = Math.max(8, Math.min(window.innerWidth - rect.right, window.innerWidth - 388))
  position.value = { top: `${rect.bottom + 8}px`, right: `${right}px` }
}
watch([open, toast], (_, __, cleanup) => {
  if (!open.value && !toast.value) return
  place()
  window.addEventListener('resize', place)
  if (open.value) {
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside, true)
  }
  cleanup(() => {
    window.removeEventListener('resize', place)
    document.removeEventListener('pointerdown', outside, true)
    document.removeEventListener('focusin', outside, true)
  })
}, { flush: 'post' })
</script>

<style scoped>
button { display: flex; align-items: center; justify-content: center; min-height: 32px; padding: 0 8px; font: inherit; color: var(--c-text-secondary); border: none; background: transparent; cursor: pointer; }
button:hover { color: var(--c-text); background: var(--c-bg-muted); }
button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
.downloads-trigger { min-width: 28px; min-height: 28px; padding: 0 5px; gap: 4px; border: 1px solid var(--c-border); color: var(--c-text-muted); }
.downloads-trigger.mobile { min-width: 44px; min-height: 44px; border: none; }
.downloads-trigger[aria-expanded=true], .count { color: var(--c-primary); }
.count { font-size: 12px; font-variant-numeric: tabular-nums; }
.downloads-overlay { position: fixed; z-index: 700; width: min(380px, 100vw - 16px); box-sizing: border-box; background: var(--c-bg-card); color: var(--c-text); box-shadow: 0 6px 24px var(--c-shadow); font-size: 12px; }
.panel { display: flex; flex-direction: column; max-height: min(520px, 65dvh); outline: none; }
header { display: flex; align-items: center; gap: 4px; padding: 4px 6px 4px 12px; border-bottom: 1px solid var(--c-border); }
strong { font-size: 13px; font-weight: 600; margin-right: auto; }
.list { overflow-y: auto; overscroll-behavior: contain; }
.list > * + * { border-top: 1px solid var(--c-border-soft); }
p { padding: 12px; color: var(--c-text-secondary); text-align: center; }
.toast { display: flex; align-items: center; padding-right: 6px; max-height: 50dvh; overflow-y: auto; }
.toast > :first-child { flex: 1; min-width: 0; }
@media (pointer: coarse) { header button, .toast button { min-height: 44px; min-width: 44px; } }
</style>
