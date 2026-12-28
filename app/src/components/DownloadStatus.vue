<template>
  <div class="download-status" :class="job.status" role="group" :aria-label="job.name">
    <div class="details">
      <div v-if="!inline" class="filename">{{ job.name }}</div>
      <div class="metrics">
        <span class="state">{{ status }}</span>
        <span v-if="job.received || job.status === 'downloading'">
          {{ formatSize(job.received) }}<template v-if="active && job.total"> / {{ formatSize(job.total) }}</template>
        </span>
        <span v-if="job.status === 'downloading' && job.speed > 0">{{ formatSize(Math.round(job.speed)) }}/s</span>
        <span v-if="eta">{{ t('{value1} remaining', { value1: eta }) }}</span>
      </div>
      <progress v-if="active" :aria-label="job.name" :value="fraction" max="1" />
      <div v-if="job.error" class="error" role="alert">{{ job.error }}</div>
      <div v-if="revealFailed" class="error" role="alert">{{ t('Could not show this path in file explorer. It may have moved or been deleted.') }}</div>
    </div>
    <button v-if="active && job.status !== 'saving'" type="button" @click="downloads.cancel(job.id)">{{ t('Cancel') }}</button>
    <button v-else-if="job.status === 'failed' || job.status === 'cancelled'" type="button" @click="downloads.retry(job.id)">{{ t('Retry') }}</button>
    <HoverInfo v-else-if="job.canReveal && job.status === 'saved'" :text="t('Show in file explorer')" v-slot="{ triggerProps }">
      <button v-bind="triggerProps" type="button" :aria-label="t('Show in file explorer')" :disabled="revealing" @click="reveal">
        <span class="i-lucide-folder-open w-4 h-4" aria-hidden="true" />
      </button>
    </HoverInfo>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { formatNumber, t } from '../i18n.ts'
import { type DownloadJob, useFileDownload } from '../composables/useFileDownload.ts'
import { formatSize } from '../composables/useSessionFiles.ts'
import HoverInfo from './HoverInfo.vue'

const props = defineProps<{ job: DownloadJob; inline?: boolean }>()
const downloads = useFileDownload()
const revealing = ref(false)
const revealFailed = ref(false)
async function reveal() {
  revealing.value = true
  revealFailed.value = false
  try { await downloads.reveal(props.job.id) }
  catch { revealFailed.value = true }
  finally { revealing.value = false }
}
const active = computed(() => !['saved', 'handed-off', 'failed', 'cancelled'].includes(props.job.status))
const fraction = computed(() => props.job.total ? Math.min(1, props.job.received / props.job.total) : undefined)
const eta = computed(() => {
  const { status, total, received, speed } = props.job
  if (status !== 'downloading' || !total || total <= received || speed <= 0) return
  const seconds = Math.ceil((total - received) / speed)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
})
const status = computed(() => {
  switch (props.job.status) {
    case 'queued': return t('Queued')
    case 'connecting': return t('Connecting…')
    case 'downloading': return fraction.value == null ? t('Downloading...') : formatNumber(fraction.value, { style: 'percent' })
    case 'retrying': return t('Retrying…')
    case 'saving': return t('Saving…')
    case 'saved': return t('Saved')
    case 'handed-off': return t('Sent to browser')
    case 'failed': return t('Failed')
    case 'cancelled': return t('Cancelled')
  }
})
</script>

<style scoped>
.download-status { display: flex; align-items: center; gap: 8px; padding: 10px 12px; font-size: 12px; text-align: left; line-height: 1.5; color: var(--c-text-secondary); }
.details { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.filename { font-size: 13px; font-weight: 500; color: var(--c-text); }
.metrics { display: flex; flex-wrap: wrap; column-gap: 10px; font-variant-numeric: tabular-nums; }
.saved .state { color: var(--c-success); }
.failed .state, .error { color: var(--c-error); }
progress { display: block; width: 100%; height: 4px; margin-top: 6px; accent-color: var(--c-primary); }
button { display: grid; place-items: center; background: transparent; color: var(--c-primary); font: inherit; min-height: 32px; padding: 0 8px; border: none; cursor: pointer; }
button:disabled { color: var(--c-text-muted); cursor: wait; }
button:hover:not(:disabled) { background: var(--c-bg-muted); }
button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
@media (pointer: coarse) { button { min-height: 44px; min-width: 44px; } }
</style>
