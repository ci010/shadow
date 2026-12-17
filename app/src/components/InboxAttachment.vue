<template>
  <div class="attachment">
    <template v-if="url">
      <img v-if="kind === 'image'" :src="url" :alt="file.name" @error="failed = true" />
      <audio v-else-if="kind === 'audio'" controls preload="metadata" :src="url" :aria-label="file.name" />
      <video v-else-if="kind === 'video'" controls playsinline preload="metadata" :src="url" :aria-label="file.name" />
    </template>
    <button type="button" :disabled="busy" @click="download">
      <span class="i-lucide-download w-4 h-4" aria-hidden="true" />
      <bdi>{{ file.name }}</bdi>
      <span>{{ formatNumber(file.size) }} B · {{ busy ? t('Loading...') : t('Download') }}</span>
    </button>
    <span v-if="failed" role="alert">{{ t('Download failed. Please try again.') }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { createInboxClient, previewKind, type InboxFile } from '../inbox.ts'
import { formatNumber, t } from '../i18n.ts'

const props = defineProps<{ apiBase: string; threadId: string; file: InboxFile }>()
const kind = computed(() => previewKind(props.file))
const busy = ref(false)
const failed = ref(false)
const url = ref('')
let controller: AbortController | undefined
function clear() {
  controller?.abort()
  if (url.value) URL.revokeObjectURL(url.value)
  url.value = ''
  busy.value = failed.value = false
}
async function load() {
  controller = new AbortController()
  const { signal } = controller
  busy.value = true
  failed.value = false
  try {
    const blob = await createInboxClient(props.apiBase).attachment(props.threadId, props.file, signal)
    if (!signal.aborted) url.value = URL.createObjectURL(blob)
  } catch { if (!signal.aborted) failed.value = true }
  finally { if (!signal.aborted) busy.value = false }
}
async function download() {
  if (!url.value) await load()
  if (!url.value) return
  const link = document.createElement('a')
  link.href = url.value
  link.download = props.file.name || 'attachment'
  link.click()
}
watch([() => props.apiBase, () => props.threadId, () => props.file.key], () => {
  clear()
  if (kind.value) void load()
}, { immediate: true })
onUnmounted(clear)
</script>

<style scoped>
.attachment { display: grid; gap: 4px; justify-items: start; min-width: 0; }
img, video, audio { max-width: 100%; max-height: 60vh; object-fit: contain; }
button { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-height: var(--sidebar-row-height); padding: 4px 6px; background: var(--c-bg-soft); color: var(--c-primary); font-size: 13px; text-align: left; }
button:hover { background: var(--c-bg-muted); }
button span:last-child { color: var(--c-text-muted); font-size: 12px; }
[role=alert] { color: var(--c-error); }
</style>
