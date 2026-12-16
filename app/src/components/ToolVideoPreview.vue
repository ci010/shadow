<template>
  <div class="tool-video">
    <div v-if="video.summary">{{ video.summary }}</div>
    <div v-if="video.failed || video.aborted" role="status" :class="{ failure: video.failed }">
      {{ video.aborted ? t('Cancelled') : t('Failed') }}<template v-if="video.reason"> · {{ video.reason }}</template>
    </div>
    <div v-else-if="video.unavailable || missing" role="status">{{ t('Some video preview data is unavailable.') }}</div>
    <template v-if="audio?.url && !failed.has(audio.url)">
      <span>{{ audio.label }}</span>
      <MediaPlayer kind="audio" :src="audio.url" :label="audio.label" preload="none"
        :mobile-source="resources.native ? audio.path : undefined" @error="audio && failed.add(audio.url)" />
    </template>
    <div v-if="frames.length" class="frames">
      <template v-for="(frame, index) in frames" :key="index">
        <button v-if="frame.url && !failed.has(frame.url)" type="button" aria-haspopup="dialog"
          :aria-label="t('View image: {name}', { name: frame.label })"
          @click="previewImage?.({ src: frame.url, name: frame.label + frame.ext, trigger: $event.currentTarget as HTMLButtonElement })">
          <img :src="frame.url" :alt="frame.label" loading="lazy" referrerpolicy="no-referrer" @error="failed.add(frame.url)">
          {{ frame.label }}
        </button>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive } from 'vue'
import { t } from '../i18n.ts'
import type { ImagePreview } from '../image-viewer.ts'
import { buildMediaUrl } from '../media-url.ts'
import { useMobileResources } from '../mobile-resources.ts'
import type { VideoReceipt } from '../tool-video.ts'
import MediaPlayer from './MediaPlayer.vue'

const props = defineProps<{ video: VideoReceipt; apiBase?: string; sessionId?: string; previewImage?: (image: ImagePreview) => void }>()
const resources = useMobileResources()
const failed = reactive(new Set<string>())
function url(path: string) {
  if (!props.apiBase || !props.sessionId) return ''
  return resources.resolve(buildMediaUrl(props.apiBase, props.sessionId, path)) ?? ''
}
const frames = computed(() => props.video.frames.map(({ time, path, url: inline }, index) => ({
  url: path ? url(path) : inline ?? '',
  ext: path ? path.slice(path.lastIndexOf('.')) : inline?.startsWith('data:image/png;') ? '.png' : '.jpeg',
  label: t('Frame {frame} · {seconds}s', { frame: index + 1, seconds: +time.toFixed(3) }),
})))
const audio = computed(() => {
  const item = props.video.audio
  if (item) return { url: item.path ? url(item.path) : item.url ?? '', path: item.path, label: t('Audio from {seconds}s', { seconds: +item.time.toFixed(3) }) }
})
const missing = computed(() => frames.value.some(frame => !frame.url || failed.has(frame.url))
  || (audio.value && (!audio.value.url || failed.has(audio.value.url))))
</script>

<style scoped>
.tool-video { display: flex; flex-direction: column; gap: 6px; font-size: 12px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.failure { color: var(--c-error); }
.frames { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 152px), 1fr)); gap: 8px; max-height: min(60vh, 560px); overflow: auto; }
.frames button { border: 0; padding: 0; background: transparent; color: inherit; font: inherit; cursor: zoom-in; text-align: left; }
.frames button:hover { color: var(--c-primary); }
.frames button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
.frames img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: contain; margin-bottom: 4px; background: var(--c-bg-muted); }
</style>
